FROM node:20-alpine

WORKDIR /app

# Install deps first for layer caching.
COPY package.json ./
# No package-lock.json yet -- `npm install` on first build generates one.
# On CI/CD you'd want to commit it and use `npm ci` here instead.
RUN npm install --omit=dev --no-audit --no-fund

COPY src ./src

# Don't run as root inside the container.
USER node

ENV NODE_ENV=production
# Default port the HTTP server binds to; override via env if needed.
ENV BOT_PORT=4000

CMD ["node", "src/index.js"]
