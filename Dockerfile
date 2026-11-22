
# ==========================================
# Stage 1: Base image
# ==========================================
FROM node:24-bookworm-slim AS base

ENV PNPM_HOME="/pnpm"
ENV PATH="$PNPM_HOME:$PATH"

RUN corepack enable

WORKDIR /app


# ==========================================
# Stage 2: Install dependencies
# ==========================================
FROM base AS dependencies

COPY package.json pnpm-lock.yaml ./

RUN pnpm install --frozen-lockfile


# ==========================================
# Stage 3: Build application
# ==========================================
FROM dependencies AS builder

COPY . .

# Prisma config requires DATABASE_URL.
# This is a build-time placeholder, NOT a real credential.
ENV DATABASE_URL="postgresql://build:build@localhost:5432/build"

RUN pnpm exec prisma generate

RUN pnpm exec tsc


# ==========================================
# Stage 4: Production dependencies
# ==========================================
FROM base AS production-dependencies

COPY package.json pnpm-lock.yaml ./

RUN pnpm install --prod --frozen-lockfile


# ==========================================
# Stage 5: Production runtime
# ==========================================
FROM base AS runtime

ENV NODE_ENV=production
ENV PORT=3001

COPY --from=production-dependencies /app/node_modules ./node_modules

COPY --from=builder /app/dist ./dist

COPY package.json ./

EXPOSE 3001

CMD ["node", "dist/server.js"]
