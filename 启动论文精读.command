#!/bin/zsh -l
set -eu
cd "$(dirname "$0")"
export PATH="/opt/homebrew/bin:$HOME/.npm-global/bin:$HOME/.local/bin:/usr/local/bin:$PATH"
py="python3"
if [[ -x .venv/bin/python ]]; then py=".venv/bin/python"; fi
if ! "$py" -c 'import pymupdf, docx, bs4, requests' 2>/dev/null; then
  echo "首次启动，正在准备本地解析环境…"
  python3 -m venv .venv
  py=".venv/bin/python"
  "$py" -m pip install -r requirements.txt
fi
echo '关闭本窗口会停止本次启动的服务，重开后可继续阅读。'
exec "$py" app.py --open
