# syntax=docker/dockerfile:1
# The checked-in dashboard is static HTML, CSS, and JavaScript (no Vite build).
# This stage assembles those assets before the smaller Nginx runtime image.
FROM node:22-alpine AS frontend-build
WORKDIR /frontend
COPY app/static/ ./
RUN mkdir -p /output/static \
    && cp /frontend/index.html /output/index.html \
    && cp /frontend/*.js /frontend/*.css /output/static/ \
    && test -s /output/index.html \
    && test -s /output/static/app.js

FROM nginx:stable-alpine AS frontend-runtime
COPY docker/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=frontend-build /output/ /usr/share/nginx/html/

EXPOSE 80

HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
    CMD wget -q -O /dev/null http://127.0.0.1/ || exit 1
