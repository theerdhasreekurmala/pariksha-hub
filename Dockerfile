# syntax=docker/dockerfile:1.7-labs
# One image for every Node process (apis, workers, gateway, simulators, runner).
# Pick the process with the compose `command:`.
FROM node:22-bookworm-slim

WORKDIR /app
ENV NODE_ENV=development \
    NPM_CONFIG_UPDATE_NOTIFIER=false \
    NPM_CONFIG_FUND=false

# Manifests first (every workspace package.json, keeping folders) so `npm ci` is cached
# until dependencies change. New workspaces are picked up automatically.
COPY --parents package.json package-lock.json **/package.json ./
RUN npm ci --no-audit

COPY . .

EXPOSE 3000
CMD ["node", "--import", "tsx", "services/gateway/src/main.ts"]
