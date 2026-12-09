FROM node:22-bookworm-slim

RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund

COPY . .
RUN mkdir -p /app/.wrangler

EXPOSE 8787

CMD ["npm", "run", "dev", "--", "--ip", "0.0.0.0", "--port", "8787", "--persist-to", "/app/.wrangler/state"]
