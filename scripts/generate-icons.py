#!/usr/bin/env python3
"""Optional one-off tool: regenerates the VORTEX mark and PWA icons.

The generated files in public/icons/ are committed, so you do NOT need to run
this to build or run the app. It needs Pillow:  pip install pillow

Mark geometry: three spiral arms rotated 120 degrees apart (a vortex seen from
above). The same arm paths are inlined in public/index.html for the in-app logo.
"""
import math
import pathlib
import sys

from PIL import Image, ImageDraw

OUT = pathlib.Path(__file__).resolve().parent.parent / "public" / "icons"
BG = (15, 20, 30)        # #0F141E
FG = (79, 195, 204)      # #4FC3CC
ARM_OPACITY = (1.0, 0.65, 0.38)


def arm_points(offset, cx=50.0, cy=50.0, steps=90):
    """Points (in a 100x100 box) for one spiral arm starting at `offset` radians."""
    pts = []
    for i in range(steps + 1):
        t = i / steps
        theta = offset + t * 1.25 * 2 * math.pi
        r = 5 + 41 * (t ** 0.85)
        pts.append((cx + r * math.cos(theta), cy + r * math.sin(theta)))
    return pts


def arm_path(offset):
    pts = arm_points(offset)
    return "M" + " L".join(f"{x:.1f} {y:.1f}" for x, y in pts)


ARMS = [arm_path(k * 2 * math.pi / 3) for k in range(3)]


def write_svg():
    # Full-bleed background so the icon also works as a maskable icon:
    # the mark stays inside the central ~80% safe zone.
    paths = "\n".join(
        f'  <path d="{d}" opacity="{o}"/>' for d, o in zip(ARMS, ARM_OPACITY)
    )
    svg = (
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">\n'
        '  <rect width="100" height="100" fill="#0F141E"/>\n'
        '  <g transform="translate(50 50) scale(0.72) translate(-50 -50)" '
        'fill="none" stroke="#4FC3CC" stroke-width="7" stroke-linecap="round" '
        'stroke-linejoin="round">\n'
        f"{paths}\n  </g>\n</svg>\n"
    )
    (OUT / "icon.svg").write_text(svg)


def write_png(size):
    ss = 4  # supersample for smooth edges
    big = size * ss
    img = Image.new("RGBA", (big, big), BG + (255,))
    scale = 0.72
    for k, op in enumerate(ARM_OPACITY):
        layer = Image.new("RGBA", (big, big), (0, 0, 0, 0))
        d = ImageDraw.Draw(layer)
        pts = [
            (
                (50 + (x - 50) * scale) / 100 * big,
                (50 + (y - 50) * scale) / 100 * big,
            )
            for x, y in arm_points(k * 2 * math.pi / 3)
        ]
        w = int(7 * scale / 100 * big)
        color = FG + (int(255 * op),)
        d.line(pts, fill=color, width=w, joint="curve")
        for px, py in (pts[0], pts[-1]):  # round caps
            d.ellipse([px - w / 2, py - w / 2, px + w / 2, py + w / 2], fill=color)
        img = Image.alpha_composite(img, layer)
    img = img.resize((size, size), Image.LANCZOS).convert("RGB")
    img.save(OUT / f"icon-{size}.png", optimize=True)


if __name__ == "__main__":
    OUT.mkdir(parents=True, exist_ok=True)
    write_svg()
    for s in (180, 192, 512):
        write_png(s)
    if "--print-arms" in sys.argv:
        for d in ARMS:
            print(d)
    print("Wrote icons to", OUT)
