#!/usr/bin/env python3
"""Render the 0.10.9 -> 0.10.10 comparison poster with local Edge/Chrome."""

from __future__ import annotations

import argparse
import html
import re
import subprocess
import tempfile
from pathlib import Path

from PIL import Image


ROOT = Path(__file__).resolve().parents[3]
HTML = Path(__file__).with_name("poster.html")
DEFAULT_OUT = ROOT / "assets" / "v0.10.10-progress.png"
WIDTH, HEIGHT = 1600, 3120
EDGE_CANDIDATES = (
    Path(r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe"),
    Path(r"C:\Program Files\Microsoft\Edge\Application\msedge.exe"),
    Path(r"C:\Program Files\Google\Chrome\Application\chrome.exe"),
    Path(r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe"),
)


def find_browser() -> Path:
    for candidate in EDGE_CANDIDATES:
        if candidate.is_file():
            return candidate
    raise SystemExit("未找到 Edge / Chrome；可设置 CHROMIUM_BIN 指向浏览器可执行文件")


def browser_args(browser: Path, profile: str) -> list[str]:
    return [
        str(browser),
        "--headless=new",
        "--disable-gpu",
        "--hide-scrollbars",
        "--force-device-scale-factor=1",
        "--no-first-run",
        "--no-default-browser-check",
        f"--user-data-dir={profile}",
        f"--window-size={WIDTH},{HEIGHT}",
        "--virtual-time-budget=2000",
    ]


def read_metrics(browser: Path, profile: str) -> dict:
    result = subprocess.run(
        browser_args(browser, profile) + ["--dump-dom", HTML.as_uri()],
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=90,
    )
    match = re.search(r'<pre id="metrics">(.*?)</pre>', result.stdout, re.S)
    if not match:
        raise SystemExit("无法读取 poster.html 的布局度量")
    import json

    return json.loads(html.unescape(match.group(1)))


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--out", type=Path, default=DEFAULT_OUT)
    args = parser.parse_args()
    args.out.parent.mkdir(parents=True, exist_ok=True)

    browser = find_browser()
    with tempfile.TemporaryDirectory(prefix="dsh-poster-render-") as temp:
        profile = str(Path(temp) / "profile")
        metrics = read_metrics(browser, profile)
        if metrics.get("tinyCount"):
            raise SystemExit(f"存在小于 18px 的文字：{metrics['tinyText']}")
        result = subprocess.run(
            browser_args(browser, profile) + [f"--screenshot={args.out}", HTML.as_uri()],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=90,
        )
        if result.returncode != 0 or not args.out.is_file():
            raise SystemExit(f"渲染失败：{result.stderr[-1000:]}")
        with Image.open(args.out) as image:
            if image.size != (WIDTH, HEIGHT):
                raise SystemExit(f"尺寸不符：{image.size}")
            print(f"{args.out}  {image.width}×{image.height}  {args.out.stat().st_size} bytes")
            print(f"tinyText={metrics.get('tinyCount')} footerTop={metrics.get('footerTop')} boundaryBottom={metrics.get('boxes', {}).get('.boundary', [0, 0])[1]}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
