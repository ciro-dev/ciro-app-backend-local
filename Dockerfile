FROM node:24-bookworm-slim AS builder

RUN apt-get update && \
    apt-get install -y python3 make g++ && \
    rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Only the tests need the MongoDB program that this package downloads.
ENV MONGOMS_DISABLE_POSTINSTALL=1

COPY package*.json ./
RUN npm ci

COPY . .
RUN npm run build

FROM node:24-bookworm-slim AS dependencies

WORKDIR /app

COPY package*.json ./
RUN npm ci --omit=dev && npm cache clean --force

FROM node:24-bookworm-slim AS runner

# ffmpeg reads and remuxes uploaded reels (reel-video.ts).
RUN apt-get update && \
    apt-get install -y --no-install-recommends ca-certificates curl ffmpeg && \
    rm -rf /var/lib/apt/lists/*

WORKDIR /app

# The server refuses to start without it. docker-compose.yml can override it.
ENV NODE_ENV=production

COPY package*.json ./

# Copy pre-built node_modules from the dependencies stage (no reinstall)
COPY --from=dependencies /app/node_modules ./node_modules
COPY --from=builder /app/dist ./dist

# The only folders that the app writes to. Mounted folders keep the owner they
# have on the server: `chat-uploads-owner` in docker-compose.yml corrects it.
RUN mkdir -p uploads private-uploads && chown node:node uploads private-uploads
USER node

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD curl -f http://localhost:3000/health || exit 1

CMD ["node", "dist/main.js"]