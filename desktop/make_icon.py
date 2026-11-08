"""Builds the app icon from the brand logo (branding/mixr-icon.svg):
build/icon.ico (16-256 px, for the installer, window and shortcuts) and build/icon.png (256 px).

Each size is rendered by headless Microsoft Edge (always present on Windows 10/11), then packed
into a multi-resolution .ico with the standard library only.
Run: python make_icon.py
"""
import shutil
import struct
import subprocess
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
SVG = HERE.parent / "branding" / "mixr-icon.svg"
OUT = HERE / "build"
SIZES = [16, 24, 32, 48, 64, 128, 256]
EDGE_PATHS = [
    Path(r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe"),
    Path(r"C:\Program Files\Microsoft\Edge\Application\msedge.exe"),
]


def edge() -> Path:
    for p in EDGE_PATHS:
        if p.exists():
            return p
    found = shutil.which("msedge") or shutil.which("chrome")
    if not found:
        raise SystemExit("Microsoft Edge or Chrome is needed to render the icon")
    return Path(found)


def render(size: int, work: Path) -> bytes:
    page = work / f"icon{size}.html"
    page.write_text(
        "<!doctype html><html><head><style>html,body{margin:0;background:transparent;overflow:hidden}</style></head>"
        f'<body><img src="{SVG.as_uri()}" width="{size}" height="{size}" style="display:block"></body></html>',
        encoding="utf-8",
    )
    png = work / f"icon{size}.png"
    subprocess.run(
        [str(edge()), "--headless=new", "--disable-gpu", "--hide-scrollbars", f"--user-data-dir={work / 'profile'}",
         "--allow-file-access-from-files", "--default-background-color=00000000",
         f"--window-size={size},{size}", f"--screenshot={png}", page.as_uri()],
        check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=60,
    )
    return png.read_bytes()


def main() -> None:
    OUT.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory() as tmp:
        work = Path(tmp)
        pngs = [render(s, work) for s in SIZES]
    header = struct.pack("<HHH", 0, 1, len(SIZES))
    offset = 6 + 16 * len(SIZES)
    entries = b""
    for s, p in zip(SIZES, pngs):
        entries += struct.pack("<BBBBHHII", s % 256, s % 256, 0, 0, 1, 32, len(p), offset)
        offset += len(p)
    (OUT / "icon.ico").write_bytes(header + entries + b"".join(pngs))
    (OUT / "icon.png").write_bytes(pngs[-1])
    print("wrote", OUT / "icon.ico", f"({len(SIZES)} sizes)")


if __name__ == "__main__":
    main()
