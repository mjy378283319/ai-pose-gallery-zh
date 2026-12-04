# syntax=docker/dockerfile:1
# 两阶段构建：Node 构建前端，运行期只带 dist + server.mjs
# 图库素材（data/thumbs/img 约 1.14 GB）已外挂 NAS，通过 ASSETS_DIR 挂载只读卷提供，
# 不再烘进镜像；镜像体积从 ~1.2 GB 降到几十 MB，代码更新不再重传素材。

FROM node:22-bookworm-slim AS build
WORKDIR /app
RUN npm install -g pnpm@10 --no-audit --no-fund
COPY package.json pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile
COPY . .
RUN pnpm build

FROM node:22-bookworm-slim
WORKDIR /app
# APP_VERSION 由 CI 传入语义化版本号（如 1.0.0）；界面与 /healthz 显示，便于核对是否拉到最新镜像
ARG APP_VERSION=dev
ENV NODE_ENV=production \
    PORT=8080 \
    COMFYUI_URL=http://127.0.0.1:8188 \
    COMFY_BASE_URL=/comfy \
    APP_VERSION=${APP_VERSION}
COPY --from=build /app/dist ./dist
COPY og-cover.jpg robots.txt sitemap.xml ./
COPY server.mjs ./
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8080)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "server.mjs"]
