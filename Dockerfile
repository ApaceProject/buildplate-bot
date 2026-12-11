# buildplate-bot — long-running Discord process, no exposed ports.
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

USER node
CMD ["node", "src/bot.js"]
