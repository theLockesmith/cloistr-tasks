# Build stage
FROM node:22.23.3-alpine AS build

WORKDIR /app

# Install dependencies first (better caching)
COPY package*.json ./
RUN npm ci --legacy-peer-deps

# Copy source and build
COPY . .

# Build identity for /version.json (@cloistr/vite-config buildVersionPlugin).
# The shared kaniko template passes the three CI_* values as build-args.
# CI=true makes the build refuse to finish without a commit instead of writing
# "unknown". Declared after the install, because CI=true also changes how npm
# installs. A local docker build without them fails on purpose: pass
# --build-arg CI= to build anyway.
ARG CI=true
ARG CI_COMMIT_SHA
ARG CI_COMMIT_REF_NAME
ARG CI_PIPELINE_ID
RUN npm run build

# Production stage - use unprivileged nginx for OpenShift compatibility
FROM nginxinc/nginx-unprivileged:alpine

# Copy built assets
COPY --from=build /app/dist /usr/share/nginx/html

# nginx config for SPA routing + API proxy (non-root, port 8080).
#
# The config lives in a TEMPLATE, not an inlined literal, so the API upstream can
# be a variable. See frontend/default.conf.template for the full reasoning: an
# inlined literal upstream made nginx resolve the backend Service name at startup
# and refuse to boot anywhere that name does not resolve.
USER root
COPY default.conf.template /etc/nginx/templates/default.conf.template
RUN rm -f /etc/nginx/conf.d/default.conf && \
    chown -R nginx:nginx /usr/share/nginx/html

# NGINX_ENTRYPOINT_LOCAL_RESOLVERS gates 15-local-resolvers.envsh, which is what
# populates NGINX_LOCAL_RESOLVERS from /etc/resolv.conf. Without it the resolver
# directive keeps its literal ${NGINX_LOCAL_RESOLVERS} text and nginx will not start.
ENV NGINX_ENTRYPOINT_LOCAL_RESOLVERS=1
# Mandatory. envsubst would otherwise blank out nginx's OWN runtime variables
# ($host, $remote_addr, $scheme, ...) because they look like shell variables.
ENV NGINX_ENVSUBST_FILTER="NGINX_LOCAL_RESOLVERS|TASKS_BACKEND_HOST|^CLOISTR_"
ENV TASKS_BACKEND_HOST="cloistr-tasks-backend.cloistr.svc.cluster.local"

# Runtime service config served at /config.js (see default.conf.template).
# Deliberately EMPTY. The deployment supplies every value (cloistr-config, both
# overlays). An image with production addresses as defaults meant a staging
# deployment missing a key silently talked to production; empty means it fails
# where someone can see it. They are set to "" rather than left unset because
# nginx's envsubst leaves an unset variable as literal ${...} text, which the
# app would then use as an address.
ENV CLOISTR_RELAY_URL="" \
    CLOISTR_SIGNER_URL="" \
    CLOISTR_BLOSSOM_URL="" \
    CLOISTR_DISCOVERY_URL="" \
    CLOISTR_APP_URL="" \
    CLOISTR_ENVIRONMENT="" \
    CLOISTR_BASE_DOMAIN=""

USER nginx

EXPOSE 8080

CMD ["nginx", "-g", "daemon off;"]
