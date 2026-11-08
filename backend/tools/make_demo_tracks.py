"""Shim kept for the tests and command line; the generator lives in mixr/demo.py so the desktop build bundles it.

Usage: python tools/make_demo_tracks.py <output_dir>
"""
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from mixr.demo import *  # noqa: E402,F401,F403
from mixr.demo import write_all  # noqa: E402

if __name__ == "__main__":
    target = Path(sys.argv[1] if len(sys.argv) > 1 else "demo_tracks")
    for f in write_all(target):
        print(f)
