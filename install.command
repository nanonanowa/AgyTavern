#!/usr/bin/env bash
set -euo pipefail
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
echo ""
echo "============================================================"
echo "  AgyTavern 一键安装向导 (macOS / Linux)"
echo "============================================================"
echo ""
if ! command -v node >/dev/null 2>&1; then
  echo "[错误] 未检测到 Node.js。请先前往 https://nodejs.org 安装 Node.js 20+ 后重试。"
  read -r -p "按回车键关闭窗口..."
  exit 1
fi
node "$DIR/scripts/setup.mjs" install "$@"
echo ""
read -r -p "安装完成，按回车键关闭窗口..."
