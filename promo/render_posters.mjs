// 御屏 · dsh-native-uia — 宣传图渲染器（无头 Edge + DevTools 协议，零第三方依赖；版本标识取自 promo/src）
//   node promo/render_posters.mjs            重新生成鲸鱼 SVG 与 Silk Drift 薄云素材，并渲染全部 5 张宣传图
//   node promo/render_posters.mjs 04-indicator 只重出指定的一张
import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { deflateSync } from 'node:zlib';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const ASSETS = path.join(HERE, 'assets');
const EDGE = process.env.EDGE_BIN || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const ALL = ['00-hero', '01-cover', '02-vision', '03-guard-memory', '04-indicator'];
const want = process.argv.slice(2).length ? process.argv.slice(2) : ALL;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

mkdirSync(ASSETS, { recursive: true });

// ---- Zero-dep PNG writer + 1:1 port of IndSmoke (worker/indicator-server.ps1) ----
const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n += 1) {
  let c = n;
  for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
  CRC_TABLE[n] = c >>> 0;
}
function crc32(buf) {
  let c = 0xFFFFFFFF;
  for (let i = 0; i < buf.length; i += 1) c = CRC_TABLE[(c ^ buf[i]) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}
function pngChunk(type, data) {
  const t = Buffer.from(type, 'ascii');
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([t, data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([len, body, crc]);
}
function encodeRgbaPng(w, h, rgba) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const raw = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 0; y < h; y += 1) {
    raw[y * (w * 4 + 1)] = 0;
    rgba.copy(raw, y * (w * 4 + 1) + 1, y * w * 4, (y + 1) * w * 4);
  }
  const idat = deflateSync(raw, { level: 9 });
  return Buffer.concat([sig, pngChunk('IHDR', ihdr), pngChunk('IDAT', idat), pngChunk('IEND', Buffer.alloc(0))]);
}

function nextRand(st) {
  st.v = (st.v + 0x6D2B79F5) >>> 0;
  let t = Math.imul(st.v ^ (st.v >>> 15), 1 | st.v) >>> 0;
  t = ((t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t) >>> 0;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}

function generateWhaleSvgs() {
  const d = readFileSync(path.join(ROOT, 'worker', 'assets', 'dsh-whale.path'), 'utf8').trim();
  // Same viewBox and gradient geometry as client/client.js WhaleMark (the tail-wag envelope and
  // the bbox top-left -> bottom-right silver ramp used by the live capsule).
  const buildSvg = (stops) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="144.6 9.6 25.4 20.6" width="254" height="206">
<defs>
<linearGradient id="g" x1="0%" y1="0%" x2="100%" y2="100%">
${stops.map(([o, c]) => `<stop offset="${o}" stop-color="${c}"/>`).join('\n')}
</linearGradient>
</defs>
<path d="${d}" fill="url(#g)"/>
</svg>\n`;

  writeFileSync(path.join(ASSETS, 'whale-silver.svg'), buildSvg([
    ['0.00', '#FCFDFF'],
    ['0.26', '#E2E8F0'],
    ['0.52', '#BEC9D6'],
    ['0.76', '#929EAD'],
    ['1.00', '#687482'],
  ]), 'utf8');
}

function bakeSilkMistPng(file, w, h, seed, cellsX, cellsY, octaves, warpX, warpY, shear, ridgeMix, ridgePow, cut, gamma, peak, densPow, bottomFloor, rgb) {
  const buildOcts = (sd, cx, cy, octs, gain) => {
    const arr = [];
    const st = { v: sd >>> 0 };
    let norm = 0;
    let amp = 1;
    for (let o = 0; o < octs; o += 1) {
      const f = Math.pow(2, o);
      const lw = Math.max(2, Math.round(cx * f));
      const lh = Math.max(6, Math.round(cy * f) + 6);
      const d = new Float32Array(lw * lh);
      for (let i = 0; i < d.length; i += 1) d[i] = nextRand(st);
      arr.push({ lw, lh, baseY: Math.max(1.5, cy * f), amp, d });
      norm += amp;
      amp *= gain;
    }
    return { arr, norm };
  };
  const sample = (oct, u, v) => {
    let sum = 0;
    const um = u - Math.floor(u);
    for (let o = 0; o < oct.arr.length; o += 1) {
      const oc = oct.arr[o];
      const ux = um * oc.lw;
      const vy = 2 + v * oc.baseY;
      const i0 = Math.floor(ux);
      const j0 = Math.floor(vy);
      const fx = ux - i0;
      const fy = vy - j0;
      const sx = fx * fx * fx * (fx * (fx * 6 - 15) + 10);
      const sy = fy * fy * fy * (fy * (fy * 6 - 15) + 10);
      let x0 = i0 % oc.lw;
      if (x0 < 0) x0 += oc.lw;
      const x1 = (x0 + 1) % oc.lw;
      const y0 = j0 < 0 ? 0 : (j0 >= oc.lh ? oc.lh - 1 : j0);
      const y1 = j0 + 1 < 0 ? 0 : (j0 + 1 >= oc.lh ? oc.lh - 1 : j0 + 1);
      const d = oc.d;
      const top = d[y0 * oc.lw + x0] + (d[y0 * oc.lw + x1] - d[y0 * oc.lw + x0]) * sx;
      const bot = d[y1 * oc.lw + x0] + (d[y1 * oc.lw + x1] - d[y1 * oc.lw + x0]) * sx;
      sum += oc.amp * (top + (bot - top) * sy);
    }
    return sum / oct.norm;
  };
  const baseO = buildOcts(seed, cellsX, cellsY, octaves, 0.52);
  const wxO = buildOcts(seed + 137, Math.max(2, cellsX * 0.65), Math.max(1.4, cellsY * 0.8), 2, 0.5);
  const wyO = buildOcts(seed + 293, Math.max(2, cellsX * 0.65), Math.max(1.4, cellsY * 0.8), 2, 0.5);
  const fld = new Float32Array(w * h);
  for (let y = 0; y < h; y += 1) {
    const ny = h > 1 ? y / (h - 1) : 1;
    for (let x = 0; x < w; x += 1) {
      const u0 = (x + 0.5) / w;
      const uS = u0 + shear * (1 - ny);
      const wx = (sample(wxO, uS, ny) - 0.5) * 2;
      const wy = (sample(wyO, uS + 0.37, ny) - 0.5) * 2;
      const raw = sample(baseO, uS + warpX * wx * 0.22, ny + warpY * wy * 0.32);
      let val = raw;
      if (ridgeMix > 0) {
        const r = Math.max(0, 1 - Math.abs(2 * raw - 1));
        val = raw * (1 - ridgeMix) + Math.pow(r, ridgePow) * ridgeMix;
      }
      fld[y * w + x] = val;
    }
  }
  const colMean = new Float32Array(w);
  const yEqStart = Math.floor(h / 4);
  const yEqCount = Math.max(1, h - yEqStart);
  let gMean = 0;
  for (let x = 0; x < w; x += 1) {
    let s = 0;
    for (let y = yEqStart; y < h; y += 1) s += fld[y * w + x];
    colMean[x] = s / yEqCount;
    gMean += colMean[x];
  }
  gMean /= w;
  const eqRad = Math.max(6, Math.floor(w / 14));
  const eqSpan = 2 * eqRad + 1;
  for (let x = 0; x < w; x += 1) {
    let s = 0;
    for (let k = -eqRad; k <= eqRad; k += 1) s += colMean[(x + k + w) % w];
    const dev = (s / eqSpan) - gMean;
    for (let y = 0; y < h; y += 1) fld[y * w + x] -= 0.82 * dev;
  }
  const sorted = Float32Array.from(fld).sort();
  const lo = sorted[Math.min(sorted.length - 1, Math.max(0, Math.floor(sorted.length * cut)))];
  const hi = sorted[Math.min(sorted.length - 1, Math.max(0, Math.floor(sorted.length * 0.992)))];
  const span = Math.max(0.0001, hi - lo);
  const af = new Float32Array(w * h);
  for (let y = 0; y < h; y += 1) {
    const ny = h > 1 ? y / (h - 1) : 1;
    const tf = Math.min(1, ny / 0.28);
    const topSmooth = tf * tf * (3 - 2 * tf);
    const dens = topSmooth * Math.pow(ny, densPow);
    const floorLift = bottomFloor * Math.pow(ny, densPow + 1.1);
    for (let x = 0; x < w; x += 1) {
      let t = (fld[y * w + x] - lo) / span;
      if (t < 0) t = 0; else if (t > 1) t = 1;
      t = t * t * (3 - 2 * t);
      t = Math.pow(t, gamma);
      af[y * w + x] = Math.min(1, Math.max(0, peak * (dens * t + floorLift)));
    }
  }
  const tmp = new Float32Array(w * h);
  // IndSmoke.Pixels current bake-time separable soften: wrapping X (±3, 7 taps), clamped Y (±2, 5 taps).
  for (let pass = 0; pass < 2; pass += 1) {
    for (let y = 0; y < h; y += 1) {
      const row = y * w;
      for (let x = 0; x < w; x += 1) {
        let s = 0;
        for (let k = -3; k <= 3; k += 1) s += af[row + ((x + k + w) % w)];
        tmp[row + x] = s / 7;
      }
    }
    for (let x = 0; x < w; x += 1) {
      for (let y = 0; y < h; y += 1) {
        let s = 0;
        for (let k = -2; k <= 2; k += 1) {
          const yy = y + k < 0 ? 0 : (y + k >= h ? h - 1 : y + k);
          s += tmp[yy * w + x];
        }
        af[y * w + x] = s / 5;
      }
    }
  }
  const rgba = Buffer.alloc(w * h * 4);
  for (let y = 0; y < h; y += 1) {
    // Top edge clearance (ny < 0.12) as in IndSmoke.Pixels; drop sub-1/255 noise to transparent.
    const ny = h > 1 ? y / (h - 1) : 1;
    const edgeClear = ny < 0.12 ? ny / 0.12 : 1;
    for (let x = 0; x < w; x += 1) {
      const i = y * w + x;
      const a = af[i] * edgeClear;
      if (a <= 0.0005) continue;
      rgba[i * 4] = rgb[0];
      rgba[i * 4 + 1] = rgb[1];
      rgba[i * 4 + 2] = rgb[2];
      rgba[i * 4 + 3] = Math.min(255, Math.max(0, Math.round(Math.min(1, a) * 255)));
    }
  }
  writeFileSync(path.join(ASSETS, file), encodeRgbaPng(w, h, rgba));
}

generateWhaleSvgs();
// Parameters mirror Get-MistTextures in worker/indicator-server.ps1 (acting phase, dark shell):
// far bed 384x64, plus the two counter-phased near silk veils (near and nearB).
bakeSilkMistPng('mist-far.png', 384, 64, 7309, 4.0, 2.0, 4, 0.26, 0.30, 0.20, 0.12, 1.9, 0.14, 1.15, 1.00, 1.80, 0.16, [216, 230, 248]);
bakeSilkMistPng('mist-near.png', 384, 64, 4421, 6.0, 2.6, 4, 0.34, 0.38, 0.30, 0.32, 1.7, 0.22, 1.22, 1.00, 1.90, 0.06, [242, 248, 255]);
bakeSilkMistPng('mist-nearb.png', 384, 64, 9157, 5.0, 2.4, 4, 0.32, 0.36, 0.26, 0.28, 1.7, 0.20, 1.20, 1.00, 1.88, 0.06, [242, 248, 255]);
// Stopped phase (dark shell): the same three fields with the ember-rose palette from Get-MistPalette.
bakeSilkMistPng('mist-far-stopped.png', 384, 64, 7309, 4.0, 2.0, 4, 0.26, 0.30, 0.20, 0.12, 1.9, 0.14, 1.15, 1.00, 1.80, 0.16, [255, 116, 120]);
bakeSilkMistPng('mist-near-stopped.png', 384, 64, 4421, 6.0, 2.6, 4, 0.34, 0.38, 0.30, 0.32, 1.7, 0.22, 1.22, 1.00, 1.90, 0.06, [255, 196, 198]);
bakeSilkMistPng('mist-nearb-stopped.png', 384, 64, 9157, 5.0, 2.4, 4, 0.32, 0.36, 0.26, 0.28, 1.7, 0.20, 1.20, 1.00, 1.88, 0.06, [255, 196, 198]);
console.log('generated whale SVG & IndSmoke mist assets (far/near/nearB for acting + stopped)');

function sizeOf(html) {
  const m = html.match(/class="poster([^"]*)"/);
  const cls = m ? m[1] : '';
  if (cls.includes('wide')) return [1600, 900];
  if (cls.includes('square')) return [1600, 1600];
  return [1600, 2000];
}

// Node-spawned browsers can be blocked by a constrained host sandbox. Set
// PROMO_CDP_PORT to reuse a headless Edge launched separately (same CDP contract).
const externalPort = Number(process.env.PROMO_CDP_PORT || 0);
const port = externalPort > 0 ? externalPort : 9300 + Math.floor(Math.random() * 600);
const userDir = externalPort > 0 ? null : path.join(tmpdir(), 'dsh-promo-edge-' + Date.now());
const proc = externalPort > 0 ? null : spawn(EDGE, [
  '--headless=new',
  `--remote-debugging-port=${port}`,
  `--user-data-dir=${userDir}`,
  '--hide-scrollbars',
  '--mute-audio',
  '--no-first-run',
  '--disable-extensions',
  '--force-device-scale-factor=1',
  '--window-size=1600,1600',
  'about:blank',
], { stdio: 'ignore' });

let target = null;
for (let i = 0; i < 30 && !target; i++) {
  await sleep(250);
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(2000) });
    const list = await res.json();
    target = list.find((t) => t.type === 'page');
  } catch { /* wait for browser */ }
}
if (!target) {
  proc?.kill();
  throw new Error('headless Edge did not start');
}

const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((res, rej) => { ws.addEventListener('open', res); ws.addEventListener('error', rej); });
let id = 0;
const pending = new Map();
ws.addEventListener('message', (e) => {
  const m = JSON.parse(e.data);
  if (m.id && pending.has(m.id)) {
    const { res, rej } = pending.get(m.id);
    pending.delete(m.id);
    m.error ? rej(new Error(m.error.message)) : res(m.result);
  }
});
const send = (method, params = {}) => new Promise((res, rej) => {
  const n = ++id;
  pending.set(n, { res, rej });
  ws.send(JSON.stringify({ id: n, method, params }));
});

try {
  await send('Page.enable');
  await send('Runtime.enable');
  for (const name of want) {
    const src = path.join(HERE, 'src', name + '.html');
    const [w, h] = sizeOf(readFileSync(src, 'utf8'));
    await send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: false });
    await send('Page.navigate', { url: pathToFileURL(src).href });
    for (let i = 0; i < 120; i++) {
      const r = await send('Runtime.evaluate', {
        expression: 'document.readyState === "complete" && document.fonts.status === "loaded" && Array.from(document.images).every(i => i.complete)',
        returnByValue: true,
      });
      if (r.result && r.result.value === true) break;
      await sleep(200);
    }
    await sleep(350);
    const shot = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
    const out = path.join(HERE, name + '.png');
    writeFileSync(out, Buffer.from(shot.data, 'base64'));
    console.log('rendered', out, `${w}x${h}`);
  }
} finally {
  try { ws.close(); } catch { /* ignore */ }
  proc?.kill();
  await sleep(300);
  if (userDir) try { rmSync(userDir, { recursive: true, force: true }); } catch { /* ignore */ }
}
