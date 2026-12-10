FROM public.ecr.aws/docker/library/node:24-slim AS builder
WORKDIR /app

RUN corepack enable && corepack prepare pnpm@10.28.0 --activate

COPY package.json pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile

COPY tsconfig.json vite.config.ts ./
COPY src ./src

RUN pnpm run build
RUN pnpm prune --prod

FROM public.ecr.aws/docker/library/node:24-slim AS runner
WORKDIR /app

ENV NODE_ENV=production

COPY --from=builder /app/package.json ./
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/dist ./dist

# `skybridge start` maps the Compute `PORT` to Skybridge's `__PORT`.
CMD ["node_modules/.bin/skybridge", "start"]
