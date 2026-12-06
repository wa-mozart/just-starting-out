#!/bin/zsh
cd -- "${0:A:h}" || exit 1
address="http://127.0.0.1:8765"
if [[ "$(/usr/bin/curl --noproxy '*' -fsS --max-time 2 "$address/api/health" 2>/dev/null)" == '{"app": "outfit-book"}' ]]; then
  /usr/bin/open "$address/"
  exit
fi
PYTHONDONTWRITEBYTECODE=1 exec python3 app.py --open
