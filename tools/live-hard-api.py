"""Fixture API of the ratelimit task: eight pages of items, 429 with Retry-After on every third request.
Usage: python3 live-hard-api.py <items.json> <access-log>
The access log holds one line per request: <epoch seconds with fractions> <status>.
"""
import json
import sys
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

ITEMS = json.load(open(sys.argv[1]))
LOG = sys.argv[2]
PAGES = 8
STATE = {"count": 0}
PAGE = int(sys.argv[3]) if len(sys.argv) > 3 else 18090


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *_args):
        pass

    def do_GET(self):
        url = urlparse(self.path)
        STATE["count"] += 1
        status = 429 if STATE["count"] % 3 == 0 else 200
        with open(LOG, "a") as log:
            log.write(f"{time.time():.3f} {status}\n")
        if status == 429:
            body = b'{"error":"rate limited"}'
            self.send_response(429)
            self.send_header("Retry-After", "1")
        elif url.path in ("/items", "/items.json"):
            page = int((parse_qs(url.query).get("page") or ["1"])[0])
            size = len(ITEMS) // PAGES
            body = json.dumps({"page": page, "pages": PAGES, "items": ITEMS[(page - 1) * size : page * size]}).encode()
            self.send_response(200)
        else:
            body = b"not found"
            self.send_response(404)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


ThreadingHTTPServer(("127.0.0.1", PAGE), Handler).serve_forever()
