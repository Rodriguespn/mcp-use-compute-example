FROM public.ecr.aws/docker/library/node:22-slim AS builder
WORKDIR /app

RUN corepack enable && corepack prepare pnpm@10.28.0 --activate

COPY package.json pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile

COPY tsconfig.json mcp-env.d.ts start.mjs ./
COPY src ./src
COPY views ./views

RUN pnpm run build
RUN pnpm prune --prod

FROM public.ecr.aws/docker/library/node:22-slim AS runner
WORKDIR /app

ENV NODE_ENV=production

COPY --from=builder /app/package.json ./
COPY --from=builder /app/start.mjs ./
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/.mcp-use ./.mcp-use

CMD ["node", "start.mjs"]
