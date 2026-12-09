"""Generate CodeY K3 twin-droplet icon assets from exact parametric geometry.

Requires Pillow, headless Chrome, and FFmpeg.
Outputs go to desktop/assets; apply-branding.py only reads those files.
"""

import io
import math
from pathlib import Path
import shutil
import struct
import subprocess
import tempfile

from PIL import Image

ASSETS = Path(__file__).resolve().parent / "assets"
CHROME = Path(r"C:\Program Files\Google\Chrome\Application\chrome.exe")
DARK = "#0A0A0D"
WHITE = "#FFFFFF"

# Approved K3 ("bw-drop-k3-wide") short plump twin-droplet parameters on the 1024 grid.
K3_PARAMS = dict(
    R_out=306.0,
    r_head=112.0,
    target_gap=70.0,
    r_tip=20.0,
    sweep_deg=140.0,
    rot_deg=148.0,
    d1=0.26,
    d2=0.40,
    w_mid1=0.85,
    w_mid2=0.46,
    am=0.58,
    target_rmax=322.0,
)


def resolve_ffmpeg() -> Path:
    candidates = [
        Path(r"C:\ffmpeg\bin\ffmpeg.exe"),
        Path(shutil.which("ffmpeg") or ""),
        Path(r"D:\ffmpeg\ffmpeg-8.1.2-essentials_build\bin\ffmpeg.exe"),
    ]
    for path in candidates:
        if path.name and path.is_file():
            return path
    raise FileNotFoundError("Could not locate ffmpeg.exe")


def f(v: float) -> str:
    return f"{v:.2f}".rstrip("0").rstrip(".")


def bernstein4(p0: float, p1: float, p2: float, p3: float, p4: float, t: float) -> float:
    u = 1.0 - t
    return (
        (u ** 4) * p0
        + 4.0 * (u ** 3) * t * p1
        + 6.0 * (u ** 2) * (t ** 2) * p2
        + 4.0 * u * (t ** 3) * p3
        + (t ** 4) * p4
    )


def chain_to_cubic_svg(pts, move_first: bool = False) -> str:
    cmds = []
    if move_first:
        cmds.append(f"M{f(pts[0][0])} {f(pts[0][1])}")
    n = len(pts)
    for i in range(n - 1):
        p0 = pts[max(0, i - 1)]
        p1 = pts[i]
        p2 = pts[i + 1]
        p3 = pts[min(n - 1, i + 2)]
        cp1 = (p1[0] + (p2[0] - p0[0]) / 6.0, p1[1] + (p2[1] - p0[1]) / 6.0)
        cp2 = (p2[0] - (p3[0] - p1[0]) / 6.0, p2[1] - (p3[1] - p1[1]) / 6.0)
        cmds.append(f"C{f(cp1[0])} {f(cp1[1])} {f(cp2[0])} {f(cp2[1])} {f(p2[0])} {f(p2[1])}")
    return "".join(cmds)


def sample_envelope(spine_fn, radius_fn, n_samples: int = 44):
    eps = 1e-4
    left_pts = []
    right_pts = []
    for i in range(n_samples + 1):
        t = i / n_samples
        t_lo = max(0.0, t - eps)
        t_hi = min(1.0, t + eps)
        dt = t_hi - t_lo
        p = spine_fn(t)
        p_lo = spine_fn(t_lo)
        p_hi = spine_fn(t_hi)
        dx = (p_hi[0] - p_lo[0]) / dt
        dy = (p_hi[1] - p_lo[1]) / dt
        spd = math.hypot(dx, dy)
        tx, ty = dx / spd, dy / spd
        nx, ny = -ty, tx
        w = radius_fn(t)
        dw = (radius_fn(t_hi) - radius_fn(t_lo)) / dt
        c = max(-0.94, min(0.94, -dw / spd))
        sn = math.sqrt(max(0.0, 1.0 - c * c))
        left_pts.append((p[0] + w * (c * tx + sn * nx), p[1] + w * (c * ty + sn * ny)))
        right_pts.append((p[0] + w * (c * tx - sn * nx), p[1] + w * (c * ty - sn * ny)))
    return left_pts, right_pts


