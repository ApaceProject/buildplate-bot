# buildplate-bot — long-running Discord process plus the community website
# API (node:http inside the same process, src/api.js).
# Environment comes from the container env (Coolify UI, docker run -e, or
# docker compose env_file); process.env always wins over a .env file.

FROM node:22-alpine

WORKDIR /app

# Production dependencies as a cacheable layer.
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

# Only what the runtime needs — an explicit whitelist, so .env never enters
# the image even by accident.
COPY src ./src
COPY scripts ./scripts

# The SQLite home: node-owned BEFORE the VOLUME declaration, so fresh named
# volumes inherit this directory's ownership and the unprivileged user below
# can write its database.
RUN mkdir -p /data && chown node:node /data

# The community website API (default port 3000, override with API_PORT).
# The SQLite database lives at /data/community.db — mount a volume there.
# /data is created node-owned so a FRESH named volume inherits the image
# directory's ownership (docker copies it on first mount); bind mounts need
# the host path writable by the container user, or the store falls back to
# :memory: (src/webstore.js) with a loud error in the logs.
EXPOSE 3000
VOLUME ["/data"]

USER node
CMD ["node", "src/bot.js"]
