"""Draw the program icon launcher/icon.png (a 3D building frame; needs Pillow).

    python tools/make_icon.py
"""

from pathlib import Path

from PIL import Image, ImageDraw

ROOT = Path(__file__).resolve().parent.parent
S = 4                      # draw at 4x and scale down for smooth lines
N = 256 * S


def main() -> Path:
    img = Image.new("RGBA", (N, N), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    d.rounded_rectangle([8 * S, 8 * S, 248 * S, 248 * S], radius=44 * S, fill=(22, 44, 72, 255))
    xs, ys = [64, 116, 168], [206, 158, 110, 62]      # front frame: columns, floors (y down)
    dx, dy = 30, -22                                   # depth offset of the back frame
    back, side, front, accent = (96, 140, 190, 255), (150, 185, 225, 255), (240, 245, 250, 255), (255, 150, 40, 255)

    def line(p, q, color, w):
        d.line([(p[0] * S, p[1] * S), (q[0] * S, q[1] * S)], fill=color, width=w * S)

    for y in ys[1:]:
        line((xs[0] + dx, y + dy), (xs[-1] + dx, y + dy), back, 6)
    for x in xs:
        line((x + dx, ys[0] + dy), (x + dx, ys[-1] + dy), back, 6)
    for y in ys[1:]:
        for x in (xs[0], xs[-1]):
            line((x, y), (x + dx, y + dy), side, 6)
    line((xs[-1], ys[-1]), (xs[-1] + dx, ys[-1] + dy), side, 6)
    for x in xs:
        line((x, ys[0]), (x, ys[-1]), front, 9)
    for k, y in enumerate(ys[1:]):
        line((xs[0], y), (xs[-1], y), accent if k == 1 else front, 9)
    for x in xs:                                       # supports
        d.polygon([((x - 13) * S, (ys[0] + 18) * S), ((x + 13) * S, (ys[0] + 18) * S), (x * S, (ys[0] + 2) * S)],
                  fill=side)
    out = ROOT / "launcher" / "icon.png"
    img.resize((256, 256), Image.LANCZOS).save(out)
    return out


if __name__ == "__main__":
    print(main())