def envelope_to_svg_path(spine_fn, radius_fn, n_samples: int = 44, cx: float = 512.0, cy: float = 512.0) -> str:
    eps = 1e-4
    left_local, right_local = sample_envelope(spine_fn, radius_fn, n_samples=n_samples)
    left_pts = [(cx + x, cy + y) for x, y in left_local]
    right_pts = [(cx + x, cy + y) for x, y in right_local]

    r0 = radius_fn(0.0)
    r1 = radius_fn(1.0)

    def end_c(t_eval: float) -> float:
        t_lo = max(0.0, t_eval - eps)
        t_hi = min(1.0, t_eval + eps)
        dt = t_hi - t_lo
        p_lo, p_hi = spine_fn(t_lo), spine_fn(t_hi)
        spd = math.hypot((p_hi[0] - p_lo[0]) / dt, (p_hi[1] - p_lo[1]) / dt)
        dw = (radius_fn(t_hi) - radius_fn(t_lo)) / dt
        return max(-0.94, min(0.94, -dw / spd))

    la_head = 1 if end_c(0.0) >= 0.0 else 0
    la_tip = 0 if end_c(1.0) >= 0.0 else 1

    return (
        chain_to_cubic_svg(left_pts, move_first=True)
        + f"A{f(r1)} {f(r1)} 0 {la_tip} 0 {f(right_pts[-1][0])} {f(right_pts[-1][1])}"
        + chain_to_cubic_svg(list(reversed(right_pts)), move_first=False)
        + f"A{f(r0)} {f(r0)} 0 {la_head} 0 {f(left_pts[0][0])} {f(left_pts[0][1])}Z"
    )


def _make_raw_k3(extra_rot: float = 0.0):
    p = K3_PARAMS
    r_start = p["r_head"] + p["target_gap"] * 0.5
    r_edge_0 = r_start + p["r_head"]
    e1 = p["d1"]
    e2 = e1 + p["d2"] * (1.0 - e1)
    e3 = 0.98 + 0.02 * e2
    u2 = p["w_mid1"]
    u3 = p["w_mid2"] * u2

    def rad(t: float) -> float:
        uw = bernstein4(1.0, 1.0, u2, u3, 0.0, t)
        return p["r_tip"] + (p["r_head"] - p["r_tip"]) * uw

    def spine(t: float):
        u_edge = bernstein4(0.0, e1, e2, e3, 1.0, t)
        r_edge = r_edge_0 + (p["R_out"] - r_edge_0) * u_edge
        rho = r_edge - rad(t)
        u_ang = 2.0 * (1.0 - t) * t * p["am"] + t * t
        ang = math.radians(p["rot_deg"] + extra_rot + p["sweep_deg"] * u_ang)
        return (rho * math.cos(ang), rho * math.sin(ang))

    return spine, rad


def _compute_base_scale() -> float:
    sp0, rd0 = _make_raw_k3(0.0)
    l_pts, r_pts = sample_envelope(sp0, rd0, n_samples=44)
    all_env = l_pts + r_pts + [(-x, -y) for x, y in (l_pts + r_pts)]
    max_r = max(math.hypot(x, y) for x, y in all_env)
    return K3_PARAMS["target_rmax"] / max_r


BASE_SCALE = _compute_base_scale()


def k3_paths(scale: float = 1.0, cx: float = 512.0, cy: float = 512.0, n_samples: int = 44) -> tuple[str, str]:
    """Return (droplet_1_d, droplet_2_d) scaled around (cx, cy)."""
    total_scale = BASE_SCALE * scale

    def build_one(extra_rot: float) -> str:
        sp, rd = _make_raw_k3(extra_rot)
        return envelope_to_svg_path(
            lambda t: (sp(t)[0] * total_scale, sp(t)[1] * total_scale),
            lambda t: rd(t) * total_scale,
            n_samples=n_samples,
            cx=cx,
            cy=cy,
        )

    return build_one(0.0), build_one(180.0)


def k3_combined_path(scale: float = 1.0, cx: float = 512.0, cy: float = 512.0, n_samples: int = 44) -> str:
    """Return both K3 droplets combined into a single SVG path string."""
    d1, d2 = k3_paths(scale=scale, cx=cx, cy=cy, n_samples=n_samples)
    return f"{d1} {d2}"


def app_svg(bg: str = DARK, fg: str = WHITE) -> str:
    body = k3_combined_path(scale=1.0, cx=512.0, cy=512.0, n_samples=44)
    return (
        f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024" width="1024" height="1024" fill="none">\n'
        f'  <rect width="1024" height="1024" rx="232" fill="{bg}"/>\n'
        f'  <path d="{body}" fill="{fg}"/>\n'
        f'</svg>\n'
    )


