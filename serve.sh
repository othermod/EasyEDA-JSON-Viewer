#!/bin/bash
# Serve the viewer locally (fetching board JSON and GLB models needs a server).
# Usage: ./serve.sh [port]        → http://127.0.0.1:8017/
cd "$(dirname "$0")"
exec python3 serve.py "${1:-8017}"
