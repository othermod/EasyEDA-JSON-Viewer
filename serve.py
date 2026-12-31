#!/usr/bin/env python3
"""Local static server for the EasyEDA PCB viewer.

Serves this directory and adds GET /_files → a JSON list of board files
(boards/**/*.json plus any *.json next to index.html). The viewer only uses it
for auto-discovery when no boards.json catalogue exists; the deployed site is
plain static hosting.
"""
import http.server
import json
import os
import socketserver
import sys
import urllib.parse

ROOT = os.path.dirname(os.path.abspath(__file__))
PORT = int(sys.argv[1]) if len(sys.argv) > 1 else 8017


def board_files():
    files = []
    boards = os.path.join(ROOT, "boards")
    for dirpath, dirnames, filenames in os.walk(boards):
        dirnames[:] = sorted(d for d in dirnames if not d.startswith("."))
        for f in sorted(filenames):
            if f.lower().endswith(".json") and not f.startswith("."):
                files.append(os.path.relpath(os.path.join(dirpath, f), ROOT).replace(os.sep, "/"))
    try:
        names = [f for f in os.listdir(ROOT)
                 if f.lower().endswith(".json") and not f.startswith(".")]
    except OSError:
        names = []
    files += sorted(names)
    return files


class Handler(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=ROOT, **kwargs)

    def end_headers(self):
        # keep local development honest: never cache source files
        self.send_header("Cache-Control", "no-store")
        super().end_headers()

    def do_GET(self):
        path = urllib.parse.urlparse(self.path).path
        if path == "/_files":
            body = json.dumps(board_files()).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        super().do_GET()

    def log_message(self, fmt, *args):
        pass  # quiet


class Server(socketserver.ThreadingTCPServer):
    allow_reuse_address = True


if __name__ == "__main__":
    with Server(("127.0.0.1", PORT), Handler) as httpd:
        print(f"EasyEDA PCB Viewer → http://127.0.0.1:{PORT}/")
        try:
            httpd.serve_forever()
        except KeyboardInterrupt:
            pass