def mark_svg(color: str = "currentColor", box: tuple[float, float] = (1024.0, 64.0), n_samples: int = 44, with_dims: bool = False) -> tuple[str, str]:
    """Mark without outer squircle plate. box=(size, padding) refits K3 into that square."""
    size, pad = box
    scale = (size - 2.0 * pad) / (2.0 * K3_PARAMS["target_rmax"])
    body = k3_combined_path(scale=scale, cx=size / 2.0, cy=size / 2.0, n_samples=n_samples)
    dims = f' width="{f(size)}" height="{f(size)}"' if with_dims else ""
    svg = (
        f'<svg xmlns="http://www.w3.org/2000/svg"{dims} viewBox="0 0 {f(size)} {f(size)}" fill="none">'
        f'<path d="{body}" fill="{color}"/></svg>'
    )
    return svg, body


def render(svgs_by_size: dict[int, str], work: Path) -> dict[int, bytes]:
    """Rasterize {size: svg} with headless Chrome; returns {size: PNG bytes}."""
    sizes = sorted(svgs_by_size)
    cells, x = [], 0
    for size in sizes:
        name = f"s{size}.svg"
        (work / name).write_text(svgs_by_size[size], encoding="utf8")
        cells.append(f'<img src="{name}" style="position:absolute;left:{x}px;top:0;width:{size}px;height:{size}px">')
        x += size + 8
    (work / "sheet.html").write_text("<body style='margin:0;background:transparent'>" + "".join(cells) + "</body>", encoding="utf8")
    shot = work / "sheet.png"
    profile_dir = work / "chrome-profile"
    profile_dir.mkdir(exist_ok=True)
    subprocess.run(
        [
            str(CHROME),
            "--headless=new",
            f"--user-data-dir={profile_dir}",
            "--no-first-run",
            "--no-default-browser-check",
            "--disable-gpu",
            "--hide-scrollbars",
            "--force-device-scale-factor=1",
            "--default-background-color=00000000",
            f"--window-size={x},{max(sizes)}",
            f"--screenshot={shot}",
            (work / "sheet.html").as_uri(),
        ],
        check=True,
        capture_output=True,
    )
    sheet, out, x = Image.open(shot).convert("RGBA"), {}, 0
    for size in sizes:
        tile = sheet.crop((x, 0, x + size, size))
        path = work / f"t{size}.png"
        tile.save(path)
        out[size] = path.read_bytes()
        x += size + 8
    return out


def ico(images: dict[int, bytes]) -> bytes:
    sizes = sorted(images)
    directory = bytearray(struct.pack("<3H", 0, 1, len(sizes)))
    offset = 6 + 16 * len(sizes)
    for size in sizes:
        directory += struct.pack("<4B2H2I", size % 256, size % 256, 0, 0, 1, 32, len(images[size]), offset)
        offset += len(images[size])
    return bytes(directory) + b"".join(images[s] for s in sizes)


APP_SIZES = (16, 20, 24, 30, 32, 36, 40, 44, 48, 60, 64, 72, 80, 96, 128, 256)
TRAY_SIZES = (16, 20, 24, 32, 40, 48, 64, 256)

HERO = 368          # native size of the home-page artwork (png still and mp4 loop)
HERO_MARK = 168     # mark height inside the artwork
HERO_FPS, HERO_SECONDS = 30, 3


