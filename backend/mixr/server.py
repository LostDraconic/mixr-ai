"""Standalone entry point used by the desktop app (and frozen by PyInstaller into mixr-backend.exe).

    mixr-backend.exe --port 8765 --data "%APPDATA%\\MIXR AI\\data" --ui <path to built UI>

Prints `MIXR_READY <port>` once the HTTP server is accepting connections.
"""
from __future__ import annotations

import argparse
import multiprocessing
import os
import sys
from pathlib import Path


def default_data_dir() -> Path:
    base = os.environ.get("APPDATA") or str(Path.home())
    return Path(base) / "MIXR AI" / "data"


def main() -> None:
    multiprocessing.freeze_support()
    ap = argparse.ArgumentParser(prog="mixr-backend")
    ap.add_argument("--port", type=int, default=8765)
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--data", default=None)
    ap.add_argument("--ui", default=None)
    args = ap.parse_args()

    data = Path(args.data) if args.data else default_data_dir()
    data.mkdir(parents=True, exist_ok=True)
    os.environ["MIXR_DATA"] = str(data)
    if args.ui:
        os.environ["MIXR_UI_DIR"] = args.ui
    # numba's on-disk JIT cache must live somewhere writable (Program Files is not)
    os.environ.setdefault("NUMBA_CACHE_DIR", str(data / "numba-cache"))

    # windowless runs can have no stdout/stderr; give logging somewhere to go
    if sys.stdout is None or sys.stderr is None:
        log = open(data / "backend.log", "a", buffering=1, encoding="utf-8")  # noqa: SIM115
        sys.stdout = sys.stdout or log
        sys.stderr = sys.stderr or log

    import uvicorn

    from mixr.main import create_app

    app = create_app(data)

    import threading
    import time

    config = uvicorn.Config(app, host=args.host, port=args.port, log_level="info", log_config=None)
    server = uvicorn.Server(config)

    def announce() -> None:
        while not server.started and not server.should_exit:
            time.sleep(0.05)
        if server.started:
            print(f"MIXR_READY {args.port}", flush=True)

    threading.Thread(target=announce, daemon=True).start()
    server.run()


if __name__ == "__main__":
    main()
