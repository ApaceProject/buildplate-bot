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

# The community website API (default port 3000, override with API_PORT).
# The SQLite database lives at /data/community.db — mount a volume there.
EXPOSE 3000
VOLUME ["/data"]

USER node
CMD ["node", "src/bot.js"]
