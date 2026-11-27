# D10 Lite: one image serving the API, MCP, public sites and the built React app on port 3000.
FROM oven/bun:1.3.11

# openssl: Prisma's schema engine (migrate deploy). ca-certificates: outbound HTTPS (Google, Meta, Plivo).
RUN apt-get update \
  && apt-get install -y --no-install-recommends openssl ca-certificates \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY . .
RUN bun install --frozen-lockfile

# Vite inlines these at build time.
ARG VITE_GOOGLE_MAPS_API_KEY=""
ARG VITE_APP_DOMAIN=""
ENV VITE_GOOGLE_MAPS_API_KEY=$VITE_GOOGLE_MAPS_API_KEY VITE_APP_DOMAIN=$VITE_APP_DOMAIN

RUN cd backend && bun --bun x prisma generate
RUN bun run build

ENV NODE_ENV=production PORT=3000
EXPOSE 3000
WORKDIR /app/backend
# All state (SQLite, call audio, images, knowledge base) lives under /app/backend/data, a mounted volume.
CMD ["sh", "-c", "mkdir -p data && bun --bun x prisma migrate deploy && exec bun index.ts"]