def hero_art(mark_color: str, background: str, glow_color: str, work: Path):
    """Return (still, frames) for the home artwork in one theme."""
    svg, _ = mark_svg(mark_color, box=(512, 24), n_samples=44, with_dims=True)
    folder = work / f"mark-{mark_color.strip('#')}"
    folder.mkdir(exist_ok=True)
    mark = Image.open(io.BytesIO(render({512: svg}, folder)[512])).convert("RGBA")
    mark = mark.resize((HERO_MARK, HERO_MARK), Image.LANCZOS)

    glow = Image.radial_gradient("L").resize((HERO * 2, HERO * 2))
    glow = Image.eval(glow, lambda v: 255 - v).resize((HERO, HERO))

    def frame(intensity: float):
        image = Image.new("RGB", (HERO, HERO), background)
        tint = Image.new("RGB", (HERO, HERO), glow_color).convert("RGBA")
        tint.putalpha(glow.point(lambda v: int(v * intensity)))
        image = Image.alpha_composite(image.convert("RGBA"), tint)
        image.alpha_composite(mark, ((HERO - HERO_MARK) // 2, (HERO - HERO_MARK) // 2))
        return image.convert("RGB")

    frames = []
    for i in range(HERO_FPS * HERO_SECONDS):
        wave = 0.5 - 0.5 * math.cos(2 * math.pi * i / (HERO_FPS * HERO_SECONDS))
        frames.append(frame(0.045 + 0.04 * wave))
    return frame(0.065), frames


def write_hero(name: str, mark_color: str, background: str, glow_color: str, ffmpeg: Path, work: Path):
    still, frames = hero_art(mark_color, background, glow_color, work)
    still.save(ASSETS / "webview" / f"hero-{name}.png")
    folder = work / f"hero-{name}"
    folder.mkdir()
    for i, image in enumerate(frames):
        image.save(folder / f"f{i:03d}.png")
    subprocess.run(
        [
            str(ffmpeg),
            "-loglevel", "error",
            "-y",
            "-framerate", str(HERO_FPS),
            "-i", str(folder / "f%03d.png"),
            "-c:v", "libx264",
            "-pix_fmt", "yuv420p",
            "-crf", "20",
            "-movflags", "+faststart",
            str(ASSETS / "webview" / f"hero-{name}.mp4"),
        ],
        check=True,
    )


def main():
    ffmpeg = resolve_ffmpeg()
    ASSETS.mkdir(exist_ok=True)
    (ASSETS / "webview").mkdir(exist_ok=True)

    svg_app = app_svg(bg=DARK, fg=WHITE)
    (ASSETS / "codey.svg").write_text(svg_app, encoding="utf8")
    (ASSETS / "codey-small.svg").write_text(svg_app, encoding="utf8")
    (ASSETS / "codey-mark.svg").write_text(mark_svg("currentColor", box=(1024, 64), n_samples=44)[0], encoding="utf8")
    (ASSETS / "codey-mark-small.svg").write_text(mark_svg("currentColor", box=(24, 1.5), n_samples=28)[0], encoding="utf8")
    (ASSETS / "codey-glyph-21.svg").write_text(mark_svg("currentColor", box=(21, 1.25), n_samples=28, with_dims=True)[0], encoding="utf8")

    def tray_svg(color: str, size: int) -> str:
        samples = 28 if size <= 48 else 44
        return mark_svg(color, box=(size, max(0.75, size / 16.0)), n_samples=samples, with_dims=True)[0]

    def plain_svg(color: str, size: int) -> str:
        return mark_svg(color, box=(size, size / 16.0), n_samples=44, with_dims=True)[0]

    work = Path(tempfile.mkdtemp(prefix="codey-icons-"))
    try:
        def batch(name: str, svgs: dict[int, str]) -> dict[int, bytes]:
            folder = work / name
            folder.mkdir()
            return render(svgs, folder)

        app_imgs = batch("app", {s: svg_app for s in APP_SIZES + (104, 240, 1024)})
        (ASSETS / "codey.ico").write_bytes(ico({s: app_imgs[s] for s in APP_SIZES}))
        (ASSETS / "codey.png").write_bytes(app_imgs[256])
        for size in (104, 240, 1024):
            (ASSETS / "webview" / f"app-{size}.png").write_bytes(app_imgs[size])

        for theme, color in (("dark", WHITE), ("light", DARK)):
            tray_imgs = batch("tray-" + theme, {s: tray_svg(color, s) for s in TRAY_SIZES})
            (ASSETS / f"codey-tray-{theme}.ico").write_bytes(ico(tray_imgs))
            mark_imgs = batch("mark-" + theme, {224: plain_svg(color, 224), 256: plain_svg(color, 256)})
            slot_name = "white" if color == WHITE else "navy"
            (ASSETS / "webview" / f"mark-{slot_name}-224.png").write_bytes(mark_imgs[224])
            if color == WHITE:
                (ASSETS / "codey-login.png").write_bytes(mark_imgs[256])

        write_hero("light", DARK, WHITE, DARK, ffmpeg, work)
        write_hero("dark", WHITE, "#000000", WHITE, ffmpeg, work)
    finally:
        shutil.rmtree(work, ignore_errors=True)

    print("\n".join(sorted(str(p.relative_to(ASSETS)) for p in ASSETS.rglob("*") if p.is_file() and "bw-drafts" not in p.parts)))


if __name__ == "__main__":
    main()
