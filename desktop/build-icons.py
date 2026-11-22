"""Generate CodeY icon assets from geometry. Needs fontTools, Pillow and Chrome.

Outputs go to desktop/assets; apply-branding.py only reads those files.
"""

import math
from pathlib import Path
import io
import shutil
import struct
import subprocess
import tempfile

from fontTools.pens.svgPathPen import SVGPathPen
from fontTools.pens.transformPen import TransformPen
from fontTools.ttLib import TTFont
from fontTools.varLib.instancer import instantiateVariableFont
from PIL import Image

ASSETS = Path(__file__).resolve().parent / "assets"
CHROME = Path(r"C:\Program Files\Google\Chrome\Application\chrome.exe")
FONT = Path(r"C:\Windows\Fonts\bahnschrift.ttf")
NAVY, WHITE, GREEN = "#0B1A38", "#FFFFFF", "#34E0A1"

# Geometry on the 1024 app-icon grid.
DOT, JUNCTION, HEX_RIGHT, HEX_BOTTOM = (232, 292), (612, 480), (792, 334), (612, 772)
TEXT = dict(value="code", right=520, baseline=650, size=128, spacing=2, weight=600)
REGULAR = dict(line=64, dot=74, gap=12, hex=62, ring=34)
SMALL = dict(line=88, dot=84, gap=14, hex=70, ring=46)   # used at 32 px and below


def f(v):
    return f"{v:.2f}".rstrip("0").rstrip(".")


class Shapes:
    """Collects filled subpaths with a shared coordinate transform."""

    def __init__(self, scale=1.0, dx=0.0, dy=0.0):
        self.scale, self.dx, self.dy, self.parts = scale, dx, dy, []

    def pt(self, x, y):
        return f"{f(x * self.scale + self.dx)} {f(y * self.scale + self.dy)}"

    def circle(self, c, r):
        x, y = c
        rr = f(r * self.scale)
        self.parts.append(f"M{self.pt(x - r, y)}A{rr} {rr} 0 1 1 {self.pt(x + r, y)}"
                          f"A{rr} {rr} 0 1 1 {self.pt(x - r, y)}Z")

    def polygon(self, points, clockwise=True):
        area = sum(a[0] * b[1] - b[0] * a[1] for a, b in zip(points, points[1:] + points[:1]))
        if (area > 0) != clockwise:          # y-down: positive area is clockwise
            points = points[::-1]
        self.parts.append("M" + "L".join(self.pt(*p) for p in points) + "Z")

    def bar(self, a, b, width):
        (ax, ay), (bx, by) = a, b
        length = math.hypot(bx - ax, by - ay)
        nx, ny = -(by - ay) / length * width / 2, (bx - ax) / length * width / 2
        self.polygon([(ax + nx, ay + ny), (bx + nx, by + ny), (bx - nx, by - ny), (ax - nx, ay - ny)])

    def hex_ring(self, c, r, ring):
        def hexagon(radius):
            return [(c[0] + radius * math.cos(math.radians(-90 + 60 * i)),
                     c[1] + radius * math.sin(math.radians(-90 + 60 * i))) for i in range(6)]
        self.polygon(hexagon(r + ring / 2), clockwise=True)
        self.polygon(hexagon(r - ring / 2), clockwise=False)

    def d(self):
        return "".join(self.parts)


def toward(a, b, distance):
    length = math.hypot(b[0] - a[0], b[1] - a[1])
    return (a[0] + (b[0] - a[0]) * distance / length, a[1] + (b[1] - a[1]) * distance / length)


def mark(shapes, g):
    """Lines and hex rings in one color; the dot is returned separately so it can be green."""
    shapes.bar(toward(DOT, JUNCTION, g["dot"] + g["gap"]), JUNCTION, g["line"])
    shapes.bar(JUNCTION, toward(HEX_RIGHT, JUNCTION, g["hex"]), g["line"])
    shapes.bar(JUNCTION, toward(HEX_BOTTOM, JUNCTION, g["hex"]), g["line"])
    shapes.circle(JUNCTION, g["line"] / 2)
    shapes.hex_ring(HEX_RIGHT, g["hex"], g["ring"])
    shapes.hex_ring(HEX_BOTTOM, g["hex"], g["ring"])
    dot = Shapes(shapes.scale, shapes.dx, shapes.dy)
    dot.circle(DOT, g["dot"])
    return dot.d()
