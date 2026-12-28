# syntax=docker/dockerfile:1
# rt-docker-v1 · dashboard 镜像（Node 22-slim · 多阶段 builder+runner）
# 构建上下文 = 仓库根（compose build context: .）
# 运行：tsx src/server/index.ts，PORT=3456，DB 落 /app/data（外挂卷）
# 红线：runner 不带 devDependencies；构建期不触网拉行情（只 npm 装依赖）

########## builder ##########
FROM node:22-slim AS builder
WORKDIR /app

# 构建工具链：better-sqlite3 需要预编译二进制（node-gyp 兜底要 python3/make/g++；
# 优先走 prebuilt 二进制，工具链仅兜底）。curl 供 HEALTHCHECK 用。
RUN apt-get update \
    && apt-get install -y --no-install-recommends \
       python3 make g++ curl ca-certificates \
    && rm -rf /var/lib/apt/lists/*

# 核心包装管理器：仓库锁 pnpm@12.29.0（pnpm-lock.yaml 为唯一锁源，锁定版本）
RUN corepack enable && corepack prepare pnpm@12.29.0 --activate

# 先拷锁文件+manifest 层缓存依赖
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./

# 红线 §0.4：构建期只装依赖，不启动任何行情拉取。
# frozen-lockfile 保证与 pnpm-lock.yaml 完全一致。
RUN pnpm install --frozen-lockfile

# 再拷源码构建（tsc → dist/）
COPY tsconfig.json ./
COPY src ./src
RUN pnpm run build

########## runner ##########
FROM node:22-slim AS runner
WORKDIR /app
ENV NODE_ENV=production \
    PORT=3456 \
    AKSHARE_BASE_URL=http://sidecar:3460 \
    DB_DIR=/app/data \
    HOME=/tmp

# curl 供 HEALTHCHECK（node:22-slim 无 curl）
RUN apt-get update \
    && apt-get install -y --no-install-recommends curl ca-certificates \
    && rm -rf /var/lib/apt/lists/*

# 只带生产依赖 + 构建产物 + 源码（tsx 运行时直跑 src/server/index.ts）
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/package.json ./package.json
COPY --from=builder /app/pnpm-lock.yaml ./pnpm-lock.yaml
COPY --from=builder /app/pnpm-workspace.yaml ./pnpm-workspace.yaml
COPY --from=builder /app/tsconfig.json ./tsconfig.json
COPY --from=builder /app/src ./src

RUN mkdir -p /app/data /app/cache && chown -R node:node /app

USER node
EXPOSE 3456

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=5 \
  CMD curl -fsS http://localhost:3456/api/health || exit 1

# tsx 由 pnpm 装在 node_modules/.bin（devDep 但 runner 保留——运行方式=tsx 直跑）
CMD ["./node_modules/.bin/tsx", "src/server/index.ts"]
