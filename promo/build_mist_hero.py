from pathlib import Path
import numpy as np
from PIL import Image

ASSETS = Path(__file__).resolve().parent / "assets"


def value_noise(w, h, cells_x, cells_y, octaves, seed):
    rng = np.random.default_rng(seed)
    total = np.zeros((h, w), dtype=np.float32)
    norm = 0.0
    amp = 1.0
    for o in range(octaves):
        f = 2 ** o
        lw = max(2, int(round(cells_x * f)))
        lh = max(2, int(round(cells_y * f)))
        lattice = rng.random((lh, lw)).astype(np.float32)
        xs = (np.arange(w) + 0.5) / w * lw
        ys = (np.arange(h) + 0.5) / h * lh
        x0 = np.floor(xs).astype(int)
        y0 = np.floor(ys).astype(int)
        fx = xs - x0
        fy = ys - y0
        sx = fx * fx * (3 - 2 * fx)
        sy = fy * fy * (3 - 2 * fy)
        x0m = x0 % lw
        x1m = (x0 + 1) % lw
        y0m = y0 % lh
        y1m = (y0 + 1) % lh
        v00 = lattice[y0m[:, None], x0m[None, :]]
        v10 = lattice[y0m[:, None], x1m[None, :]]
        v01 = lattice[y1m[:, None], x0m[None, :]]
        v11 = lattice[y1m[:, None], x1m[None, :]]
        top = v00 + (v10 - v00) * sx[None, :]
        bot = v01 + (v11 - v01) * sx[None, :]
        total += amp * (top + (bot - top) * sy[:, None])
        norm += amp
        amp *= 0.5
    return total / norm


def smoke(w, h, cells_x, cells_y, seed, peak, cut, gamma, color):
    field = value_noise(w, h, cells_x, cells_y, 3, seed)
    lo, hi = np.percentile(field, [cut * 100, 99.5])
    t = np.clip((field - lo) / max(hi - lo, 1e-6), 0, 1)
    t = t * t * (3 - 2 * t)
    t = t ** gamma
    yy = np.linspace(0, 1, h, dtype=np.float32)[:, None]
    envelope = 0.12 + 0.88 * yy ** 1.6
    xx = np.linspace(0, 1, w, dtype=np.float32)[None, :]
    ends = np.clip(np.minimum(xx / 0.14, (1 - xx) / 0.14), 0, 1)
    ends = ends * ends * (3 - 2 * ends)
    alpha = np.clip(peak * envelope * ends * t, 0, 1)
    rgba = np.zeros((h, w, 4), dtype=np.uint8)
    rgba[..., 0] = color[0]
    rgba[..., 1] = color[1]
    rgba[..., 2] = color[2]
    rgba[..., 3] = (alpha * 255).astype(np.uint8)
    return Image.fromarray(rgba, "RGBA")


far = smoke(1400, 260, 3.8, 1.0, 9137, 0.92, 0.40, 1.7, (236, 244, 254))
near = smoke(1000, 180, 6.4, 1.2, 2273, 0.52, 0.45, 1.5, (236, 244, 254))
far.save(ASSETS / "mist-hero-far.png")
near.save(ASSETS / "mist-hero-near.png")

for name, im in [("far", far), ("near", near)]:
    a = np.array(im)[..., 3]
    print(name, im.size, int(a.min()), int(a.max()), round(float(a.mean()), 2))
