"""Generates build/icon.ico (16-256 px) for the installer and window: a vinyl ring with a glowing centre.
Pure Python (zlib + struct), no image libraries needed. Run: python make_icon.py"""
import math
import struct
import zlib
from pathlib import Path


def render(n: int) -> bytes:
    rows = []
    c = (n - 1) / 2
    for y in range(n):
        row = bytearray([0])  # PNG filter: none
        for x in range(n):
            dx, dy = x - c, y - c
            r = math.hypot(dx, dy) / (n / 2)
            a = 0.0
            col = (0, 0, 0)
            if r <= 0.98:  # vinyl body
                col, a = (13, 16, 23), 1.0
                if 0.86 <= r <= 0.98:  # purple ring
                    t = 1 - abs(r - 0.92) / 0.06
                    col = tuple(int(13 + (v - 13) * t) for v in (166, 107, 255))
                for g in (0.5, 0.62, 0.74):  # grooves
                    if abs(r - g) < 0.012:
                        col = (40, 46, 62)
                if r <= 0.28:  # blue label with glow
                    t = 1 - r / 0.28
                    col = (int(47 + 60 * t), int(180 + 40 * t), 255)
                ang = math.atan2(dy, dx)
                if abs(ang + math.pi / 2) < 0.07 and 0.3 < r < 0.8:  # red needle mark
                    col = (255, 61, 99)
                edge = min(1.0, (0.98 - r) * n / 2)  # antialiased rim
                a = max(0.0, min(1.0, edge))
            row += bytes(col) + bytes([int(a * 255)])
        rows.append(bytes(row))
    raw = b"".join(rows)

    def chunk(t: bytes, d: bytes) -> bytes:
        return struct.pack(">I", len(d)) + t + d + struct.pack(">I", zlib.crc32(t + d) & 0xFFFFFFFF)

    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", n, n, 8, 6, 0, 0, 0)) + chunk(b"IDAT", zlib.compress(raw, 9)) + chunk(b"IEND", b"")


def main() -> None:
    sizes = [16, 24, 32, 48, 64, 128, 256]
    pngs = [render(s) for s in sizes]
    header = struct.pack("<HHH", 0, 1, len(sizes))
    offset = 6 + 16 * len(sizes)
    entries = b""
    for s, p in zip(sizes, pngs):
        entries += struct.pack("<BBBBHHII", s % 256, s % 256, 0, 0, 1, 32, len(p), offset)
        offset += len(p)
    out = Path(__file__).parent / "build"
    out.mkdir(exist_ok=True)
    (out / "icon.ico").write_bytes(header + entries + b"".join(pngs))
    (out / "icon.png").write_bytes(pngs[-1])
    print("wrote", out / "icon.ico")


if __name__ == "__main__":
    main()
