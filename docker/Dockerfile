# syntax=docker/dockerfile:1.7
# Static cstimer plus a proxy to cube-db on /api.
# Build from the repo root: docker build -f docker/Dockerfile .
FROM alpine:3.22 AS build
RUN apk add --no-cache make openjdk17-jre-headless php84-cli php84-ctype && ln -sf /usr/bin/php84 /usr/local/bin/php
WORKDIR /src
# Only what the build reads, so other edits keep this layer cached
COPY Makefile ./
COPY lib lib
COPY src src
COPY dist dist
# The static page embeds English only, so skip compiling the other languages
RUN find src/lang -name '*-*.*' ! -name 'en-us.*' -delete
# No third-party analytics on a private instance
RUN : > dist/baidutongji.php
ARG VERSION=selfhosted
RUN mkdir -p dist/local && make -j4 local version="$VERSION" \
  && cp dist/cstimer512x512.png dist/sw.js dist/local/

FROM nginxinc/nginx-unprivileged:1.29-alpine
COPY docker/nginx.conf.template /etc/nginx/templates/default.conf.template
COPY --from=build /src/dist/local /usr/share/nginx/html
ENV API_UPSTREAM=http://cube-db:8080
EXPOSE 8080
