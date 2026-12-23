"""Run the real connector and exported UI with isolated data for the browser test."""

import argparse
import functools
import http.server
import logging
import os
import threading
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
import uvicorn
from app.main import app
from app.routers import auth


async def fixture_token():
    return "local-ui-test"


class QuietStaticHandler(http.server.SimpleHTTPRequestHandler):
    def log_message(self, format, *args):
        pass


# The isolated test uses a local model and does not contact an account service.
auth.ensure_valid_token = fixture_token


def main():
    logger = logging.getLogger("nexau.archs.main_sub.execution.middleware.context_compaction.middleware")
    logger.setLevel(logging.INFO)
    logger.addHandler(logging.StreamHandler())
    parser = argparse.ArgumentParser()
    parser.add_argument("--api-port", type=int, default=os.getenv("PORT"))
    parser.add_argument("--ui-port", type=int)
    args = parser.parse_args()
    if args.api_port is None:
        parser.error("--api-port or PORT is required")
    ui = None
    if args.ui_port is not None:
        handler = functools.partial(QuietStaticHandler, directory=str(ROOT / "frontend" / "out"))
        ui = http.server.ThreadingHTTPServer(("127.0.0.1", args.ui_port), handler)
        threading.Thread(target=ui.serve_forever, daemon=True).start()
    try:
        uvicorn.run(app, host="127.0.0.1", port=args.api_port, log_level="warning")
    finally:
        if ui is not None:
            ui.shutdown()
            ui.server_close()


if __name__ == "__main__":
    main()