def text_path(shapes):
    font = instantiateVariableFont(TTFont(FONT), {"wght": TEXT["weight"], "wdth": 100})
    glyphs, cmap, hmtx = font.getGlyphSet(), font.getBestCmap(), font["hmtx"]
    em = TEXT["size"] / font["head"].unitsPerEm
    names = [cmap[ord(ch)] for ch in TEXT["value"]]
    width = sum(hmtx[n][0] * em for n in names) + TEXT["spacing"] * (len(names) - 1)
    x = TEXT["right"] - width
    pen = SVGPathPen(glyphs, ntos=f)
    for name in names:
        s = em * shapes.scale
        transform = (s, 0, 0, -s, x * shapes.scale + shapes.dx, TEXT["baseline"] * shapes.scale + shapes.dy)
        glyphs[name].draw(TransformPen(pen, transform))
        x += hmtx[name][0] * em + TEXT["spacing"]
    return pen.getCommands()


def app_svg(with_text, g):
    s = Shapes()
    dot = mark(s, g)
    body = s.d() + (text_path(s) if with_text else "")
    return (f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024" width="1024" height="1024">'
            f'<rect width="1024" height="1024" rx="232" fill="{NAVY}"/>'
            f'<path d="{body}" fill="{WHITE}"/><path d="{dot}" fill="{GREEN}"/></svg>')


def mark_svg(with_text, g, color="currentColor", box=None):
    """Mark without a plate. box=(size, padding) refits the artwork into that square."""
    if box:
        size, pad = box
        x0, y0 = DOT[0] - g["dot"], DOT[1] - g["dot"]
        x1 = HEX_RIGHT[0] + (g["hex"] + g["ring"] / 2)
        y1 = HEX_BOTTOM[1] + (g["hex"] + g["ring"] / 2)
        scale = (size - 2 * pad) / max(x1 - x0, y1 - y0)
        s = Shapes(scale, (size - (x1 - x0) * scale) / 2 - x0 * scale, (size - (y1 - y0) * scale) / 2 - y0 * scale)
        view = size
    else:
        s, view = Shapes(), 1024
    dot = mark(s, g)
    body = s.d() + (text_path(s) if with_text else "")
    return (f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {f(view)} {f(view)}">'
            f'<path d="{body}" fill="{color}"/><path d="{dot}" fill="{GREEN}"/></svg>'), body + dot


def render(svgs_by_size, work):
    """Rasterize {size: svg} with headless Chrome; returns {size: PNG bytes}."""
    sizes = sorted(svgs_by_size)
    cells, x = [], 0
    for size in sizes:
        name = f"s{size}.svg"
        (work / name).write_text(svgs_by_size[size], encoding="utf8")
        cells.append(f'<img src="{name}" style="position:absolute;left:{x}px;top:0;width:{size}px;height:{size}px">')
        x += size + 8
    (work / "sheet.html").write_text("<body style='margin:0'>" + "".join(cells) + "</body>", encoding="utf8")
    shot = work / "sheet.png"
    subprocess.run([str(CHROME), "--headless=new", "--disable-gpu", "--hide-scrollbars",
                    "--force-device-scale-factor=1", "--default-background-color=00000000",
                    f"--window-size={x},{max(sizes)}", f"--screenshot={shot}",
                    (work / "sheet.html").as_uri()], check=True, capture_output=True)
    sheet, out, x = Image.open(shot).convert("RGBA"), {}, 0
    for size in sizes:
        tile = sheet.crop((x, 0, x + size, size))
        path = work / f"t{size}.png"
        tile.save(path)
        out[size] = path.read_bytes()
        x += size + 8
    return out


def ico(images):
    sizes = sorted(images)
    directory = bytearray(struct.pack("<3H", 0, 1, len(sizes)))
    offset = 6 + 16 * len(sizes)
    for size in sizes:
        directory += struct.pack("<4B2H2I", size % 256, size % 256, 0, 0, 1, 32, len(images[size]), offset)
        offset += len(images[size])
    return bytes(directory) + b"".join(images[s] for s in sizes)
APP_SIZES = (16, 20, 24, 30, 32, 36, 40, 44, 48, 60, 64, 72, 80, 96, 128, 256)
TRAY_SIZES = (16, 20, 24, 32, 40, 48, 64, 256)
TEXT_MIN = 48   # below this the word "code" is unreadable, so the plain mark is used


HERO = 368          # native size of the home-page artwork (png still and mp4 loop)
HERO_MARK = 168     # mark height inside the artwork
HERO_FPS, HERO_SECONDS = 30, 3
FFMPEG = Path(r"D:\ffmpeg\ffmpeg-8.1.2-essentials_build\bin\ffmpeg.exe")


