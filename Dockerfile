# Image of the audit service in two stages: the build stage compiles the TypeScript, the runtime stage holds only
# the production dependencies, the compiled code and the SQL migrations. The base image is pinned by tag and digest
# (the Node.js major of "engines" in package.json); Dependabot proposes the updates.

# --- build -------------------------------------------------------------------------------------------------
FROM node:24.22.2-trixie-slim@sha256:0820eaa85e07d0490446dd01d14707e17e6108a36988cf374899cd057eb3812d AS build
WORKDIR /app

# Dependencies first: this layer stays cached while only the source changes.
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts

COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build

# --- runtime -----------------------------------------------------------------------------------------------
FROM node:24.22.2-trixie-slim@sha256:0820eaa85e07d0490446dd01d14707e17e6108a36988cf374899cd057eb3812d AS runtime
ENV NODE_ENV=production
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force

COPY --from=build /app/dist ./dist
# Read at start: dist/adapters/postgres/migrate.js finds them three folders up, beside dist.
COPY migrations ./migrations

# The base image's unprivileged user; the chart enforces a non-root user and a read-only file system as well.
USER node
EXPOSE 8080
CMD ["node", "dist/main.js"]
