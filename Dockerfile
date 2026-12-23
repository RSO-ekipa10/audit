# Image of the audit service in two stages: the build stage compiles the TypeScript, the runtime stage holds only
# the production dependencies, the compiled code and the SQL migrations. The base image is pinned by tag and digest
# (the Node.js major of "engines" in package.json); Dependabot proposes the updates.

# --- build -------------------------------------------------------------------------------------------------
FROM node:24.24.0-trixie-slim@sha256:fc3d17e5f2086c620cceb5410af6a7b1e44e6e3079865fbd991101784c896fe6 AS build
WORKDIR /app

# Dependencies first: this layer stays cached while only the source changes.
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts

COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build

# --- runtime -----------------------------------------------------------------------------------------------
FROM node:24.24.0-trixie-slim@sha256:fc3d17e5f2086c620cceb5410af6a7b1e44e6e3079865fbd991101784c896fe6 AS runtime
ENV NODE_ENV=production
WORKDIR /app

COPY package.json package-lock.json ./
# npm goes once it has done its part: nothing runs it here, and most known vulnerabilities of the base image are in it.
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force \
    && rm -rf /usr/local/lib/node_modules /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /opt/yarn-*

COPY --from=build /app/dist ./dist
# Read at start: dist/adapters/postgres/migrate.js finds them three folders up, beside dist.
COPY migrations ./migrations

# The commit this image is built from, for the logs and metrics; the service calls an empty one "unknown". Down here,
# since every layer below an ARG is built again when its value changes.
ARG VERSION=""
ENV SERVICE_VERSION=$VERSION

# The base image's unprivileged user; the chart enforces a non-root user and a read-only file system as well.
USER node
EXPOSE 8080
CMD ["node", "dist/main.js"]
