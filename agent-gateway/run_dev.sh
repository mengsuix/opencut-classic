#!/bin/bash
# 开发启动脚本。需要：
#   1. claude CLI 已安装（npm i -g @anthropic-ai/claude-code）
#   2. AGENT_PROVIDER=deepseek（默认）或 zhipu；deepseek 使用 DEEPSEEK_API_KEY，zhipu 使用 ZHIPU_API_KEY
#   3. 环境变量：DATABASE_URL（与 apps/web 共享）
#   4. 可选：DEV_BYPASS_AUTH=true 跳过鉴权（仅本地调试）
set -e
cd "$(dirname "$0")"
# 自动加载部署配置（含 COS / WaveSpeed 密钥）；其中同名变量会覆盖 shell 里已导出的值
if [ -f ../deploy/env ]; then
  set -a
  # shellcheck disable=SC1091
  . ../deploy/env
  set +a
fi
if [ ! -d .venv ]; then
  python3 -m venv .venv
fi
# 每次启动都对齐依赖：只在 .venv 不存在时安装的话，requirements.txt 新增的包不会生效
.venv/bin/pip install -q -r requirements.txt
if [ ! -f node_modules/hyperframes/bin/hyperframes.mjs ] || [ package-lock.json -nt node_modules/.package-lock.json ]; then
  npm ci --no-audit --no-fund
fi
exec .venv/bin/uvicorn app.main:app --host "${GATEWAY_HOST:-127.0.0.1}" --port "${GATEWAY_PORT:-8787}" --reload
