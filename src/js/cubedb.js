"use strict";

/**
 * One-way sync to a self-hosted cube-db server.
 * Sends a manifest of everything this browser holds, as hashes of chunks of
 * 1000 solves, and uploads only the chunks the server does not have.
 * Inactive until a server and token are set in the export dialog.
 */
var cubedb = execMain(function() {
	var KEY = 'cubeDb'; // also listed in kernel.js cleanLocalStorage and export.js loadData
	var CHUNK = 1000;
	var SYNC_DELAY = 3000;
	var RETRY_MIN = 30000;
	var RETRY_MAX = 600000;

	// {url, token, device, dirty: change waiting to be sent, names: last sent
	//  session names, last: time of last sync, hold: reason to wait for the user}
	function getCfg() {
		return $.getStorage(KEY, {}) || {};
	}

	function setCfg(changes) {
		var cfg = getCfg();
		for (var key in changes) {
			cfg[key] = changes[key];
		}
		$.setStorage(KEY, cfg);
		return cfg;
	}

	function isEnabled(cfg) {
		return !!(cfg.url && cfg.token && cfg.device);
	}

	function newDeviceId() {
		var ret = '';
		var bytes = new Uint8Array(16);
		window.crypto.getRandomValues(bytes);
		for (var i = 0; i < bytes.length; i++) {
			ret += (bytes[i] + 256).toString(16).slice(1);
		}
		return ret;
	}

	function deviceName(cfg) {
		var ua = navigator.userAgent;
		var browser = /Edg/.test(ua) ? 'Edge' : /Firefox|FxiOS/.test(ua) ? 'Firefox' : /Chrome|CriOS/.test(ua) ? 'Chrome' : /Safari/.test(ua) ? 'Safari' : 'Browser';
		var os = /Android/.test(ua) ? 'Android' : /iPhone|iPad/.test(ua) ? 'iOS' : /Windows/.test(ua) ? 'Windows' : /Mac OS/.test(ua) ? 'macOS' : /Linux/.test(ua) ? 'Linux' : 'unknown OS';
		return browser + ' on ' + os + ' (' + cfg.device.slice(0, 4) + ')';
	}

	// Session names and scramble types, which are synced along with solves.
	function sessionNames() {
		var data = {};
		try {
			data = mathlib.str2obj(kernel.getProp('sessionData')) || {};
		} catch (e) {}
		var ret = [];
		for (var idx in data) {
			ret.push([idx, data[idx]['name'], (data[idx]['opt'] || {})['scrType']]);
		}
		return $.strHash(JSON.stringify(ret));
	}

	var changes = 0; // bumped on every local change
	var running = false;
	var syncTid;
	var retryDelay = RETRY_MIN;
	var failed = false;

	function schedule(delay) {
		clearTimeout(syncTid);
		syncTid = setTimeout(sync, delay);
	}

	function markDirty() {
		var cfg = getCfg();
		if (!isEnabled(cfg)) {
			return;
		}
		changes++;
		if (!cfg.dirty) {
			setCfg({ dirty: 1 });
			renderStatus();
		}
		if (!cfg.hold && !running) {
			schedule(SYNC_DELAY);
		}
	}

	// Never compete with a running solve or inspection for CPU time.
	function isBusy() {
		var status = timer.status();
		return status != -1 && status != 0;
	}

	function pause() {
		return new Promise(function(resolve) {
			(function check() {
				setTimeout(isBusy() ? check : resolve, isBusy() ? 500 : 0);
			})();
		});
	}

	var hashCache = {}; // session key -> [{sig, hash}]

	// Pure ASCII, so that its hash does not depend on text encoding.
	function chunkJson(times, i) {
		return JSON.stringify(times.slice(i * CHUNK, (i + 1) * CHUNK)).replace(/[\u007f-\uffff]/g, function(c) {
			return '\\u' + ('000' + c.charCodeAt(0).toString(16)).slice(-4);
		});
	}

	// Resolves to {session index: [chunk hash, ...]}
	function hashSessions(exportObj, sources) {
		var jobs = [];
		var manifest = {};
		for (var key in exportObj) {
			manifest[key.slice(7)] = [];
			hashCache[key] = hashCache[key] || [];
			hashCache[key].length = Math.ceil(exportObj[key].length / CHUNK);
			for (var i = 0; i < hashCache[key].length; i++) {
				jobs.push([key, i]);
			}
		}

		function step() {
			var deadline = $.now() + 10;
			while (jobs.length) {
				var key = jobs[0][0];
				var i = jobs.shift()[1];
				var json = chunkJson(exportObj[key], i);
				var sig = $.strHash(json);
				var hit = hashCache[key][i];
				if (!hit || hit.sig != sig) {
					hit = hashCache[key][i] = { sig: sig, hash: $.sha256(json) };
				}
				manifest[key.slice(7)].push(hit.hash);
				sources[hit.hash] = [key, i];
				if ($.now() >= deadline) {
					return pause().then(step);
				}
			}
			return manifest;
		}
		return pause().then(step);
	}

	// Resolves to {status, data}, also for HTTP errors; status 0: unreachable
	function post(cfg, path, body) {
		return new Promise(function(resolve) {
			$.ajax({
				url: cfg.url + '/v1/cstimer/' + path,
				type: 'POST',
				data: body,
				processData: false,
				contentType: 'application/json',
				dataType: 'text',
				timeout: 60000,
				beforeSend: function(xhr) {
					xhr.setRequestHeader('Authorization', 'Bearer ' + cfg.token);
				},
				complete: function(xhr) {
					var data = null;
					try {
						data = JSON.parse(xhr.responseText);
					} catch (e) {}
					resolve({ status: data ? xhr.status : 0, data: data || {} });
				}
			});
		});
	}

	function upload(cfg, exportObj, manifest, sources, confirmed) {
		var body = JSON.stringify({
			'device': { 'id': cfg.device, 'name': deviceName(cfg) },
			'properties': $.getStorage('properties', {}),
			'sessions': manifest,
			'confirm_removed': confirmed
		});
		var rounds = 0;

		function sendManifest() {
			return post(cfg, 'sync', body).then(function(ret) {
				var missing = ret.data['missing'];
				if (ret.status != 409 || !missing || rounds++ > 1) {
					return ret;
				}
				return sendChunks(missing);
			});
		}

		function sendChunks(missing) {
			if (!missing.length) {
				return sendManifest();
			}
			var source = sources[missing[0]];
			return pause().then(function() {
				return post(cfg, 'chunks', chunkJson(exportObj[source[0]], source[1]));
			}).then(function(ret) {
				return ret.status == 200 ? sendChunks(missing.slice(1)) : ret;
			});
		}
		return sendManifest();
	}

	// Resolves to an error message, or undefined on success
	function run(manual, confirmed) {
		var cfg = getCfg();
		var gen = changes;
		var names = sessionNames();
		return storage.exportAll().then(function(exportObj) {
			var sources = {};
			return hashSessions(exportObj, sources).then(function(manifest) {
				return upload(cfg, exportObj, manifest, sources, confirmed);
			});
		}).then(function(ret) {
			var removed = ret.data['removed'];
			if (ret.status == 200) {
				failed = false;
				retryDelay = RETRY_MIN;
				setCfg({ dirty: gen == changes ? 0 : 1, names: names, last: Date.now(), hold: '' });
				return;
			}
			if (ret.status == 409 && ret.data['error'] == 'confirm_removal') {
				if (manual && $.confirm('cube-db: ' + removed + ' solves stored on the server are no longer in this browser. Mark them as deleted there?')) {
					return run(manual, removed);
				}
				setCfg({ hold: removed + ' solves would be deleted, press "Sync now" to confirm' });
				return getCfg().hold;
			}
			if (ret.status == 401) {
				setCfg({ hold: 'wrong token' });
				return 'wrong token';
			}
			return ret.data['error'] || 'server not reachable';
		});
	}

	function sync(manual) {
		manual = manual === true;
		var cfg = getCfg();
		if (running || !isEnabled(cfg) || !manual && (cfg.hold || !cfg.dirty)) {
			return;
		}
		clearTimeout(syncTid);
		running = true;
		renderStatus();
		run(manual, 0).catch(function(err) {
			DEBUG && console.log('[cubedb] error', err);
			return 'sync failed';
		}).then(function(error) {
			running = false;
			cfg = getCfg();
			if (error) {
				if (manual || !failed) { // do not nag on every retry
					logohint.push('cube-db: ' + error);
				}
				failed = error;
				if (!cfg.hold) {
					schedule(retryDelay);
					retryDelay = Math.min(retryDelay * 2, RETRY_MAX);
				}
			} else {
				manual && logohint.push('cube-db: synced');
				cfg.dirty && schedule(SYNC_DELAY);
			}
			renderStatus();
		});
	}

	function editSettings() {
		var cfg = getCfg();
		var url = $.prompt('cube-db server (empty to turn sync off)', cfg.url || '/api');
		if (url == null) {
			return;
		}
		url = url.trim().replace(/\/+$/, '');
		if (!url) {
			clearTimeout(syncTid);
			setCfg({ url: '', token: '' });
			renderStatus();
			return;
		}
		var token = $.prompt('cube-db API token', cfg.token || '');
		if (!token || !token.trim()) {
			return;
		}
		setCfg({ url: url, token: token.trim(), device: cfg.device || newDeviceId(), dirty: 1, hold: '' });
		sync(true);
	}

	var statusDiv = $('<div>');
	var syncButton = $('<a class="click"/>').html('Sync now (cube-db)').click(function() {
		isEnabled(getCfg()) ? sync(true) : editSettings();
	});
	var settingsButton = $('<a class="click"/>').html('Sync settings (cube-db)').click(editSettings);
	var statsButton = $('<a class="click"/>').html('Open the stats (cube-db)').click(function() {
		var cfg = getCfg();
		isEnabled(cfg) ? window.open(statsUrl(cfg), 'cubedb-stats') : editSettings();
	});
	var div = $('<div>').append(
		$('<table class="expOauth expUpDown">').append(
			$('<tr>').append(
				$('<td>').append(syncButton),
				$('<td>').append(settingsButton)),
			$('<tr>').append($('<td colspan=2>').append(statusDiv)),
			$('<tr>').append($('<td colspan=2>').append(statsButton))));

	// The stats app is served next to the API: /api -> /stats/
	function statsUrl(cfg) {
		return cfg.url.replace(/\/api$/, '') + '/stats/';
	}

	// shortcut: mirrors cube-db's internal/events GuessCsTimer; update both together
	var EVENTS = {
		'222so': '222', '444wca': '444', '555wca': '555', '666wca': '666', '777wca': '777',
		'333ni': '333bf', '333fm': '333fm', '333oh': '333oh', 'r3ni': '333mbf',
		'clkwca': 'clock', 'clkwcab': 'clock', 'mgmp': 'minx', 'pyrso': 'pyram', 'skbso': 'skewb', 'sqrs': 'sq1',
		'444bld': '444bf', '555bld': '555bf'
	};

	// The WCA event of the current session, or undefined when it is not clearly one.
	function currentEvent() {
		var data = {};
		try {
			data = mathlib.str2obj(kernel.getProp('sessionData')) || {};
		} catch (e) {}
		var sess = data[~~kernel.getProp('session')] || {};
		var scr = (sess['opt'] || {})['scrType'] || '';
		if (scr == '' || scr == '333') {
			return /^(\d{1,2}|3x3(x3)?|333|rubik'?s cube)$/.test(String(sess['name']).trim().toLowerCase()) ? '333' : undefined;
		}
		return EVENTS[scr];
	}

	// Always in view, next to the logo: says this is the self-hosted csTimer and
	// whether its solves reach cube-db. A click opens the stats of this session.
	// Text only: logohint takes the logo's grandchildren as its message area.
	var badge = $('<span class="cubedb-badge">cube-db</span>').click(function(e) {
		e.stopPropagation(); // the logo would open the about dialog
		var cfg = getCfg();
		if (!isEnabled(cfg) || cfg.hold == 'wrong token') {
			editSettings();
		} else if (cfg.hold || failed) {
			sync(true);
		} else {
			var ev = currentEvent();
			window.open(statsUrl(cfg) + (ev ? '#/event/' + ev + '?period=session' : ''), 'cubedb-stats');
		}
	});

	function renderStatus() {
		var cfg = getCfg();
		var msg = 'Sync is off';
		var state = 'off';
		if (running) {
			msg = 'Syncing...';
			state = 'busy';
		} else if (isEnabled(cfg)) {
			msg = cfg.last ? 'Last sync: ' + new Date(cfg.last).toLocaleString() : 'Not synced yet';
			state = 'ok';
			if (cfg.hold || failed) {
				msg += ' - ' + (cfg.hold || failed);
				state = 'bad';
			} else if (cfg.dirty) {
				msg += ' - changes waiting';
				state = 'busy';
			}
		}
		statusDiv.text(msg);
		var hint = state == 'off' ? 'Click to set up' : state == 'bad' ? 'Click to retry' : 'Click for the stats of this session';
		badge.attr({ 'class': 'cubedb-badge ' + state, 'title': 'cube-db: ' + msg + '. ' + hint });
	}

	function getDiv() {
		renderStatus();
		return div;
	}

	$(function() {
		// short, so that tabs show it; keeps kernel's [UNSAFE] in front
		document.title = document.title.replace(/csTimer.*/, 'csTimer · self-hosted');
		$('#logo').append(badge);
		renderStatus();
		kernel.regListener('cubedb', 'storage', markDirty);
		kernel.regListener('cubedb', 'property', function() {
			var cfg = getCfg();
			if (isEnabled(cfg) && cfg.names != sessionNames()) {
				markDirty();
			}
		}, /^sessionData$/);
		$(window).bind('online', function() {
			retryDelay = RETRY_MIN;
			schedule(1000);
		});
		schedule(SYNC_DELAY); // anything left from last time
	});

	return {
		getDiv: getDiv
	};
});
