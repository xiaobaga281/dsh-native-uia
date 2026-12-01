from pathlib import Path
import random
from PIL import Image

ROOT = Path(__file__).resolve().parent
PLUGIN = ROOT.parent
ASSETS = ROOT / "assets"
ASSETS.mkdir(exist_ok=True)

path = (PLUGIN / "worker" / "assets" / "dsh-whale.path").read_text(encoding="utf-8").strip()

def svg(stops, name):
    stops_xml = "\n".join(
        f'<stop offset="{o}" stop-color="{c}"/>' for o, c in stops
    )
    doc = f'''<svg xmlns="http://www.w3.org/2000/svg" viewBox="144.4 10.6 25.2 19.2" width="252" height="192">
<defs>
<linearGradient id="g" x1="0" y1="0" x2="0.92" y2="1">
{stops_xml}
</linearGradient>
</defs>
<path d="{path}" fill="url(#g)"/>
</svg>
'''
    (ASSETS / name).write_text(doc, encoding="utf-8")

svg([
    ("0.00", "#FCFDFF"),
    ("0.26", "#E2E8F0"),
    ("0.52", "#BEC9D6"),
    ("0.76", "#929EAD"),
    ("1.00", "#687482"),
], "whale-silver.svg")

svg([
    ("0.00", "#1E2126"),
    ("0.26", "#2C3139"),
    ("0.52", "#4A525D"),
    ("0.76", "#747D89"),
    ("1.00", "#9EA6B0"),
], "whale-ink.svg")

# A transparent grain tile: color-neutral, alpha-only noise.
random.seed(20261201)
size = 512
img = Image.new("RGBA", (size, size))
px = img.load()
for y in range(size):
    for x in range(size):
        v = random.randint(0, 255)
        a = random.randint(0, 22)
        px[x, y] = (v, v, v, a)
img.save(ASSETS / "grain.png")

print("assets:", sorted(p.name for p in ASSETS.iterdir()))
