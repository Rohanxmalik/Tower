# Tower — hosted HTTP coordination server for a team.
# Build:  docker build -t tower .
# Run:    docker run -p 4319:4319 -e TOWER_TOKEN=your-secret -v tower-data:/app/.tower tower
#
# Its data is in /app/.tower. Put a disk there, or name another folder in TOWER_DATA_DIR;
# without a disk everything is gone when the container is replaced.

FROM node:22-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/shared/package.json packages/shared/
COPY packages/server/package.json packages/server/
COPY packages/cli/package.json packages/cli/
RUN npm ci
COPY . .
RUN npm run build

FROM node:22-slim
# Pull in Debian security patches newer than the base image.
RUN apt-get update && apt-get upgrade -y && rm -rf /var/lib/apt/lists/*
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/packages ./packages
COPY --from=build /app/package.json ./package.json
COPY docker-entrypoint.sh /usr/local/bin/
RUN chmod +x /usr/local/bin/docker-entrypoint.sh && mkdir -p /app/.tower && chown node:node /app/.tower
EXPOSE 4319
# No VOLUME: Railway refuses images that have one, and it would only hide that no disk is
# there. No USER either: the entrypoint starts as root to take over a disk that was mounted
# as root, and runs Tower as `node`.
ENTRYPOINT ["docker-entrypoint.sh"]
# Bind 0.0.0.0 so the container is reachable; honour $PORT (Render/Railway/Fly set it,
# default 4319). Set TOWER_TOKEN to require auth.
CMD ["node", "packages/cli/dist/index.js", "serve", "--http", "--host", "0.0.0.0"]