def hero_art(mark_color, background, work):
    """Return (still, frames) for the home artwork in one theme."""
    svg, _ = mark_svg(False, REGULAR, mark_color, box=(512, 18))
    folder = work / "mark"
    folder.mkdir(exist_ok=True)
    mark = Image.open(io.BytesIO(render({512: svg}, folder)[512])).convert("RGBA")
    mark = mark.resize((HERO_MARK, HERO_MARK), Image.LANCZOS)

    glow = Image.radial_gradient("L").resize((HERO * 2, HERO * 2))   # 0 centre, 255 edge
    glow = Image.eval(glow, lambda v: 255 - v).resize((HERO, HERO))

    def frame(intensity):
        image = Image.new("RGB", (HERO, HERO), background)
        tint = Image.new("RGB", (HERO, HERO), "#34E0A1").convert("RGBA")
        tint.putalpha(glow.point(lambda v: int(v * intensity)))
        image = Image.alpha_composite(image.convert("RGBA"), tint)
        image.alpha_composite(mark, ((HERO - HERO_MARK) // 2, (HERO - HERO_MARK) // 2))
        return image.convert("RGB")

    frames = []
    for i in range(HERO_FPS * HERO_SECONDS):
        wave = 0.5 - 0.5 * math.cos(2 * math.pi * i / (HERO_FPS * HERO_SECONDS))
        frames.append(frame(0.075 + 0.06 * wave))
    return frame(0.11), frames


def write_hero(name, mark_color, background, work):
    still, frames = hero_art(mark_color, background, work)
    still.save(ASSETS / "webview" / f"hero-{name}.png")
    folder = work / f"hero-{name}"
    folder.mkdir()
    for i, image in enumerate(frames):
        image.save(folder / f"f{i:03d}.png")
    subprocess.run([str(FFMPEG), "-loglevel", "error", "-y", "-framerate", str(HERO_FPS),
                    "-i", str(folder / "f%03d.png"), "-c:v", "libx264", "-pix_fmt", "yuv420p",
                    "-crf", "20", "-movflags", "+faststart",
                    str(ASSETS / "webview" / f"hero-{name}.mp4")], check=True)


def main():
    ASSETS.mkdir(exist_ok=True)
    (ASSETS / "webview").mkdir(exist_ok=True)
    app_text, app_small = app_svg(True, REGULAR), app_svg(False, SMALL)
    (ASSETS / "codey.svg").write_text(app_text, encoding="utf8")
    (ASSETS / "codey-small.svg").write_text(app_small, encoding="utf8")
    (ASSETS / "codey-mark.svg").write_text(mark_svg(True, REGULAR, box=(1024, 16))[0], encoding="utf8")
    (ASSETS / "codey-mark-small.svg").write_text(mark_svg(False, SMALL, box=(24, 0.5))[0], encoding="utf8")
    # One-color glyph on the 21-unit grid of the desktop's built-in logo slots.
    _, glyph = mark_svg(False, SMALL, box=(21, 0.5))
    (ASSETS / "codey-glyph-21.svg").write_text(
        f'<svg xmlns="http://www.w3.org/2000/svg" width="21" height="21" viewBox="0 0 21 21" fill="none">'
        f'<path d="{glyph}" fill="currentColor"/></svg>', encoding="utf8")

    def tray(color, size):
        return mark_svg(False, SMALL, color, box=(size, max(0.5, size / 32)))[0]

    def plain(color, size):
        return mark_svg(True, REGULAR, color, box=(size, size / 32))[0]

    work = Path(tempfile.mkdtemp(prefix="codey-icons-"))
    try:
        def batch(name, svgs):
            folder = work / name
            folder.mkdir()
            return render(svgs, folder)

        app = batch("app", {s: app_text if s >= TEXT_MIN else app_small for s in APP_SIZES + (104, 240, 1024)})
        (ASSETS / "codey.ico").write_bytes(ico({s: app[s] for s in APP_SIZES}))
        (ASSETS / "codey.png").write_bytes(app[256])
        for size in (104, 240, 1024):
            (ASSETS / "webview" / f"app-{size}.png").write_bytes(app[size])
        for theme, color in (("dark", WHITE), ("light", NAVY)):
            images = batch("tray-" + theme, {s: tray(color, s) for s in TRAY_SIZES})
            (ASSETS / f"codey-tray-{theme}.ico").write_bytes(ico(images))
            mark = batch("mark-" + theme, {224: plain(color, 224), 256: plain(color, 256)})
            (ASSETS / "webview" / f"mark-{'white' if color == WHITE else 'navy'}-224.png").write_bytes(mark[224])
            if color == WHITE:
                (ASSETS / "codey-login.png").write_bytes(mark[256])
        write_hero("light", NAVY, WHITE, work)
        write_hero("dark", WHITE, "#000000", work)
    finally:
        shutil.rmtree(work, ignore_errors=True)
    print("\n".join(sorted(str(p.relative_to(ASSETS)) for p in ASSETS.rglob("*") if p.is_file())))


if __name__ == "__main__":
    main()
