FROM node:20-bookworm-slim

WORKDIR /app
ENV NODE_ENV=production
ENV WA_AUTH_DIR=/data/auth

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY src ./src
COPY docker-entrypoint.sh /usr/local/bin/ev-wa-bot-entrypoint
RUN chmod 755 /usr/local/bin/ev-wa-bot-entrypoint

ENTRYPOINT ["/usr/local/bin/ev-wa-bot-entrypoint"]
