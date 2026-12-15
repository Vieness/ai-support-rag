# Movie agent HTTP service for the Telegram bot (scripts/movies/bot/server.ts).
# Node runs the TypeScript sources directly; only production dependencies (pg) are installed.
FROM node:26-alpine

WORKDIR /app
ENV NODE_ENV=production \
    RUNNING_IN_DOCKER=1

COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force

COPY scripts ./scripts

USER node
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:8787/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "scripts/movies/bot/server.ts"]
