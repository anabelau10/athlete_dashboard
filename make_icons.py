#!/usr/bin/env python3
"""Generate PWA icons with no third-party dependencies.

A rising bar motif on the dark surface colour. Run once:
    python3 make_icons.py
"""
import struct
import zlib

BG = (0x0b, 0x0d, 0x10)
FG = (0x3d, 0xdc, 0x97)
DIM = (0x5a, 0xa9, 0xff)


def png(path, w, h, pixels):
    raw = b''.join(b'\x00' + bytes(v for px in row for v in px) for row in pixels)

    def chunk(tag, data):
        c = tag + data
        return struct.pack('>I', len(data)) + c + struct.pack('>I', zlib.crc32(c) & 0xffffffff)

    with open(path, 'wb') as f:
        f.write(b'\x89PNG\r\n\x1a\n')
        f.write(chunk(b'IHDR', struct.pack('>IIBBBBB', w, h, 8, 2, 0, 0, 0)))
        f.write(chunk(b'IDAT', zlib.compress(raw, 9)))
        f.write(chunk(b'IEND', b''))


def render(size, inset=0.0):
    """inset: fraction of each edge reserved as maskable safe zone."""
    pad = int(size * inset)
    inner = size - 2 * pad
    grid = [[BG for _ in range(size)] for _ in range(size)]

    # Four bars of increasing height, the last in a contrasting colour so the
    # icon still reads as "rising" in greyscale.
    bars = [(0.34, FG), (0.52, FG), (0.70, FG), (0.92, DIM)]
    margin = inner * 0.16
    span = inner - 2 * margin
    bw = span / (len(bars) * 2 - 1)

    for i, (frac, colour) in enumerate(bars):
        x0 = int(pad + margin + i * bw * 2)
        x1 = int(x0 + bw)
        bh = int(span * frac)
        y1 = int(pad + inner - margin)
        y0 = y1 - bh
        for y in range(max(0, y0), min(size, y1)):
            for x in range(max(0, x0), min(size, x1)):
                grid[y][x] = colour
    return grid


for name, size, inset in [
    ('icon-180.png', 180, 0.0),
    ('icon-192.png', 192, 0.0),
    ('icon-512.png', 512, 0.0),
    ('icon-512-maskable.png', 512, 0.10),
]:
    png(name, size, size, render(size, inset))
    print('wrote', name)
