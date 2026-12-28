# syntax=docker/dockerfile:1
# rt-docker-v1 · akshare-sidecar 镜像（Python 3.11-slim）
# 运行：uvicorn app:app --host 0.0.0.0 --port 3460（容器内必须 0.0.0.0 才能被
# dashboard 容器跨容器访问；compose 内仅内网，不映射宿主端口——宿主 :3460 留给
# launchd 侧车共存，dashboard 容器走 compose 网络名 sidecar:3460）
# 红线 §0.4：只装依赖不启动拉数；akshare 版本锁 1.18.88（requirements.txt）

FROM python:3.11-slim AS runner
WORKDIR /app

ENV PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1 \
    HOME=/tmp \
    XDG_CACHE_HOME=/tmp/.cache

# curl 供 HEALTHCHECK（python:3.11-slim 无 curl）
RUN apt-get update \
    && apt-get install -y --no-install-recommends curl ca-certificates \
    && rm -rf /var/lib/apt/lists/*

# 先拷 requirements 层缓存；akshare 1.18.88 锁版本（任务书 §1.2）
# 索引：清华 PyPI 镜像（§4 披露：官方 pypi CDN 在本网络下 lxml 解析失败，
# 镜像实测 69.6 MB/s 正常拉取；pandas/numpy 等大包同源，构建时间可控）
COPY sidewinder/akshare-sidecar/requirements.txt ./requirements.txt
RUN pip install --no-cache-dir -r requirements.txt \
    -i https://pypi.tuna.tsinghua.edu.cn/simple

# 再拷 app 源码
COPY sidewinder/akshare-sidecar/app.py ./app.py

RUN mkdir -p /tmp/.cache && chmod -R 777 /tmp/.cache

EXPOSE 3460

HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=5 \
  CMD curl -fsS http://localhost:3460/health || exit 1

CMD ["uvicorn", "app:app", "--host", "0.0.0.0", "--port", "3460"]
