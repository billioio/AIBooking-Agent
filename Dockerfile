# AI booking assistant: container image for any host that runs Docker (Render, Koyeb, Hugging Face Spaces, Fly.io, Railway, Cloud Run ...).
#
#   docker build -t ai-booking .
#   docker run --rm -p 10000:10000 ai-booking          then open http://127.0.0.1:10000
#
# The image needs no settings to start (demo calendar, built-in sample shop). Production settings are environment variables: see .env.example.

FROM node:22-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY scripts ./scripts
COPY src ./src
ENV BUILD_TESTS=0
RUN node scripts/build.mjs

FROM node:22-slim
ENV NODE_ENV=production \
    BIND=0.0.0.0 \
    PORT=10000 \
    SHOPS_FILE=config/shops.deploy.json
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=build /app/dist ./dist
COPY config ./config
RUN mkdir -p data && chown -R node:node /app
USER node
EXPOSE 10000
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+process.env.PORT+'/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
CMD ["node", "--disable-warning=ExperimentalWarning", "dist/server.mjs"]
