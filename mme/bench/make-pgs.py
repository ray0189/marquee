#!/usr/bin/env python3
"""Writes a small, valid PGS (.sup) subtitle stream for testing: three timed bitmap captions, each a coloured
banner with a stripe pattern (opaque fill, half-transparent border), then a clear. Usage: make-pgs.py out.sup"""
import struct, sys

W, H = 1280, 720

def seg(kind, body, pts):
    t = int(pts * 90000)
    return b"PG" + struct.pack(">II", t, t) + bytes([kind]) + struct.pack(">H", len(body)) + body

def rle(rows):
    out = bytearray()
    for row in rows:
        x = 0
        while x < len(row):
            c = row[x]
            n = 1
            while x + n < len(row) and row[x + n] == c and n < 16383:
                n += 1
            if c == 0:
                out += bytes([0, n]) if n < 64 else bytes([0, 0x40 | (n >> 8), n & 0xFF])
            elif n < 3:
                out += bytes([c]) * n
            else:
                out += bytes([0, 0x80 | n, c]) if n < 64 else bytes([0, 0xC0 | (n >> 8), n & 0xFF, c])
            x += n
        out += b"\x00\x00"
    return bytes(out)

def display_set(pts, comp, obj=None, ycbcr=(235, 128, 128)):
    out = b""
    if obj is None:
        out += seg(0x16, struct.pack(">HHBHBBBB", W, H, 0x10, comp, 0x00, 0, 0, 0), pts)
        out += seg(0x17, bytes([0]), pts)
        return out + seg(0x80, b"", pts)
    w, h, x, y = obj
    rows = []
    for j in range(h):
        border = j < 4 or j >= h - 4
        rows.append([2 if border or i < 4 or i >= w - 4 else (1 if (i // 24 + j // 12) % 2 == 0 else 3) for i in range(w)])
    data = rle(rows)
    out += seg(0x16, struct.pack(">HHBHBBBB", W, H, 0x10, comp, 0x80, 0, 0, 1) + struct.pack(">HBBHH", 0, 0, 0, x, y), pts)
    out += seg(0x17, bytes([1, 0]) + struct.pack(">HHHH", x, y, w, h), pts)
    y_, cr, cb = ycbcr
    out += seg(0x14, bytes([0, 0]) + bytes([1, y_, cr, cb, 255, 2, 16, 128, 128, 128, 3, 81, 90, 240, 255]), pts)
    body = struct.pack(">HBB", 0, 0, 0xC0) + struct.pack(">I", len(data) + 4)[1:] + struct.pack(">HH", w, h) + data
    out += seg(0x15, body, pts)
    return out + seg(0x80, b"", pts)

sup = b""
events = [(1.0, 4.0, (600, 80, 340, 600), (235, 128, 128)), (6.0, 10.0, (800, 100, 240, 560), (145, 54, 34)), (12.0, 20.0, (400, 60, 440, 60), (82, 240, 90))]
for i, (a, b, box, col) in enumerate(events):
    sup += display_set(a, i * 2, box, col)
    sup += display_set(b, i * 2 + 1)
open(sys.argv[1], "wb").write(sup)
print(f"wrote {len(sup)} bytes, {len(events)} captions")
