window.__ModuleLoader__.load({
  id: 'dsh-native-uia',
  factory: (require) => {
    const module = { exports: {} };
    const exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' });
    /* Only platform seed words may be required here. `require("zod")` is present in
       generated host artifacts but NOT in the plugin client module table, and a
       missing module at import time aborts the whole web boot. */
    const react = require('react');

    const PKG = 'dsh-native-uia';
    const ROW_KEY = 'dsh-native-uia#native-uia';
    /** The page header carries this title; the settings region names itself from the same word. */
    const PANEL_TITLE = '御屏';
    const POLL_MS = 1500;
    // A summary RPC that never settles must not stop the panel forever. This is deliberately
    // longer than the poll interval so a slow but healthy recipes payload can still finish.
    const SUMMARY_TIMEOUT_MS = 8000;

    // Exact DSH whale vector path from worker/assets/dsh-whale.path (zero approximation).
    const WHALE_RAW = 'M168.384 12.9517C168.138 12.8317 168.033 13.0607 167.889 13.1767C167.84 13.2142 167.799 13.2632 167.757 13.3082C167.399 13.6912 166.98 13.9427 166.433 13.9127C165.632 13.8677 164.949 14.1192 164.345 14.7312C164.217 13.9767 163.79 13.5262 163.141 13.2372C162.802 13.0872 162.458 12.9367 162.22 12.6102C162.054 12.3776 162.009 12.1186 161.926 11.8631C161.873 11.7091 161.82 11.5516 161.643 11.5251C161.45 11.4951 161.375 11.6566 161.299 11.7916C160.997 12.3436 160.88 12.9517 160.892 13.5677C160.918 14.9532 161.503 16.0568 162.666 16.8418C162.798 16.9318 162.832 17.0218 162.79 17.1533C162.711 17.4238 162.617 17.6863 162.534 17.9568C162.481 18.1293 162.402 18.1673 162.217 18.0918C161.579 17.8253 161.028 17.4308 160.541 16.9543C159.714 16.1548 158.967 15.2722 158.035 14.5812C157.816 14.4197 157.597 14.2697 157.37 14.1267C156.419 13.2032 157.495 12.4446 157.744 12.3546C158.004 12.2606 157.834 11.9376 156.993 11.9416C156.151 11.9451 155.381 12.2271 154.4 12.6027C154.256 12.6592 154.105 12.7002 153.951 12.7342C153.06 12.5652 152.135 12.5277 151.169 12.6367C149.35 12.8392 147.897 13.6992 146.829 15.1672C145.546 16.9318 145.244 18.9368 145.613 21.0279C146.002 23.232 147.127 25.0565 148.855 26.4831C150.648 27.9621 152.713 28.6871 155.068 28.5481C156.499 28.4656 158.091 28.2741 159.888 26.7536C160.341 26.9791 160.816 27.0691 161.605 27.1366C162.212 27.1931 162.797 27.1066 163.25 27.0126C163.96 26.8626 163.911 26.2056 163.654 26.0851C161.575 25.1165 162.031 25.5105 161.616 25.1915C162.673 23.9415 164.287 21.7194 164.785 18.6938C164.834 18.3598 164.896 17.8893 164.889 17.6188C164.885 17.4538 164.923 17.3898 165.111 17.3708C165.632 17.3108 166.138 17.1683 166.603 16.9128C167.95 16.1768 168.494 14.9677 168.622 13.5187C168.641 13.2972 168.618 13.0682 168.384 12.9517ZM156.642 25.9951C154.626 24.4105 153.649 23.889 153.245 23.9115C152.868 23.934 152.936 24.366 153.019 24.6475C153.106 24.9255 153.219 25.117 153.377 25.361C153.487 25.5225 153.562 25.7625 153.268 25.9431C152.619 26.3446 151.49 25.808 151.437 25.7815C150.124 25.008 149.025 23.987 148.251 22.5905C147.504 21.2464 147.07 19.8044 146.998 18.2653C146.979 17.8938 147.089 17.7623 147.459 17.6948C147.946 17.6048 148.448 17.5858 148.934 17.6573C150.992 17.9578 152.743 18.8773 154.211 20.3344C155.049 21.1639 155.683 22.1554 156.336 23.124C157.03 24.1525 157.777 25.1325 158.729 25.9361C159.065 26.2176 159.333 26.4316 159.589 26.5896C158.816 26.6761 157.525 26.6946 156.642 25.9961V25.9951ZM157.608 19.7814C157.608 19.6164 157.74 19.4849 157.906 19.4849C157.943 19.4849 157.977 19.4924 158.008 19.5034C158.049 19.5184 158.087 19.5409 158.117 19.5749C158.17 19.6274 158.2 19.7024 158.2 19.7814C158.2 19.9464 158.068 20.0779 157.902 20.0779C157.736 20.0779 157.608 19.9464 157.608 19.7814ZM160.608 21.3204C160.416 21.3994 160.223 21.4669 160.038 21.4744C159.751 21.4894 159.438 21.3729 159.268 21.2304C159.004 21.0089 158.815 20.8849 158.736 20.4984C158.702 20.3334 158.721 20.0779 158.751 19.9314C158.819 19.6159 158.744 19.4134 158.521 19.2294C158.34 19.0793 158.11 19.0378 157.857 19.0378C157.762 19.0378 157.676 18.9963 157.611 18.9628C157.506 18.9103 157.419 18.7788 157.502 18.6173C157.528 18.5648 157.657 18.4373 157.687 18.4148C158.03 18.2193 158.426 18.2833 158.793 18.4298C159.132 18.5688 159.389 18.8238 159.759 19.1844C160.136 19.6199 160.204 19.7399 160.419 20.0669C160.589 20.3224 160.744 20.5849 160.85 20.8854C160.914 21.0729 160.831 21.2264 160.608 21.3204Z';

    // Parse WHALE_RAW once into command records so we can deform ONLY the upper-right tail fluke
    // using the exact same Get-WhaleWagPoint math as indicator-server.ps1 (zero body stretch).
    function parseWhaleCmds(d) {
      const cmds = [];
      const re = /([MCVZ])([^MCVZ]*)/g;
      let m;
      while ((m = re.exec(d)) !== null) {
        const nums = m[2].trim() === '' ? [] : m[2].trim().split(/[\s,]+/).map(Number);
        cmds.push({ op: m[1], nums });
      }
      return cmds;
    }
    const WHALE_CMDS = parseWhaleCmds(WHALE_RAW);

    function wagPt(x, y, angleDeg) {
      let tx = (x - 161.0) / 4.0;
      if (tx <= 0) return [x, y];
      if (tx > 1) tx = 1;
      const wx = tx * tx * (3 - 2 * tx);
      let ty = (23.8 - y) / 3.6;
      if (ty <= 0) return [x, y];
      if (ty > 1) ty = 1;
      const wy = ty * ty * (3 - 2 * ty);
      const w = wx * wy;
      if (w <= 0.0001) return [x, y];
      const rad = (angleDeg * w) * Math.PI / 180;
      const c = Math.cos(rad);
      const s = Math.sin(rad);
      const dx = x - 163.8;
      const dy = y - 20.6;
      return [163.8 + dx * c - dy * s, 20.6 + dx * s + dy * c];
    }

    function buildWhalePath(angleDeg) {
      if (Math.abs(angleDeg) < 0.001) return WHALE_RAW;
      let out = '';
      let lastX = 0;
      for (let i = 0; i < WHALE_CMDS.length; i += 1) {
        const c = WHALE_CMDS[i];
        if (c.op === 'Z') { out += 'Z'; continue; }
        if (c.op === 'M') {
          const p = wagPt(c.nums[0], c.nums[1], angleDeg);
          lastX = c.nums[0];
          out += `M${p[0].toFixed(3)} ${p[1].toFixed(3)}`;
        } else if (c.op === 'V') {
          const p = wagPt(lastX, c.nums[0], angleDeg);
          out += `L${p[0].toFixed(3)} ${p[1].toFixed(3)}`;
        } else if (c.op === 'C') {
          out += 'C';
          for (let j = 0; j + 5 < c.nums.length; j += 6) {
            const p1 = wagPt(c.nums[j], c.nums[j + 1], angleDeg);
            const p2 = wagPt(c.nums[j + 2], c.nums[j + 3], angleDeg);
            const p3 = wagPt(c.nums[j + 4], c.nums[j + 5], angleDeg);
            lastX = c.nums[j + 4];
            if (j > 0) out += ' ';
            out += `${p1[0].toFixed(3)} ${p1[1].toFixed(3)} ${p2[0].toFixed(3)} ${p2[1].toFixed(3)} ${p3[0].toFixed(3)} ${p3[1].toFixed(3)}`;
          }
        }
      }
      return out;
    }

    // Lazily precompute 72 tail-wag frames covering the full 2.4s cycle (~33.3ms/step, 1.74 deg
    // first step) so WhaleMark avoids per-frame trig and ~1.5KB SVG path string concatenation.
    const WHALE_WAG_LUT_STEPS = 72;
    let WHALE_WAG_LUT = null;
    function getWhaleWagLutPath(phase) {
      if (!WHALE_WAG_LUT) {
        WHALE_WAG_LUT = Array.from({ length: WHALE_WAG_LUT_STEPS }, (_, i) => {
          if (i === 0) return WHALE_RAW;
          const ang = Math.sin((i / WHALE_WAG_LUT_STEPS) * Math.PI * 2) * 20;
          return buildWhalePath(ang);
        });
      }
      const norm = ((phase % 1) + 1) % 1;
      const idx = Math.floor(norm * WHALE_WAG_LUT_STEPS) % WHALE_WAG_LUT_STEPS;
      return { idx, d: WHALE_WAG_LUT[idx] };
    }

    // Direct 1:1 port of IndSmoke.Pixels from worker/indicator-server.ps1 so the preview capsule's
    // bottom mist has the exact same 4-octave domain-warped anisotropic fBm + soft-ridged silk
    // filaments as the live desktop WPF capsule (baked once per tone in ~2 ms, cached as data URL).
    const smokeUrlCache = {}, smokePixelCache = {};
    function bakeSilkMist(w, h, seed, cellsX, cellsY, octaves, warpX, warpY, shear, ridgeMix, ridgePow, cut, gamma, peak, densPow, bottomFloor, rgb, wantPixels = false) {
      if (typeof document === 'undefined') return '';
      const key = `${w}x${h}|${seed}|${rgb.join(',')}`;
      const cache=wantPixels?smokePixelCache:smokeUrlCache;
      if(cache[key])return cache[key];
      const nextRand = (st) => {
        st.v = (st.v + 0x6D2B79F5) >>> 0;
        let t = Math.imul(st.v ^ (st.v >>> 15), 1 | st.v) >>> 0;
        t = ((t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t) >>> 0;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
      };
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
          const v00 = d[y0 * oc.lw + x0];
          const v10 = d[y0 * oc.lw + x1];
          const v01 = d[y1 * oc.lw + x0];
          const v11 = d[y1 * oc.lw + x1];
          const top = v00 + (v10 - v00) * sx;
          const bot = v01 + (v11 - v01) * sx;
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
      // Circular horizontal column-mean equalization: eliminates giant low-frequency dark voids
      // while preserving 2D swirling silk filaments, so mist flows continuously with zero gaps.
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
      const cv = document.createElement('canvas');
      cv.width = w;
      cv.height = h;
      const ctx = cv.getContext('2d');
      if (!ctx) return '';
      const img = ctx.createImageData(w, h);
      const data = img.data;
      const [cr, cg, cb] = rgb;
      for (let y = 0; y < h; y += 1) {
        // Top edge clearance (ny < 0.12) as in IndSmoke.Pixels; sub-1/255 noise becomes transparent.
        const ny = h > 1 ? y / (h - 1) : 1;
        const edgeClear = ny < 0.12 ? ny / 0.12 : 1;
        for (let x = 0; x < w; x += 1) {
          const i = y * w + x;
          const a = Math.min(1, af[i] * edgeClear);
          if (a <= 0.0005) continue;
          data[i * 4] = cr;
          data[i * 4 + 1] = cg;
          data[i * 4 + 2] = cb;
          data[i * 4 + 3] = Math.min(255, Math.max(0, Math.round(a * 255)));
        }
      }
      if(wantPixels){cache[key]=img.data;return cache[key];}
      ctx.putImageData(img, 0, 0);
      const url = cv.toDataURL('image/png');
      cache[key] = url;
      return url;
    }

    function mistToneOf(inverse, ended) {
      if (ended) {
        return inverse
          ? { far: [112, 98, 105], near: [59, 50, 56], rim: [179, 102, 110], farOp: 0.22, nearOp: 0.30, nearBOp: 0.24, rimOp: 0.18 }
          : { far: [255, 116, 120], near: [255, 196, 198], rim: [255, 98, 102], farOp: 0.32, nearOp: 0.22, nearBOp: 0.18, rimOp: 0.30 };
      }
      return inverse
        ? { far: [104, 111, 123], near: [52, 58, 68], rim: [135, 143, 155], farOp: 0.22, nearOp: 0.32, nearBOp: 0.26, rimOp: 0.18 }
        : { far: [216, 230, 248], near: [242, 248, 255], rim: [226, 238, 252], farOp: 0.34, nearOp: 0.24, nearBOp: 0.20, rimOp: 0.30 };
    }

    const css = '@keyframes dsh-uia-mist-far{0%{transform:translate3d(0,0,0)}100%{transform:translate3d(-224px,0,0)}}'
      + '@keyframes dsh-uia-mist-near{0%{transform:translate3d(0,0,0)}100%{transform:translate3d(-154px,0,0)}}'
      + '@keyframes dsh-uia-mist-nearb{0%{transform:translate3d(0,0,0)}100%{transform:translate3d(-188px,0,0)}}'
      + '@keyframes dsh-uia-mist-buoy{0%,100%{transform:translateY(.55px)}50%{transform:translateY(-.55px)}}'
      + '@keyframes dsh-uia-mist-buoyb{0%,100%{transform:translateY(-.45px)}50%{transform:translateY(.45px)}}'
      + '@keyframes dsh-uia-veil-breath{0%,100%{opacity:.46}50%{opacity:1}}'
      + '@keyframes dsh-uia-rim-breath{0%,100%{opacity:.85}50%{opacity:1}}'
      + '@keyframes dsh-uia-tk-ptr{0%,100%{opacity:.78}50%{opacity:1}}'
      + '.dsh-uia-cfg{display:flex;flex-direction:column;gap:14px;font-size:13px;line-height:20px;color:var(--dsw-alias-label-primary)}'
      + '.dsh-uia-group{display:flex;flex-direction:column;gap:8px}'
      + '.dsh-uia-head{display:flex;align-items:center;justify-content:space-between;gap:8px}'
      + '.dsh-uia-section{display:flex;align-items:center;gap:8px;flex:1;color:var(--dsw-alias-label-tertiary);font-size:11px;font-weight:600;letter-spacing:.06em;line-height:16px}'
      + '.dsh-uia-section::after{content:"";flex:1;height:1px;background:var(--dsw-alias-border-l2);opacity:.55}'
      + '.dsh-uia-meta{color:var(--dsw-alias-label-tertiary);font-size:11px;line-height:16px;white-space:nowrap}'
      // Grouped surface card
      + '.dsh-uia-card{display:flex;flex-direction:column;border-radius:10px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1);overflow:hidden}'
      + '.dsh-uia-item{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:11px 14px;flex-wrap:wrap}'
      + '.dsh-uia-item+.dsh-uia-item{border-top:1px solid color-mix(in srgb,var(--dsw-alias-border-l2) 65%,transparent)}'
      + '.dsh-uia-item-col{flex-direction:column;align-items:stretch;gap:8px}'
      + '.dsh-uia-item-top{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap}'
      + '.dsh-uia-copy{display:flex;flex-direction:column;gap:2px;min-width:140px;flex:1}'
      + '.dsh-uia-title-row{display:flex;align-items:center;gap:6px;flex-wrap:wrap}'
      + '.dsh-uia-label{color:var(--dsw-alias-label-primary);font-size:13px;font-weight:500;line-height:18px}'
      + '.dsh-uia-tag{display:inline-flex;align-items:center;padding:1px 6px;border-radius:4px;font-size:10px;line-height:14px;color:var(--dsw-alias-label-tertiary);background:var(--dsw-alias-interactive-bg-hover);border:1px solid color-mix(in srgb,var(--dsw-alias-border-l2) 70%,transparent)}'
      + '.dsh-uia-note{color:var(--dsw-alias-label-tertiary);font-size:11px;line-height:16px}'
      // Mini desktop-top preview stage showing the real 172x36 capsule + 4-edge ambient glow
      + '.dsh-uia-stage{position:relative;display:flex;flex-direction:column;align-items:center;justify-content:flex-start;height:106px;padding-top:24px;border-radius:11px;border:1px solid var(--dsw-alias-border-l2);overflow:hidden;transition:background 220ms ease,height 260ms cubic-bezier(.22,1,.36,1),padding-top 260ms cubic-bezier(.22,1,.36,1)}'
      + '.dsh-uia-stage[data-takeover=true]{height:216px;padding-top:14px}'
      + '.dsh-uia-stage[data-surface=dark]{background:radial-gradient(90% 130% at 50% 0%,rgba(28,36,50,.72),rgba(11,13,18,.96) 72%)}'
      + '.dsh-uia-stage[data-surface=paper]{background:radial-gradient(90% 130% at 50% 0%,rgba(246,248,252,.98),rgba(229,235,244,.96) 74%)}'
      + '.dsh-uia-stage-ring{position:absolute;inset:0;width:100%;height:100%;pointer-events:none}'
      + '.dsh-uia-stage-bar{position:absolute;left:10px;right:10px;bottom:7px;display:flex;align-items:center;justify-content:space-between;gap:8px;z-index:2}'
      + '.dsh-uia-stage-left{display:flex;align-items:center;gap:6px;min-width:0}'
      + '.dsh-uia-stage-hint{font-size:10px;line-height:14px;opacity:.62;user-select:none;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}'
      + '.dsh-uia-stage[data-surface=dark] .dsh-uia-stage-hint{color:rgb(214,221,230)}'
      + '.dsh-uia-stage[data-surface=paper] .dsh-uia-stage-hint{color:rgb(56,64,76)}'
      + '.dsh-uia-phase-sw{display:inline-flex;align-items:center;gap:2px;padding:2px;border-radius:999px;corner-shape:round !important;backdrop-filter:blur(6px)}'
      + '.dsh-uia-stage[data-surface=dark] .dsh-uia-phase-sw{background:rgba(255,255,255,.07);border:1px solid rgba(255,255,255,.10)}'
      + '.dsh-uia-stage[data-surface=paper] .dsh-uia-phase-sw{background:rgba(15,23,36,.06);border:1px solid rgba(15,23,36,.10)}'
      + '.dsh-uia-phase-btn{font:inherit;font-size:10px;line-height:14px;padding:1px 7px;border-radius:999px;corner-shape:round !important;border:none;background:transparent;cursor:pointer;transition:background-color 140ms ease,color 140ms ease}'
      + '.dsh-uia-stage[data-surface=dark] .dsh-uia-phase-btn{color:rgba(226,232,240,.66)}'
      + '.dsh-uia-stage[data-surface=dark] .dsh-uia-phase-btn[data-on=true]{background:rgba(255,255,255,.16);color:rgb(248,250,252)}'
      + '.dsh-uia-stage[data-surface=paper] .dsh-uia-phase-btn{color:rgba(30,41,59,.62)}'
      + '.dsh-uia-stage[data-surface=paper] .dsh-uia-phase-btn[data-on=true]{background:rgba(255,255,255,.92);color:rgb(15,23,36);box-shadow:0 1px 2px rgba(0,0,0,.08)}'
      // 1:1 desktop capsule geometry: 172x36 true semicircular pill (explicit corner-shape:round
      // overrides any host/theme squircle rule that would otherwise square off the capsule ends).
      + '.dsh-uia-pill{position:relative;z-index:1;box-sizing:border-box;width:172px;height:36px;border-radius:9999px !important;corner-shape:round !important;padding:1px;transition:box-shadow 380ms cubic-bezier(.22,1,.36,1),background 220ms ease}'
      + '.dsh-uia-pill-inner{position:relative;width:170px;height:34px;border-radius:9999px !important;corner-shape:round !important;overflow:hidden;display:grid;grid-template-columns:auto auto 1fr;align-items:center;box-sizing:border-box;padding:0 13px;font-family:"Microsoft YaHei UI","Segoe UI Variable Text","Segoe UI",system-ui,sans-serif;transition:background 200ms ease}'
      + '.dsh-uia-pill-floor{position:absolute;left:0;right:0;bottom:0;height:17px;pointer-events:none;overflow:hidden;opacity:0;transform:translateY(2px);transition:opacity 460ms cubic-bezier(.4,0,.2,1),transform 460ms cubic-bezier(.4,0,.2,1);-webkit-mask-image:linear-gradient(90deg,transparent 0%,rgba(0,0,0,.11) 6%,rgba(0,0,0,.52) 14%,rgb(0,0,0) 24%,rgb(0,0,0) 76%,rgba(0,0,0,.52) 86%,rgba(0,0,0,.11) 94%,transparent 100%);mask-image:linear-gradient(90deg,transparent 0%,rgba(0,0,0,.11) 6%,rgba(0,0,0,.52) 14%,rgb(0,0,0) 24%,rgb(0,0,0) 76%,rgba(0,0,0,.52) 86%,rgba(0,0,0,.11) 94%,transparent 100%)}'
      + '.dsh-uia-pill-floor[data-on=true]{opacity:1;transform:translateY(0)}'
      + '.dsh-uia-pill-tone{position:absolute;inset:0;opacity:0;transition:opacity 420ms cubic-bezier(.22,1,.36,1)}'
      + '.dsh-uia-pill-tone[data-active=true]{opacity:1;transition:opacity 380ms cubic-bezier(.22,1,.36,1) 40ms}'
      + '.dsh-uia-pill-caustic{position:absolute;left:3px;right:3px;bottom:0;height:5.4px;animation:dsh-uia-rim-breath 4.8s ease-in-out infinite}'
      + '.dsh-uia-pill-far{position:absolute;left:0;bottom:0;width:448px;height:15.5px;background-repeat:repeat-x;background-size:224px 15.5px;animation:dsh-uia-mist-far 43s linear infinite;will-change:transform}'
      + '.dsh-uia-pill-near-wrap{position:absolute;left:0;right:0;bottom:-0.55px;height:16.5px;animation:dsh-uia-mist-buoy 9.5s ease-in-out infinite}'
      + '.dsh-uia-pill-near-breath{position:absolute;inset:0;animation:dsh-uia-veil-breath 11s ease-in-out infinite}'
      + '.dsh-uia-pill-near{position:absolute;left:0;bottom:0;width:462px;height:16.5px;background-repeat:repeat-x;background-size:154px 16.5px;animation:dsh-uia-mist-near 19s linear infinite;will-change:transform}'
      + '.dsh-uia-pill-nearb-wrap{position:absolute;left:0;right:0;bottom:-0.45px;height:16px;animation:dsh-uia-mist-buoyb 12.5s ease-in-out infinite}'
      + '.dsh-uia-pill-nearb-breath{position:absolute;inset:0;animation:dsh-uia-veil-breath 11s ease-in-out -5.5s infinite}'
      + '.dsh-uia-pill-nearb{position:absolute;left:0;bottom:0;width:376px;height:16px;background-repeat:repeat-x;background-size:188px 16px;animation:dsh-uia-mist-nearb 29s linear infinite;will-change:transform}'
      + '.dsh-uia-pill-mark-slot{position:relative;z-index:1;display:inline-flex;align-items:center;justify-content:center;width:18px;height:18px;margin-right:9px;flex-shrink:0}'
      + '.dsh-uia-pill-brand{position:relative;z-index:1;font-size:13px;font-weight:700;line-height:18px;letter-spacing:.01em;white-space:nowrap}'
      + '.dsh-uia-pill-state{position:relative;z-index:1;justify-self:end;font-size:13px;font-weight:400;line-height:18px;opacity:.74;white-space:nowrap}'
      // Takeover preview scene (unified liquid-glass canvas metamorphosis -> 1:1 160x32 IndSmoke app pill)
      + '.dsh-uia-tk-scene{position:relative;z-index:1;width:260px;height:168px;pointer-events:none}'
      + '.dsh-uia-tk-morph{position:absolute;top:0;left:0;width:260px;height:168px;pointer-events:none;z-index:1}'
      + '.dsh-uia-tk-top{position:relative;z-index:2;width:172px;height:98px;margin:0 auto}'
      + '.dsh-uia-tk-whale{position:absolute;display:flex;align-items:center;justify-content:center;top:3.5px;left:50%;margin-left:-40.5px;width:81px;height:81px;transform-origin:50% 50%;transform:translate(-63px,-26px) scale(.2222222222222222)}'
      + '.dsh-uia-tk-signature{position:absolute;display:block;top:79px;left:50%;margin-left:-68px;width:136px;height:19px}'
      + '.dsh-uia-tk-app{position:absolute;left:50%;bottom:0;margin-left:-80px;z-index:2;box-sizing:border-box;width:160px;height:32px;border-radius:9999px !important;corner-shape:round !important;padding:1px;opacity:0}.dsh-uia-tk-app[data-landed=true]{opacity:1}'
      + '.dsh-uia-tk-app-in{position:relative;width:158px;height:30px;border-radius:9999px !important;corner-shape:round !important;overflow:hidden;box-sizing:border-box;font-family:"Microsoft YaHei UI","Segoe UI Variable Text","Segoe UI",system-ui,sans-serif;transition:background 220ms ease}'
      + '.dsh-uia-tk-row{position:relative;z-index:1;width:100%;height:100%;display:grid;grid-template-columns:auto auto 1fr;align-items:center;box-sizing:border-box;padding:0 15px;opacity:0;transition:opacity 180ms ease-out}.dsh-uia-tk-app[data-landed=true] .dsh-uia-tk-row{opacity:1}'
      + '.dsh-uia-tk-floor{position:absolute;left:0;right:0;bottom:0;height:18px;pointer-events:none;overflow:hidden;opacity:0;transform:translateY(2px);transition:opacity 420ms ease,transform 420ms ease;-webkit-mask-image:linear-gradient(90deg,transparent 0%,rgba(0,0,0,.11) 6%,rgba(0,0,0,.52) 14%,rgb(0,0,0) 24%,rgb(0,0,0) 76%,rgba(0,0,0,.52) 86%,rgba(0,0,0,.11) 94%,transparent 100%);mask-image:linear-gradient(90deg,transparent 0%,rgba(0,0,0,.11) 6%,rgba(0,0,0,.52) 14%,rgb(0,0,0) 24%,rgb(0,0,0) 76%,rgba(0,0,0,.52) 86%,rgba(0,0,0,.11) 94%,transparent 100%)}'
      + '.dsh-uia-tk-floor[data-on=true]{opacity:1;transform:translateY(0)}'
      + '.dsh-uia-tk-floor[data-on=true][data-paused=true]{opacity:.52}'
      + '.dsh-uia-tk-icon{position:relative;z-index:1;display:inline-flex;align-items:center;justify-content:flex-start;width:11px;height:11px;margin-right:5.5px;flex-shrink:0}'
      + '.dsh-uia-tk-ptr{animation:dsh-uia-tk-ptr 2.2s ease-in-out infinite}'
      + '.dsh-uia-tk-state{position:relative;z-index:1;justify-self:end;font-size:12.5px;font-weight:400;line-height:17px;opacity:.88;white-space:nowrap}'
      + '.dsh-uia-tk-subbtn{font:inherit;font-size:10px;line-height:14px;padding:1px 7px;border-radius:999px;corner-shape:round !important;border:1px solid transparent;cursor:pointer;transition:background-color 140ms ease,color 140ms ease}'
      + '.dsh-uia-stage[data-surface=dark] .dsh-uia-tk-subbtn{background:rgba(255,255,255,.08);border-color:rgba(255,255,255,.12);color:rgba(226,232,240,.84)}'
      + '.dsh-uia-stage[data-surface=paper] .dsh-uia-tk-subbtn{background:rgba(15,23,36,.06);border-color:rgba(15,23,36,.12);color:rgba(30,41,59,.84)}'
      + '@media (prefers-reduced-motion:reduce){.dsh-uia-tk-whale{animation:none;opacity:1;transform:none}.dsh-uia-tk-app,.dsh-uia-tk-row,.dsh-uia-tk-ptr{animation:none;opacity:1;transform:none;transition:none}.dsh-uia-tk-morph{display:none}}'
      // Theme swatch pills
      + '.dsh-uia-sw-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap}'
      + '.dsh-uia-ctrl-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap}'
      + '.dsh-uia-dim{opacity:.46;transition:opacity 160ms ease}'
      + '.dsh-uia-pill-off{position:relative;z-index:1;display:flex;align-items:center;justify-content:center;height:36px;padding:0 14px;border-radius:9999px;corner-shape:round !important;border:1px dashed rgba(148,163,184,.36);font-size:11px;line-height:16px;user-select:none}'
      + '.dsh-uia-stage[data-surface=dark] .dsh-uia-pill-off{color:rgba(214,221,230,.64);background:rgba(255,255,255,.03)}'
      + '.dsh-uia-stage[data-surface=paper] .dsh-uia-pill-off{color:rgba(56,64,76,.64);background:rgba(15,23,36,.03)}'
      + '.dsh-uia-sw-btn{display:inline-flex;align-items:center;gap:7px;padding:4px 10px 4px 6px;border-radius:999px;corner-shape:round !important;border:1px solid var(--dsw-alias-border-l2);background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:12px;line-height:16px;cursor:pointer;transition:border-color 140ms ease,color 140ms ease,background-color 140ms ease,opacity 140ms ease}'
      + '.dsh-uia-sw-btn:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}'
      + '.dsh-uia-sw-btn[data-on=true]{border-color:var(--dsw-alias-brand-primary);color:var(--dsw-alias-brand-primary);background:color-mix(in srgb,var(--dsw-alias-brand-primary) 10%,transparent)}'
      + '.dsh-uia-sw-btn[data-pending=true]{opacity:.65;cursor:progress}'
      + '.dsh-uia-sw{display:inline-block;width:16px;height:16px;border-radius:50%;corner-shape:round !important;border:1px solid color-mix(in srgb,var(--dsw-alias-border-l2) 85%,transparent);flex-shrink:0;box-shadow:inset 0 0 0 1px rgba(255,255,255,.18);transition:transform 140ms ease}'
      + '.dsh-uia-sw-btn[data-on=true] .dsh-uia-sw{transform:scale(1.06)}'
      + '.dsh-uia-atmo{height:3px;border-radius:999px;corner-shape:round !important;opacity:.88;transition:background 180ms ease}'
      // Segmented control for capsule styles and action delivery mode
      + '.dsh-uia-seg{display:inline-flex;align-items:center;gap:2px;padding:2px;border-radius:8px;border:1px solid var(--dsw-alias-border-l2);background:color-mix(in srgb,var(--dsw-alias-interactive-bg-hover) 55%,transparent)}'
      + '.dsh-uia-btn{font:inherit;font-size:12px;line-height:18px;padding:3px 10px;border-radius:6px;border:1px solid transparent;background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer;transition:border-color 120ms ease,color 120ms ease,background-color 120ms ease,box-shadow 120ms ease,opacity 120ms ease}'
      + '.dsh-uia-btn:hover{color:var(--dsw-alias-label-primary);background:var(--dsw-alias-interactive-bg-hover)}'
      + '.dsh-uia-btn[data-on=true]{background:var(--dsw-alias-bg-layer-1);border-color:color-mix(in srgb,var(--dsw-alias-brand-primary) 55%,var(--dsw-alias-border-l2));color:var(--dsw-alias-brand-primary);font-weight:500;box-shadow:0 1px 2px rgba(0,0,0,.08)}'
      + '.dsh-uia-btn[data-pending=true]{border-color:var(--dsw-alias-brand-primary);color:var(--dsw-alias-brand-primary);opacity:.65;cursor:progress}'
      + '.dsh-uia-btn:disabled{opacity:.5;cursor:default}'
      // Tactile pill switch for boolean settings
      + '.dsh-uia-toggle{display:inline-flex;align-items:center;gap:7px;padding:2px 8px 2px 3px;border-radius:999px;corner-shape:round !important;border:1px solid var(--dsw-alias-border-l2);background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:12px;line-height:18px;cursor:pointer;transition:border-color 140ms ease,color 140ms ease,background-color 140ms ease,opacity 140ms ease}'
      + '.dsh-uia-toggle:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}'
      + '.dsh-uia-toggle[data-on=true]{border-color:color-mix(in srgb,var(--dsw-alias-brand-primary) 55%,var(--dsw-alias-border-l2));color:var(--dsw-alias-brand-primary)}'
      + '.dsh-uia-toggle[data-pending=true]{opacity:.65;cursor:progress}'
      + '.dsh-uia-track{position:relative;display:inline-block;width:28px;height:16px;border-radius:999px;corner-shape:round !important;background:color-mix(in srgb,var(--dsw-alias-label-tertiary) 32%,transparent);transition:background-color 150ms ease}'
      + '.dsh-uia-toggle[data-on=true] .dsh-uia-track{background:var(--dsw-alias-brand-primary)}'
      + '.dsh-uia-thumb{position:absolute;top:2px;left:2px;width:12px;height:12px;border-radius:50%;corner-shape:round !important;background:var(--dsw-alias-bg-layer-1);box-shadow:0 1px 2px rgba(0,0,0,.22);transition:transform 150ms cubic-bezier(.22,1,.36,1)}'
      + '.dsh-uia-toggle[data-on=true] .dsh-uia-thumb{transform:translateX(12px)}'
      // Read-only telemetry grid
      + '.dsh-uia-kv{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px}'
      + '.dsh-uia-stat{display:flex;flex-direction:column;gap:2px;padding:8px 11px;border-radius:8px;border:1px solid var(--dsw-alias-border-l2);background:color-mix(in srgb,var(--dsw-alias-interactive-bg-hover) 38%,var(--dsw-alias-bg-layer-1))}'
      + '.dsh-uia-k{color:var(--dsw-alias-label-tertiary);font-size:11px;line-height:15px}'
      + '.dsh-uia-v{color:var(--dsw-alias-label-primary);font-size:12px;line-height:17px;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}'
      + '.dsh-uia-warn{padding:8px 11px;border-radius:8px;border:1px solid color-mix(in srgb,var(--dsw-alias-state-warn-primary) 45%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 10%,transparent);color:var(--dsw-alias-state-warn-primary);font-size:12px;line-height:18px}'
      + '.dsh-uia-list{display:flex;flex-direction:column;gap:6px;margin-top:4px}'
      + '.dsh-uia-row{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:7px 10px;border-radius:7px;border:1px solid color-mix(in srgb,var(--dsw-alias-border-l2) 75%,transparent);background:color-mix(in srgb,var(--dsw-alias-interactive-bg-hover) 32%,transparent)}'
      + '.dsh-uia-row-main{display:flex;flex-direction:column;gap:1px;min-width:0;flex:1}'
      + '.dsh-uia-row-title{display:flex;align-items:center;gap:6px;font-size:12px;font-weight:500;color:var(--dsw-alias-label-primary);min-width:0}'
      + '.dsh-uia-row-desc{font-size:11px;line-height:15px;color:var(--dsw-alias-label-tertiary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}'
      + '.dsh-uia-del{flex-shrink:0;font:inherit;font-size:11px;line-height:16px;padding:2px 8px;border-radius:5px;border:1px solid var(--dsw-alias-border-l2);background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer;transition:border-color 120ms ease,color 120ms ease,background-color 120ms ease}'
      + '.dsh-uia-del:hover{border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary,rgb(239,68,68)) 55%,var(--dsw-alias-border-l2));color:var(--dsw-alias-state-error-primary,rgb(239,68,68));background:color-mix(in srgb,var(--dsw-alias-state-error-primary,rgb(239,68,68)) 8%,transparent)}'
      + '.dsh-uia-code{margin:6px 0 0;padding:8px 10px;border-radius:6px;border:1px solid color-mix(in srgb,var(--dsw-alias-border-l2) 70%,transparent);background:color-mix(in srgb,var(--dsw-alias-bg-layer-1) 60%,transparent);color:var(--dsw-alias-label-secondary);font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:11px;line-height:16px;white-space:pre-wrap;word-break:break-word;max-height:160px;overflow:auto}'
      + '.dsh-uia-note-line{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:4px 0;font-size:12px;line-height:17px;color:var(--dsw-alias-label-secondary)}'
      + '.dsh-uia-note-line+.dsh-uia-note-line{border-top:1px dashed color-mix(in srgb,var(--dsw-alias-border-l2) 55%,transparent)}'
      + '.dsh-uia-act-bar{display:flex;align-items:center;gap:6px;flex-wrap:wrap}'
      + '.dsh-uia-form{display:flex;flex-direction:column;gap:6px;margin-top:6px;padding-top:6px;border-top:1px solid color-mix(in srgb,var(--dsw-alias-border-l2) 55%,transparent)}'
      + '.dsh-uia-form-row{display:flex;gap:6px;flex-wrap:wrap}'
      + '.dsh-uia-input,.dsh-uia-textarea{box-sizing:border-box;width:100%;padding:5px 8px;border-radius:6px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font:inherit;font-size:12px;line-height:17px}'
      + '.dsh-uia-input-half{flex:1;min-width:120px}'
      + '.dsh-uia-textarea{min-height:96px;resize:vertical;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:11px;line-height:16px}'
      // Capture-exclusion opt-in confirmation (rendered in-page so the warning is visible even
      // when the native overlay is momentarily hidden by DWM while the affinity changes).
      + '.dsh-uia-modal-backdrop{position:fixed;inset:0;z-index:10000;display:flex;align-items:center;justify-content:center;padding:24px;background:rgba(2,6,23,.58);backdrop-filter:blur(3px)}'
      + '.dsh-uia-modal{box-sizing:border-box;width:min(420px,100%);padding:18px 18px 15px;border-radius:12px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);box-shadow:0 20px 56px rgba(0,0,0,.32)}'
      + '.dsh-uia-modal-title{margin:0;color:var(--dsw-alias-label-primary);font-size:15px;font-weight:600;line-height:22px}'
      + '.dsh-uia-modal-body{margin:8px 0 0;color:var(--dsw-alias-label-primary);font-size:13px;line-height:21px}'
      + '.dsh-uia-modal-hint{margin:6px 0 0;color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:18px}'
      + '.dsh-uia-modal-actions{display:flex;justify-content:flex-end;gap:8px;margin-top:16px}'
      + '.dsh-uia-ok{padding:8px 11px;border-radius:8px;border:1px solid color-mix(in srgb,var(--dsw-alias-brand-primary) 45%,transparent);background:color-mix(in srgb,var(--dsw-alias-brand-primary) 10%,transparent);color:var(--dsw-alias-brand-primary);font-size:12px;line-height:18px}'
      // 御屏 first-use notice card (takes over the official CUA first-use card)
      + '.dsh-uia-fu-root{display:flex;flex-direction:column;align-items:center;padding:8px calc(var(--dsh-composer-side-clearance) + 16px) 12px}'
      + '.dsh-uia-fu-card{overflow:hidden;width:100%;max-width:var(--dsh-chat-content-width);border-radius:var(--dsw-radius-xl);background:var(--dsw-specific-input-major);box-shadow:var(--dsw-shadow-lv2);--dsh-scrollbar-thumb:var(--dsw-alias-scrollbar-bg-l2);--dsh-scrollbar-thumb-hover:var(--dsw-alias-scrollbar-hover-l2)}'
      + '.dsh-uia-fu-header{display:flex;align-items:center;gap:8px;padding:14px 16px 0;color:var(--dsw-alias-label-primary)}'
      + '.dsh-uia-fu-icon{flex:none}'
      + '.dsh-uia-fu-title{margin:0;color:var(--dsw-alias-label-primary);font-size:15px;font-weight:500;line-height:22px}'
      + '.dsh-uia-fu-body{display:flex;flex-direction:column;gap:10px;box-sizing:border-box;max-height:var(--dsh-composer-text-max-height);overflow-y:auto;padding:10px 16px 0}'
      + '.dsh-uia-fu-lead,.dsh-uia-fu-hint{margin:0;color:var(--dsw-alias-label-secondary);font-size:13px;line-height:20px}'
      + '.dsh-uia-fu-list{display:flex;flex-direction:column;gap:8px;margin:0;padding:0;list-style:none}'
      + '.dsh-uia-fu-item{display:flex;align-items:flex-start;gap:10px;font-size:13px;line-height:20px}'
      + '.dsh-uia-fu-item::before{content:"";flex:none;width:5px;height:5px;margin-top:8px;border-radius:50%;corner-shape:round;background:var(--dsw-alias-label-tertiary)}'
      + '.dsh-uia-fu-item-content{display:flex;flex-direction:column;gap:2px;min-width:0}'
      + '.dsh-uia-fu-item-label{color:var(--dsw-alias-label-primary);font-weight:500}'
      + '.dsh-uia-fu-item-body{color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere}'
      + '.dsh-uia-fu-actions{display:flex;flex-wrap:wrap;align-items:center;justify-content:flex-end;gap:8px;padding:14px 16px}'
      + '.dsh-uia-fu-btn{font:inherit;font-size:13px;line-height:20px;padding:5px 14px;border-radius:8px;border:1px solid var(--dsw-alias-border-l2);background:transparent;color:var(--dsw-alias-label-primary);cursor:pointer;transition:background-color 120ms ease,border-color 120ms ease,opacity 120ms ease}'
      + '.dsh-uia-fu-btn:hover{background:var(--dsw-alias-interactive-bg-hover)}'
      + '.dsh-uia-fu-btn:disabled{opacity:.5;cursor:default}'
      + '.dsh-uia-fu-btn[data-primary=true]{border-color:var(--dsw-alias-brand-primary);background:var(--dsw-alias-brand-primary);color:#fff;font-weight:500}'
      + '.dsh-uia-fu-btn[data-primary=true]:hover{background:var(--dsw-alias-brand-primary);filter:brightness(1.05)}'
      + '.dsh-uia-fu-ack{font-variant-numeric:tabular-nums}'
      + '.dsh-uia-approval-list{display:flex;flex-direction:column;gap:6px}'
      + '.dsh-uia-approval-row{display:flex;align-items:center;gap:10px;padding:8px 10px;border-radius:8px;border:1px solid var(--dsw-alias-border-l2);background:color-mix(in srgb,var(--dsw-alias-bg-layer-1) 72%,var(--dsw-alias-interactive-bg-hover) 28%)}'
      + '.dsh-uia-approval-icon{display:inline-flex;align-items:center;justify-content:center;width:24px;height:24px;flex-shrink:0;border-radius:6px;background:var(--dsw-alias-interactive-bg-hover);overflow:hidden}'
      + '.dsh-uia-approval-icon img{display:block;width:20px;height:20px;object-fit:contain}'
      + '.dsh-uia-approval-fallback{display:block;width:12px;height:12px;border-radius:3px;border:1px solid var(--dsw-alias-label-tertiary);opacity:.55}'
      + '.dsh-uia-approval-copy{display:flex;flex-direction:column;gap:1px;min-width:0;flex:1}'
      + '.dsh-uia-approval-name{color:var(--dsw-alias-label-primary);font-size:12px;font-weight:500;line-height:17px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}'
      + '.dsh-uia-approval-kind{font-size:10px;line-height:14px;color:var(--dsw-alias-label-tertiary)}'
      + '.dsh-uia-approval-kind[data-allow=true]{color:var(--dsw-alias-brand-primary)}'
      + '.dsh-uia-approval-kind[data-allow=false]{color:var(--dsw-alias-state-warn-primary)}'
      + '.dsh-uia-approval-empty{padding:2px 0;color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:18px}';

    const tagId = 'dsh-native-uia-ui/detail.css';
    if (typeof document !== 'undefined') {
      const existing = document.querySelector(`style[data-plugin-css=${JSON.stringify(tagId)}]`);
      if (existing === null) {
        const tag = document.createElement('style');
        tag.dataset.plugin = 'dsh-native-uia-ui';
        tag.dataset.pluginCss = tagId;
        tag.textContent = css;
        document.head.appendChild(tag);
      } else if (existing.textContent !== css) {
        existing.textContent = css;
      }
    }

    const h = react.createElement;

    // ---- 御屏 first-use notice ------------------------------------------------
    // 御屏 embeds the official CUA kernel; its first getApp asks the host the one-time
    // "cua-first-use" question. The host's official dsh-cua client normally renders that
    // with official branding. We keep the embedded kernel (and its question payload)
    // untouched and preempt the card at render time: conversation.composer chain
    // selectors run in ascending priority order and the first non-null result wins, so
    // registering below the host's own -1 entry makes 御屏's card the one shown.
    const FIRST_USE_ACK = 'Got it';
    const FIRST_USE_QUESTION = 'New feature: computer use';
    const FIRST_USE_LEAD = 'DeepSeek Harness can now operate desktop apps for you.';
    const FIRST_USE_REST = 'You will be asked to approve any app before the agent accesses it, actions run in the background whenever possible without taking over your mouse or keyboard unless you allow it, and pressing Stop in the conversation stops all operations. In Plugins → Computer use, you can turn this feature on or off and configure app permissions and preferences.';
    const FIRST_USE_DETAIL = `${FIRST_USE_LEAD} ${FIRST_USE_REST}`;
    const FIRST_USE_MACOS_DETAIL = `${FIRST_USE_LEAD} Computer use needs the Accessibility and Screen Recording permissions. Open Plugin settings and grant them before you start. ${FIRST_USE_REST}`;
    const FIRST_USE_POINTS = [
      { label: '按应用授权', body: '智能体访问任何应用前，都会先征得你的同意。' },
      { label: '优先后台运行', body: '操作会尽量在后台完成，除非你允许，否则不会接管你的鼠标和键盘。' },
      { label: '随时停止', body: '可在对话中点击停止。御屏 Esc 急停的适用范围见插件详情页。' },
    ];

    /** Same exact host-payload check the official client uses, so only the real notice is taken over. */
    function isYupingFirstUseQuestion(item) {
      return item !== null && typeof item === 'object'
        && item.id === 'cua-first-use'
        && item.intent === undefined
        && item.multiSelect !== true
        && item.question === FIRST_USE_QUESTION
        && (item.detail === FIRST_USE_DETAIL || item.detail === FIRST_USE_MACOS_DETAIL)
        && Array.isArray(item.options)
        && item.options.length === 1
        && item.options[0]?.label === FIRST_USE_ACK;
    }

    /** Chain selector for the official Computer Use first-use question. */
    function selectYupingFirstUse({ pendingInteraction: pending } = {}) {
      if (pending?.kind !== 'question' || pending.callId !== undefined) return null;
      const questions = pending.questions;
      if (!Array.isArray(questions) || questions.length !== 1) return null;
      const item = questions[0];
      if (!isYupingFirstUseQuestion(item)) return null;
      return { pending, item, acknowledge: FIRST_USE_ACK };
    }

    /** 御屏 mark, matching icon.svg without importing a static asset from the client bundle. */
    function YupingFirstUseIcon() {
      return h('svg', {
        className: 'dsh-uia-fu-icon', width: 28, height: 28, viewBox: '0 0 36 36', fill: 'none', 'aria-hidden': 'true',
      },
      h('defs', null,
        h('linearGradient', { id: 'dsh-uia-fu-accent', x1: 17.5, y1: 13, x2: 25, y2: 25, gradientUnits: 'userSpaceOnUse' },
          h('stop', { stopColor: '#54ECE7' }),
          h('stop', { offset: '1', stopColor: '#658EFF' }))),
      h('path', {
        d: 'M7 12.5C7 10 9.6 8 12.1 8H23.9C26.4 8 29 10 29 12.5V23.5C29 26 26.4 28 23.9 28H17.8',
        stroke: '#679EFE', strokeWidth: 3.5, strokeLinecap: 'round',
      }),
      h('path', { d: 'M17.5 13.5L26 17.3L22.4 18.3L21.5 22.1L17.5 13.5Z', fill: 'url(#dsh-uia-fu-accent)' }));
    }

    /** Reset the card's state for each pending request, as the official notice does. */
    function YupingFirstUseNotice(props) {
      return h(YupingFirstUseCard, { key: props.matched.pending.key, ...props });
    }

    /**
     * 御屏-branded first-use card. Acknowledge with the kernel's fixed option label ('Got it')
     * so the embedded kernel settles exactly as it does with the official notice.
     */
    function YupingFirstUseCard(props) {
      const { matched, useQuestionCard, openDetails } = props;
      const { pending, item, acknowledge } = matched;
      const countdown = typeof useQuestionCard === 'function'
        ? useQuestionCard(pending.key, snapshot => snapshot?.autoReject)
        : undefined;
      const [answered, setAnswered] = react.useState(false);
      const waiting = react.useRef(false);
      const active = react.useRef(true);
      const titleId = react.useId();
      react.useEffect(() => {
        active.current = true;
        return () => { active.current = false; };
      }, []);
      const canAnswer = () => {
        try {
          const snapshot = pending.snapshot();
          return snapshot.channel !== 'none' && !snapshot.closed;
        } catch { return false; }
      };
      const submit = () => {
        if (waiting.current || !canAnswer()) return;
        waiting.current = true;
        setAnswered(true);
        const failed = () => {
          if (!active.current) return;
          waiting.current = false;
          setAnswered(false);
        };
        try {
          Promise.resolve(pending.answer({ answers: [{ id: item.id, selected: [acknowledge] }] })).catch(failed);
        } catch { failed(); }
      };
      const handleKeyDown = (event) => {
        const target = event.target;
        if (event.defaultPrevented || typeof document === 'undefined' || !event.currentTarget.contains(document.activeElement)) return;
        if (target && typeof target.closest === 'function'
          && target.closest('input, textarea, select, [contenteditable="true"], [contenteditable=""]') !== null) return;
        if (event.key !== 'Enter') return;
        if (target && typeof target.closest === 'function' && target.closest('button, a[href], [role="button"]') !== null) return;
        if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
        event.preventDefault();
        event.stopPropagation();
        if (event.repeat || event.nativeEvent?.isComposing) return;
        submit();
      };
      const hold = answered ? undefined : countdown?.hold;
      let ackLabel = '知道了';
      if (countdown !== undefined) {
        const seconds = Math.max(0, Math.ceil(countdown.remainingMs / 1000));
        ackLabel = `知道了 (${seconds}s)`;
      }
      return h('div', {
        className: 'dsh-uia-fu-root',
        'data-cua-first-use': pending.key,
        'aria-busy': answered,
        onKeyDown: handleKeyDown,
      },
      h('section', {
        className: 'dsh-uia-fu-card',
        role: 'region',
        'aria-labelledby': titleId,
        onMouseMove: hold,
        onFocusCapture: hold,
        onKeyDownCapture: hold,
      },
      h('div', { className: 'dsh-uia-fu-header' },
        h(YupingFirstUseIcon),
        h('h3', { id: titleId, className: 'dsh-uia-fu-title' }, '御屏：自动电脑操作')),
      h('div', { className: 'dsh-uia-fu-body', tabIndex: 0 },
        h('p', { className: 'dsh-uia-fu-lead' }, '御屏（dsh-native-uia）现在可以协助你操作桌面应用。'),
        h('ul', { className: 'dsh-uia-fu-list' },
          FIRST_USE_POINTS.map(point => h('li', { key: point.label, className: 'dsh-uia-fu-item' },
            h('div', { className: 'dsh-uia-fu-item-content' },
              h('span', { className: 'dsh-uia-fu-item-label' }, point.label),
              h('span', { className: 'dsh-uia-fu-item-body' }, point.body))))),
        h('p', { className: 'dsh-uia-fu-hint' }, '在「插件 → 御屏」中，你可以随时开启或关闭电脑操控，并配置应用权限和偏好设置。')),
      h('div', { className: 'dsh-uia-fu-actions' },
        typeof openDetails === 'function'
          ? h('button', { type: 'button', className: 'dsh-uia-fu-btn', disabled: answered, onClick: openDetails }, '插件设置')
          : null,
        h('button', {
          type: 'button', className: 'dsh-uia-fu-btn dsh-uia-fu-ack', 'data-primary': 'true', disabled: answered, onClick: submit,
        }, ackLabel))));
    }

    /**
     * Normalize an `include` request (array or comma-separated string) into a lowercase,
     * de-duplicated, order-stable key list, so both panels build the same query string.
     */
    function summaryIncludeKeys(include) {
      const raw = Array.isArray(include) ? include : String(include ?? '').split(',');
      const keys = [];
      for (const value of raw) {
        const key = String(value ?? '').trim().toLowerCase();
        if (key !== '' && keys.includes(key) === false) keys.push(key);
      }
      return keys;
    }

    /** Use the host's authenticated per-instance transport; never discover an endpoint by port. */
    async function callHost(connection, endpoint, payload, signal) {
      if (!connection?.rpc?.call) throw new Error('当前 DSH 未提供御屏插件详情页连接。');
      const result = await connection.rpc.call('/dsh-native-uia', endpoint, payload, signal);
      if (result?.ok !== true) throw new Error(result?.error?.message || '当前 DSH 的御屏服务不可用。');
      return result.value;
    }

    /** Visible for this instance only. The next read is held by the host until a change or
     * short heartbeat. A lost connection/late response must never leave green protection claims. */
    function useProtection(connection, instanceId) {
      const [view, setView] = react.useState(null);
      react.useEffect(() => {
        if (!instanceId) { setView(null); return; }
        let alive = true, seq = 0, after = 0, retry, deadline, pending;
        function reset(loading = true) {
          seq++;
          clearTimeout(retry); clearTimeout(deadline);
          pending?.abort(); pending = null;
          after = 0; setView({ connection, instanceId, cap: null, loading });
        }
        function schedule(ms) { if (alive && document.visibilityState !== 'hidden') retry = setTimeout(read, ms); }
        async function read() {
          if (!alive || document.visibilityState === 'hidden') return;
          const ticket = ++seq;
          const controller = new AbortController();
          pending = controller;
          deadline = setTimeout(() => {
            if (!alive || seq !== ticket) return;
            reset(false);
            schedule(500);
          }, 2600);
          try {
            const value = await callHost(connection, 'protection', { instanceId, after }, controller.signal);
            if (!alive || seq !== ticket) return;
            const cap = value?.capabilities;
            if (value.instanceId !== instanceId || !Number.isSafeInteger(value.revision) || value.revision < 1
              || !['embedded', 'official', 'other', 'none', 'unknown'].includes(cap?.owner)
              || !['embeddedKernel','readOnlyRequested','kernelReadOnly','kernelRiskGuard','emergencyStop',
                'resultEnrichment','virtualPointer','popup'].every(k => typeof cap[k] === 'boolean')) throw new Error('无有效保护状态');
            after = value.revision;
            setView({ connection, instanceId, cap, loading: false });
            schedule(0);
          } catch {
            if (!alive || seq !== ticket) return;
            after = 0; setView({ connection, instanceId, cap: null, loading: false }); schedule(500);
          } finally {
            if (alive && seq === ticket) { clearTimeout(deadline); pending = null; }
          }
        }
        const onVisible = () => { reset(); if (document.visibilityState !== 'hidden') void read(); };
        onVisible();
        document.addEventListener('visibilitychange', onVisible);
        return () => {
          alive = false; seq++; pending?.abort();
          clearTimeout(retry); clearTimeout(deadline);
          document.removeEventListener('visibilitychange', onVisible);
        };
      }, [connection, instanceId]);
      return view?.connection === connection && view?.instanceId === instanceId ? view : { cap: null, loading: true };
    }

    // Keep genuine protection exceptions; the normal provider/guard facts already live in
    // the settings and diagnostic sections. Do not turn success into an always-yellow card.
    function protectionWarnings(cap) {
      if (!cap) return [h('div', { key: 'unknown' },
        '保护状态未确认。请勿假定当前内核受到御屏只读、风险确认或急停保护。')];
      const notes = [];
      const embedded = cap.owner === 'embedded' && cap.embeddedKernel;
      const owners = { embedded: '御屏内嵌内核', official: 'DSH 官方内核', other: '其他提供者', none: '暂无操控提供者', unknown: '未确认' };
      const unavailable = cap.owner === 'unknown' ? '未确认' : cap.owner === 'none' ? '暂无内核'
        : cap.owner === 'embedded' && !cap.embeddedKernel ? '内核未就绪' : '御屏未覆盖';
      const available = x => x ? '可用' : unavailable;
      if (!embedded) {
        notes.push(h('div', { key: 'provider' }, '提供者：' + (owners[cap.owner] ?? '未确认')));
        notes.push(h('div', { key: 'coverage' }, '自定义高危确认：' + available(cap.kernelRiskGuard)
          + ' · 内核级急停：' + available(cap.emergencyStop) + ' · 结果增强：' + available(cap.resultEnrichment)));
        notes.push(h('div', { key: 'gain' }, '御屏自身工具：虚拟鼠标' + (cap.virtualPointer ? '已启用' : '未启用') + '，独立弹窗' + (cap.popup ? '已启用' : '未启用')
          + (cap.virtualPointer || cap.popup ? '。启用的工具写入仍检查御屏守卫和应用授权。' : '。')));
      } else {
        const missing = [['自定义高危确认', cap.kernelRiskGuard], ['内核级急停', cap.emergencyStop], ['结果增强', cap.resultEnrichment]]
          .filter(([, active]) => !active).map(([name]) => name);
        if (missing.length) notes.push(h('div', { key: 'missing' }, '当前内核能力未就绪：' + missing.join('、')));
      }
      if (cap.readOnlyRequested && !cap.kernelReadOnly) {
        const warning = cap.owner === 'unknown' ? '注意：只读已开启，但内核的保护范围尚未确认。'
          : cap.owner === 'none' ? '只读已开启，当前没有操控内核。'
          : cap.owner === 'embedded' ? '注意：只读已开启，但当前内核的只读守卫未就绪。'
          : '注意：御屏只读已开启，但不限制当前提供者。';
        notes.push(h('div', { key: 'readOnly' }, warning));
        if (cap.owner !== 'none') notes.push(h('div', { key: 'readOnlyAdvice' }, '需要只读保证时，请先暂停未受保护的操控。'));
      }
      if (!cap.readOnlyRequested && cap.kernelReadOnly) {
        notes.push(h('div', { key: 'readOnlyMismatch' }, '内核只读状态与当前偏好不一致，请刷新后确认。'));
      }
      return notes;
    }

    function kernelDetails(cap) {
      const recovery = cap?.recovery;
      const helper = cap?.nativeHelper;
      const sceneRecovery = cap?.sceneRecovery;
      const scenePending = Number.isSafeInteger(sceneRecovery?.pendingCount) && sceneRecovery.pendingCount > 0;
      const restart = cap?.phase === 'restart_required';
      const helperLabel = ({
        rejected: '原生助手校验失败，未启用',
        pending: '正在校验原生助手',
      })[helper?.verification] ?? (cap?.owner === 'embedded' && cap?.phase === 'active'
        && !['verified','not-applicable'].includes(helper?.verification) ? '校验状态未确认' : null);
      const coverage = protectionWarnings(cap);
      const active = cap?.phase === 'active' && cap.owner === 'embedded' && cap.embeddedKernel;
      if (active && !recovery && !scenePending && !helperLabel && coverage.length === 0) return null;
      return h('div', { className: 'dsh-uia-warn', role: restart || scenePending || helper?.verification === 'rejected' || cap?.phase === 'failed'
        || (active && coverage.length > 0) || (cap?.readOnlyRequested && !cap.kernelReadOnly) ? 'alert' : 'status', 'aria-atomic': 'true' },
        h('strong', null, active ? '操控内核提示' : '操控内核：' + ({
          waiting: '等待就绪', mounting: '正在挂载', active: cap?.owner === 'official' ? '已让位' : cap?.owner === 'other' ? '存在冲突' : '状态未确认', disposing: '正在释放',
          conflict: cap?.owner === 'official' ? '已让位' : '存在冲突', failed: '启动失败', waiting_release: '等待释放', restart_required: '需要手动重启',
        }[cap?.phase] ?? '状态未确认')),
        recovery ? h('div', null, '停滞组件：' + recovery.component + '（' + recovery.operation + '）') : null,
        cap?.phase !== 'active' && cap?.detail ? h('div', null, cap.detail) : null,
        recovery?.leaseRetained ? h('div', null, '原操作尚未确认结束，御屏不会启动第二个内核。') : null,
        restart ? h('div', null, '请先保存工作，再完全退出并重新打开 DSH。御屏不会自动重启。') : null,
        scenePending ? h('div', null,
          '批次隔离：有 ' + sceneRecovery.pendingCount + ' 项原生操作未确认结束。请先核对目标状态，御屏不会自动重试。',
          h('br'),
          sceneRecovery.state === 'awaiting-native-confirmation'
            ? '需要原执行器确认不再继续派发；重新观察不能解除隔离。'
            : sceneRecovery.state === 'restart-required'
              ? '请核对现状、保存工作，再完全退出并重新打开 DSH。不会自动重放操作。'
              : '请先核对目标状态，等待原生操作结束的确认。') : null,
        helperLabel ? h('div', null, '原生助手：' + helperLabel
          + (helper?.verification === 'rejected' && helper?.detail ? '。' + helper.detail : '')) : null,
        coverage,
        (!recovery && (cap?.owner === 'official' || cap?.lifecycleCode === 'OFFICIAL_SELECTED')) ? h('div', null, '需要御屏接管时，请关闭官方 CUA 设置中的电脑操控，保留官方 ui-cua 插件行。') : null);
    }

    function runtimeCapabilitySummary(summary, coverage) {
      const component = (label, registered, desired) => {
        if (registered === true) return label + (desired === false ? '已关闭（组件已就绪）' : '组件已就绪');
        if (registered !== false) return label + '状态未确认';
        if (coverage?.recovery || ['waiting','mounting','disposing'].includes(coverage?.phase)) return label + '等待组件就绪';
        if (coverage?.phase === 'failed') return label + '未就绪（内核启动失败）';
        if (coverage?.owner === 'none') return label + '未就绪（暂无内核）';
        return label + '组件未注册';
      };
      const vision = summary?.visionStatus;
      const ocr = vision?.ocrRunning === true ? '运行中'
        : vision?.ocrAvailable === true ? '助手已找到，未运行'
        : vision?.ocrAvailable === false ? '助手不可用' : '状态未确认';
      return {
        line: [component('投屏', summary?.gpuCastAvailable, summary?.livePreview),
          component('动效', summary?.winAnimAvailable, summary?.winAnim), 'OCR ' + ocr,
          coverage?.popup === false ? '独立弹窗未启用' : null,
          summary?.multiPointer === true && coverage?.virtualPointer === false ? '多路虚拟鼠标未就绪' : null].filter(Boolean).join(' · '),
        ocr,
      };
    }

    /**
     * Poll the current host while the panel is on screen. The base summary is a few hundred
     * bytes and `options.include` adds the heavy `notes` / `recipes` payload only for the panel that
     * renders it; there is no stream because a panel does not need one, and an EventSource would
     * keep a socket open for a page nobody is looking at once they leave it.
     */
    function useSummary(connection, options = {}) {
      // Snapshot the include request as a primitive: callers pass a fresh array literal, and using
      // the array itself as an effect dependency would re-arm the poll on every render.
      const includeKey = summaryIncludeKeys(options?.include).join(',');
      const remount = options.remount;
      const [summary, setSummary] = react.useState(null);
      const [error, setError] = react.useState('');
      const pullRef = react.useRef(null);
      const instanceRef = react.useRef(null);
      // Bumped on every optimistic apply() so an in-flight background poll that started before a
      // click cannot overwrite the newly toggled control with stale pre-write server state.
      const genRef = react.useRef(0);
      react.useEffect(() => {
        instanceRef.current = null;
        setSummary(null);
        let alive = true;
        let timer = null, issued = 0, settled = 0, inFlight = null, retrigger = false;
        let cancelActive = null;
        const schedule = () => {
          if (!alive || timer !== null || inFlight !== null) return;
          timer = setTimeout(tick, document.visibilityState === 'hidden' ? POLL_MS * 4 : POLL_MS);
        };
        const pull = (force = false) => {
          if (!alive) return Promise.resolve();
          if (inFlight !== null) {
            if (force) retrigger = true;
            return inFlight;
          }
          if (timer !== null) {
            clearTimeout(timer);
            timer = null;
          }
          const order = ++issued;
          const seq = genRef.current;
          let done = false;
          const run = (async () => {
            const controller = new AbortController();
            let deadline = null;
            const timeout = new Promise((_, reject) => {
              deadline = setTimeout(() => {
                const timeoutError = Object.assign(new Error('御屏状态请求超时，正在重试。'), { code: 'SUMMARY_TIMEOUT' });
                reject(timeoutError);
                controller.abort(timeoutError);
              }, SUMMARY_TIMEOUT_MS);
            });
            const cancelRun = () => { controller.abort(); clearTimeout(deadline); };
            cancelActive = cancelRun;
            try {
              const data = await Promise.race([
                callHost(connection, 'summary', { include: includeKey }, controller.signal),
                timeout,
              ]);
              if (alive && seq === genRef.current && order >= settled) {
                settled = order;
                if (typeof data?.instanceId !== 'string' || !/^[a-f0-9]{48}$/.test(data.instanceId)) throw new Error('当前宿主未确认御屏实例。');
                if (instanceRef.current !== null && data.instanceId !== instanceRef.current) {
                  // Retire the old callbacks and drafts. The new panel obtains its own
                  // summary and protection feed; never replay a write across instances.
                  instanceRef.current = null;
                  alive = false;
                  setSummary(null);
                  remount();
                  return;
                }
                instanceRef.current = data.instanceId;
                setSummary(data);
                setError('');
              }
            } catch (err) {
              if (alive && seq === genRef.current && order >= settled) {
                settled = order;
                setSummary(null);
                setError(err?.message || '无法连接当前 DSH 的御屏服务。');
              }
            } finally {
              done = true;
              clearTimeout(deadline);
              if (cancelActive === cancelRun) cancelActive = null;
              if (inFlight === run) inFlight = null;
              if (alive) {
                if (retrigger) {
                  retrigger = false;
                  void pull(false);
                } else {
                  schedule();
                }
              }
            }
          })();
          if (!done) inFlight = run;
          return run;
        };
        pullRef.current = () => pull(true);
        const tick = () => {
          timer = null;
          if (alive === false) return;
          void pull(false);
        };
        void pull(false);
        const onVisible = () => { if (document.visibilityState === 'visible') void pull(true); };
        document.addEventListener('visibilitychange', onVisible);
        return () => {
          alive = false;
          pullRef.current = null;
          cancelActive?.();
          cancelActive = null;
          if (timer !== null) {
            clearTimeout(timer);
            timer = null;
          }
          document.removeEventListener('visibilitychange', onVisible);
        };
      }, [connection, includeKey, remount]);
      const apply = (patch) => {
        genRef.current += 1;
        setSummary((prev) => (prev === null ? prev : { ...prev, ...patch }));
      };
      const refresh = () => {
        const pull = pullRef.current;
        if (pull !== null) void pull();
      };
      const send = (body) => {
        if (!summary?.instanceId || instanceRef.current !== summary.instanceId) throw new Error('请先等待当前实例状态就绪。');
        return callHost(connection, 'action', { instanceId: summary.instanceId, body });
      };
      return { summary, error, apply, refresh, send };
    }

    /**
     * The request-feedback state machine both detail-page panels used to hand-roll: clear the
     * previous banner, await one action, then show either the success line or the failure line.
     * Keeping it in one hook stops the two panels from drifting (one prefixing its errors, the
     * other not). The summary poll's network error is folded in so a panel can hand one object
     * straight to `PanelFeedback` instead of threading three separate strings through its markup.
     */
    function usePanelFeedback(networkError = '') {
      const [failed, setFailed] = react.useState('');
      const [notice, setNotice] = react.useState('');
      /** Start a new attempt from a clean slate: no stale success line, no stale failure line. */
      const clear = () => {
        setFailed('');
        setNotice('');
      };
      /**
       * Run one write and report it. `action` is awaited, and a resolved `{ ok: false }` becomes a
       * rejection so the server's own sentence wins; `failure` is the verbatim fallback sentence
       * each operation used before. `success` is either the sentence or a builder over the
       * outcome, `after` runs the operation's follow-up (local state + refresh), `onFail` undoes an
       * optimistic patch. Returns the outcome, or null when the attempt failed.
       */
      const run = async (action, options = {}) => {
        const { failure = '操作被拒绝', success, after, onFail, keepNotice = false } = options ?? {};
        setFailed('');
        if (keepNotice !== true) setNotice('');
        try {
          const outcome = await action();
          if (outcome?.ok === false) throw new Error(outcome.error ?? failure);
          const line = typeof success === 'function' ? success(outcome) : success;
          if (typeof line === 'string' && line !== '') setNotice(line);
          if (typeof after === 'function') after(outcome);
          return outcome;
        } catch (cause) {
          if (typeof onFail === 'function') onFail(cause);
          setFailed(String(cause?.message ?? cause));
          return null;
        }
      };
      return { failed, notice, error: networkError, setFailed, setNotice, clear, run };
    }

    /**
     * The one banner stack for both detail-page panels: the success line, the optional network
     * error from the summary poll, then the "did not take effect" failure line. Class names and
     * copy are byte-identical to the two hand-written copies this replaces.
     */
    function PanelFeedback({ notice = '', error = '', failed = '' }) {
      return h(react.Fragment, null,
        notice === '' ? null : h('div', { className: 'dsh-uia-ok' }, notice),
        error === '' ? null : h('div', { className: 'dsh-uia-warn' }, error),
        failed === '' ? null : h('div', { className: 'dsh-uia-warn' }, `未生效：${failed}`));
    }

    /**
     * Confirmation shown before opting in to capture exclusion. It is an in-page modal (not a
     * native alert) so the explanation stays visible while the person decides. The affinity is
     * applied before the overlay window is shown, so enabling it does not hide the overlay
     * during capture.
     */
    function CaptureExcludeDialog({ open, onCancel, onConfirm }) {
      const cancelRef = react.useRef(null);
      const confirmRef = react.useRef(null);
      react.useEffect(() => {
        if (open !== true || typeof document === 'undefined') return undefined;
        const previous = document.activeElement;
        cancelRef.current?.focus();
        const onKeyDown = (event) => {
          if (event.key === 'Escape') {
            event.preventDefault();
            onCancel();
            return;
          }
          if (event.key !== 'Tab') return;
          // Keep keyboard focus inside the two actions while the confirmation is open.
          if (event.shiftKey && document.activeElement === cancelRef.current) {
            event.preventDefault();
            confirmRef.current?.focus();
          } else if (!event.shiftKey && document.activeElement === confirmRef.current) {
            event.preventDefault();
            cancelRef.current?.focus();
          }
        };
        document.addEventListener('keydown', onKeyDown);
        return () => {
          document.removeEventListener('keydown', onKeyDown);
          if (previous && typeof previous.focus === 'function' && previous.isConnected !== false) previous.focus();
        };
      }, [open, onCancel]);
      if (open !== true) return null;
      return h('div', {
        className: 'dsh-uia-modal-backdrop',
        onMouseDown: (event) => { if (event.target === event.currentTarget) onCancel(); },
      },
        h('div', {
          className: 'dsh-uia-modal',
          role: 'dialog',
          'aria-modal': 'true',
          'aria-labelledby': 'dsh-uia-capture-title',
          'aria-describedby': 'dsh-uia-capture-desc',
        },
          h('h3', { className: 'dsh-uia-modal-title', id: 'dsh-uia-capture-title' }, '开启截屏排除？'),
          h('p', { className: 'dsh-uia-modal-body', id: 'dsh-uia-capture-desc' },
            '开启后氛围光和胶囊会一直显示在物理屏幕上，但不会出现在截屏和录屏中。'),
          h('p', { className: 'dsh-uia-modal-hint' },
            '切换开关的瞬间，覆盖层可能重绘一次；之后的截屏、录屏不会再让它们消失。'),
          h('div', { className: 'dsh-uia-modal-actions' },
            h('button', {
              ref: cancelRef,
              type: 'button',
              className: 'dsh-uia-btn',
              onClick: onCancel,
            }, '取消'),
            h('button', {
              ref: confirmRef,
              type: 'button',
              className: 'dsh-uia-btn',
              'data-on': 'true',
              onClick: onConfirm,
            }, '确认开启'))));
    }

    function humanMs(ms) {
      if (typeof ms !== 'number' || Number.isFinite(ms) !== true) return '—';
      if (ms < 60000) return `${Math.round(ms / 1000)} 秒`;
      return `${Math.round(ms / 60000)} 分钟`;
    }

    /**
     * Exact DSH whale vector with 5-stop metallic gradient and tail-only peduncle skinning
     * matching worker/indicator-server.ps1 (New-WhaleShape / Get-WhaleWagPoint).
     */
    function WhaleMark(props) {
      const svgRef = react.useRef(null);
      const pathRef = react.useRef(null);
      const animate = props.animate === true;
      const motionClock = props.motionClock;
      const tone = props.tone; // 'silver' | 'paper'
      const size = props.size ?? 18;
      const gradId = `dsh-uia-wg-${tone}`;

      react.useEffect(() => {
        if (!animate || typeof requestAnimationFrame !== 'function') {
          if (pathRef.current) pathRef.current.setAttribute('d', WHALE_RAW);
          return undefined;
        }
        let raf = 0;
        let lastIdx = 0;
        let inView = true;
        let docHidden = typeof document !== 'undefined' && document.hidden === true;
        let disposed = false;
        const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
        const schedule = () => {
          if (disposed || raf || !inView || docHidden) return;
          raf = requestAnimationFrame(step);
        };
        const step = (now) => {
          raf = 0;
          if (disposed || !inView || docHidden || motionClock?.instant) return;
          const start = motionClock ? (motionClock.start ?? now) + (motionClock.releaseMs ?? TAKEOVER_RELEASE_MS) : t0;
          const el = pathRef.current;
          if (el && now >= start) {
            // 2.4s full cycle (-20..+20 deg, matching 1200ms AutoReverse SineEase in WPF)
            const phase = ((now - start) % 2400) / 2400;
            const entry = getWhaleWagLutPath(phase);
            if (entry.idx !== lastIdx) {
              lastIdx = entry.idx;
              el.setAttribute('d', entry.d);
            }
          }
          schedule();
        };
        let observer = null;
        if (typeof IntersectionObserver === 'function' && svgRef.current) {
          observer = new IntersectionObserver((entries) => {
            inView = entries.some((e) => e.isIntersecting);
            if (inView) schedule();
            else if (raf) { cancelAnimationFrame(raf); raf = 0; }
          });
          observer.observe(svgRef.current);
        }
        const onVis = () => {
          docHidden = typeof document !== 'undefined' && document.hidden === true;
          if (!docHidden) schedule();
          else if (raf) { cancelAnimationFrame(raf); raf = 0; }
        };
        if (typeof document !== 'undefined' && document.addEventListener) {
          document.addEventListener('visibilitychange', onVis);
        }
        schedule();
        return () => {
          disposed = true;
          if (raf) cancelAnimationFrame(raf);
          if (observer) observer.disconnect();
          if (typeof document !== 'undefined' && document.removeEventListener) {
            document.removeEventListener('visibilitychange', onVis);
          }
        };
      }, [animate, motionClock]);

      const stops = tone === 'paper'
          ? [
            ['0%', 'rgb(26,29,34)'],
            ['26%', 'rgb(44,49,57)'],
            ['52%', 'rgb(74,82,93)'],
            ['76%', 'rgb(116,125,137)'],
            ['100%', 'rgb(158,166,176)'],
          ]
          : [
            ['0%', 'rgb(252,253,255)'],
            ['26%', 'rgb(226,232,240)'],
            ['52%', 'rgb(190,201,214)'],
            ['76%', 'rgb(146,158,173)'],
            ['100%', 'rgb(104,116,130)'],
          ];

      // ViewBox includes the full tail-wag union envelope so nothing clips or stretches.
      return h('svg', {
        ref: svgRef,
        width: size,
        height: size,
        viewBox: '144.6 9.6 25.4 20.6',
        preserveAspectRatio: 'xMidYMid meet',
        fill: 'none',
        'aria-hidden': 'true',
        style: { display: 'block', overflow: 'visible' },
      },
        h('defs', null,
          h('linearGradient', { id: gradId, x1: '0%', y1: '0%', x2: '100%', y2: '100%' },
            stops.map(([offset, color]) => h('stop', { key: offset, offset, stopColor: color })))),
        h('path', { ref: pathRef, d: WHALE_RAW, fill: `url(#${gradId})`, fillRule: 'evenodd' }));
    }

    /**
     * 1:1 desktop capsule preview rendered with the exact 172x36 geometry, vertical top-bright
     * hairline border, 3-column DSH typography, procedural IndSmoke silk mist tiles, and
     * 4-edge ambient glow driven by the chosen palette.
     */
    // Measure both fronts along one rounded perimeter so the taper continues through corners.
    function previewRibbon(canvas, from, to) {
      const ctx = canvas.getContext('2d');
      const scale = Math.min(window.devicePixelRatio || 1, 2);
      const w = canvas.width = Math.max(1, Math.round(canvas.clientWidth * scale));
      const h = canvas.height = Math.max(1, Math.round(canvas.clientHeight * scale));
      const r = Math.min(10 * scale, w / 2, h / 2);
      const length = w + h + (Math.PI - 4) * r;
      const taper = Math.min(h * .39, length * .2);
      const image = ctx.createImageData(w, h);
      const data = image.data;
      const edges = [];
      for (let y = 0; y < h; y++) {
        const v = r - Math.min(y + .5, h - y - .5);
        for (let x = 0; x < w; x++) {
          const dx = Math.abs(x + .5 - w / 2);
          const u = dx - (w / 2 - r);
          if (u <= 0 && v <= 0) continue;
          const depth = 1 - Math.hypot(Math.max(0, u), Math.max(0, v)) / r;
          if (depth < 0) continue;
          const d = u <= 0 ? dx : w / 2 - r +
            (v > 0 ? r * Math.atan2(u, v) : r * Math.PI / 2 - v);
          edges.push((y * w + x) * 4, y < h / 2 ? d : length - d, depth);
        }
      }
      const rgb = hex => [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16));
      const start = rgb(from), end = rgb(to);
      const red = rgb('#ff5d5d'), rose = rgb('#e8365d');
      const silver = [195, 225, 255], coral = [255, 161, 171];
      const smooth = x => x <= 0 ? 0 : x >= 1 ? 1 : x * x * (3 - 2 * x);
      return (ms, stopped) => {
        const progress = (ms - (stopped ? 680 : 65)) / (stopped ? 640 : 700);
        const front = (stopped ? 1 - progress : progress) * length;
        const mix = stopped ? smooth(ms / 420) : 0;
        const shine = smooth(progress * 10) * smooth((1 - progress) * 8);
        const head = stopped ? coral : silver;
        for (let i = 0; i < edges.length; i += 3) {
          const p = edges[i], gap = front - edges[i + 1], depth = edges[i + 2];
          const width = smooth(gap / taper + .28);
          const z = width ? Math.min(1, depth / width) : 1;
          const a = z < 1 ? .85 * (1 - z ** 3 * (10 + z * (6 * z - 15))) : 0;
          const glow = shine && shine * Math.exp(-((gap / taper) ** 2 + 6 * depth * depth));
          const alpha = a + glow * (1 - a);
          data[p + 3] = 255 * alpha;
          if (!data[p + 3]) continue;
          for (let c = 0; c < 3; c++) {
            const base = start[c] + (end[c] - start[c]) * z;
            const stop = red[c] + (rose[c] - red[c]) * z;
            data[p + c] = (head[c] * glow + (base + (stop - base) * mix) * a * (1 - glow)) / alpha;
          }
        }
        ctx.putImageData(image, 0, 0);
      };
    }

    function playPreview(canvas, pill, stopped, from, to) {
      if (!canvas?.getContext) canvas = null;
      if (!pill?.animate) pill = null;
      if (!canvas && !pill) return;
      const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches;
      const animations = [];
      if (pill && !reduced) {
        animations.push(pill.animate(stopped ? [
          { opacity: 1, transform: 'scale(1)' }, { opacity: 0, transform: 'scale(.96)' },
        ] : [
          { opacity: 0, transform: 'scale(.9)' }, { opacity: 1, transform: 'scale(1.012)', offset: .53 },
          { opacity: 1, transform: 'scale(1)' },
        ], { duration: stopped ? 360 : 340, delay: stopped ? 1200 : 0, fill: 'both', easing: 'ease-out' }));
      }
      let observer, frame;
      if (canvas) {
        const began = performance.now();
        const duration = stopped ? 1410 : 1035;
        let paint;
        const draw = () => {
          const ms = reduced ? (stopped ? 500 : duration) : performance.now() - began;
          paint(ms, stopped);
          if (!reduced && ms < duration) frame = requestAnimationFrame(draw);
        };
        observer = new ResizeObserver(() => {
          cancelAnimationFrame(frame);
          paint = previewRibbon(canvas, from, to);
          draw();
        });
        observer.observe(canvas);
        if (!reduced) animations.push(stopped
          ? canvas.animate([{ opacity: .72 }, { opacity: 0 }], { delay: 1200, duration: 210, fill: 'both' })
          : canvas.animate([{ opacity: .72 }, { opacity: .49 }, { opacity: .72 }],
            { delay: duration, duration: 2400, iterations: Infinity, easing: 'ease-in-out', fill: 'both' }));
      }
      return () => {
        observer?.disconnect();
        cancelAnimationFrame(frame);
        animations.forEach(animation => animation.cancel());
      };
    }

    // Preview uses the same installed-font glyph mask and 22 centerlines as SignatureInk.
    const signatureCenterlines = [[25,18,23,36,21,57,18,77],[23,18,45,20,65,24,81,34,83,45,75,57,61,66,44,73,19,78],[91,67,108,58,125,41,122,34,117,32,109,36,101,49,98,61,101,72,110,78,124,77,140,69,152,58],[144,67,162,57,177,41,175,34,170,32,161,36,154,49,151,61,154,72,163,78,177,77,193,69,208,56],[200,58,210,45,210,64,207,82,205,103],[208,75,219,60,232,45,243,38,248,43,247,53,239,63,224,71,210,74,235,72,255,59,263,54],[315,23,308,17,294,17,282,22,274,31,274,40,284,48,304,61,313,71,305,79,290,83,269,84],[323,66,343,55,360,40,357,33,352,32,344,36,334,50,333,64,337,73,348,78,362,77,379,71,390,59],[376,65,396,55,412,40,410,33,405,32,396,36,387,50,386,64,390,74,400,78,416,77,433,69,444,57],[438,85,443,63,448,39,452,16],[440,72,457,59,465,49,478,35],[451,63,460,69,469,77,480,81,492,76,504,66,513,52],[563,16,560,33,556,55,553,78,553,84],[613,10,610,31,607,52,604,72,603,83],[557,50,575,50,595,48,609,44],[663,44,656,39,648,40,640,48,632,61,628,74,631,79,642,76,654,64,661,51,661,41,658,61,660,71,669,75,680,70,695,60],[705,42,702,58,700,76,699,83],[701,68,711,52,724,44,735,45],[755,42,753,55,751,73,750,79,761,60,771,51,781,46,787,50,788,61,787,70,792,76,803,74,816,63,824,55],[820,64,837,54,848,42,847,35,842,33,835,35,827,44,822,56,821,67,824,74,835,78,850,75,864,68,876,55],[866,68,875,55,884,42,890,37,888,43,882,50,886,59,895,70,893,79,884,86,874,89,879,84,887,80,903,68,916,53],[908,70,921,53,929,41,934,36,931,44,925,51,929,59,936,70,934,78,925,85,916,89,921,83,932,78,948,66,962,52]];
    let signatureMask;
    const unit = x => Math.max(0,Math.min(1,x));
    function signatureTrace() {
      const second=(t,y)=>{
        const n=t.length,a=new Float64Array(n),b=new Float64Array(n),c=new Float64Array(n),d=new Float64Array(n);b[0]=b[n-1]=1;
        for(let i=1;i<n-1;i++){const h=t[i]-t[i-1],k=t[i+1]-t[i];a[i]=h;b[i]=2*(h+k);c[i]=k;d[i]=6*((y[i+1]-y[i])/k-(y[i]-y[i-1])/h);}
        for(let i=1;i<n;i++){const k=a[i]/b[i-1];b[i]-=k*c[i-1];d[i]-=k*d[i-1];}
        const m=new Float64Array(n);m[n-1]=d[n-1]/b[n-1];for(let i=n-2;i>=0;i--)m[i]=(d[i]-c[i]*m[i+1])/b[i];return m;
      };
      const interp=(u,i,t,y,m)=>{const h=t[i+1]-t[i],a=(t[i+1]-u)/h,b=(u-t[i])/h;return a*y[i]+b*y[i+1]+((a*a*a-a)*m[i]+(b*b*b-b)*m[i+1])*h*h/6;};
      const points=[];let start=0;
      for(const raw of signatureCenterlines){
        const n=raw.length/2,t=[0],x=[],y=[];
        for(let i=0;i<n;i++){x.push(raw[2*i]);y.push(raw[2*i+1]);if(i)t.push(t[i-1]+Math.hypot(x[i]-x[i-1],y[i]-y[i-1]));}
        const mx=second(t,x),my=second(t,y),count=Math.max(6,Math.round(t[n-1]*2)),sampled=[],arc=[0];let seg=0;
        for(let j=0;j<count;j++){const u=t[n-1]*j/(count-1);while(seg<n-2&&u>t[seg+1])seg++;const p={x:interp(u,seg,t,x,mx),y:interp(u,seg,t,y,my),t:0};if(j)arc.push(arc[j-1]+Math.hypot(p.x-sampled[j-1].x,p.y-sampled[j-1].y));sampled.push(p);}
        const len=arc[count-1],dur=Math.pow(len,.84);sampled.forEach((p,i)=>{const q=arc[i]/len;p.t=start+dur*(q*.84+.16*q*q*(3-2*q));points.push(p);});start+=dur+5.8;
      }
      const total=points[points.length-1].t;points.forEach(p=>p.t/=total);return points;
    }
    function getSignatureMask(){
      if(signatureMask!==undefined)return signatureMask;signatureMask=null;
      try{
        const w=984,h=124,cv=document.createElement('canvas');cv.width=w;cv.height=h;
        const cx=cv.getContext('2d',{willReadFrequently:true});if(!cx)return null;
        cx.font='100px "Segoe Script", "Segoe UI"';const text='DeepSeek Harness',m=cx.measureText(text);
        const bw=m.actualBoundingBoxLeft+m.actualBoundingBoxRight,bh=m.actualBoundingBoxAscent+m.actualBoundingBoxDescent,sx=953/bw,sy=104/bh;
        if(bw<800||bh<75||Math.abs(sx/sy-1)>.12||sx<.85||sx>1.15||sy<.85||sy>1.15)return null;
        cx.setTransform(sx,0,0,sy,15+m.actualBoundingBoxLeft*sx,5+m.actualBoundingBoxAscent*sy);cx.fillStyle='#fff';cx.fillText(text,0,0);
        const px=cx.getImageData(0,0,w,h).data,arrival=new Float32Array(w*h),dist=new Float32Array(w*h);dist.fill(Infinity);
        const ink=[];for(let i=0;i<w*h;i++)if(px[4*i+3])ink.push(i);
        const points=signatureTrace();
        for(const p of points){
          const x0=Math.max(0,Math.floor(p.x)-19),x1=Math.min(w-1,Math.ceil(p.x)+19),y0=Math.max(0,Math.floor(p.y)-19),y1=Math.min(h-1,Math.ceil(p.y)+19);
          for(let y=y0;y<=y1;y++)for(let x=x0;x<=x1;x++){const i=y*w+x;if(!px[4*i+3])continue;const ds=(x-p.x)**2+(y-p.y)**2;if(ds<dist[i]){dist[i]=ds;arrival[i]=p.t;}}
        }
        let holes=0,max=0;for(const i of ink){if(!Number.isFinite(dist[i])){holes++;const x=i%w,y=Math.floor(i/w);for(const p of points){const ds=(x-p.x)**2+(y-p.y)**2;if(ds<dist[i]){dist[i]=ds;arrival[i]=p.t;}}}max=Math.max(max,Math.sqrt(dist[i]));}
        if(ink.length<10000||holes>ink.length*.02||max>32)return null;
        signatureMask={w,h,px,arrival,ink};
      }catch{}return signatureMask;
    }
    // Share the shell's release and leading-shoulder progress with the whale.
    // Begin growing near the axis so the end of the slide flows into the held pose.
    const TAKEOVER_RELEASE_MS=140,TAKEOVER_FLIGHT_MS=1350,TAKEOVER_GATHER_PORTION=.30;
    const TAKEOVER_GATHER_MS=(TAKEOVER_FLIGHT_MS-TAKEOVER_RELEASE_MS)*TAKEOVER_GATHER_PORTION;
    const TAKEOVER_GROW_START_MS=TAKEOVER_RELEASE_MS+TAKEOVER_GATHER_MS-100;
    const TAKEOVER_MARK_READY_MS=880;
    const TAKEOVER_FADE_MS=680,TAKEOVER_FADE_RELEASE_MS=80,TAKEOVER_FADE_MARK_READY_MS=620;
    function previewTakeoverMarkPose(ms){
      const e=x=>{const u=unit(x);return unit(u*u*u*(10+u*(-15+6*u)));};
      const smooth=x=>{const u=unit(x);return unit(u*u*(3-2*u));};
      const center=e((ms-TAKEOVER_RELEASE_MS)/TAKEOVER_GATHER_MS);
      const growth=e((ms-TAKEOVER_GROW_START_MS)/(TAKEOVER_MARK_READY_MS-TAKEOVER_GROW_START_MS));
      return{x:-63*(1-center),y:-26*(1-center),scale:(1+3.5*growth)/4.5,
        text:1-smooth((ms-55)/165),logo:smooth((ms-740)/280)};
    }
    function previewTakeoverFadePose(ms){
      const e=x=>{const u=unit(x);return unit(u*u*u*(10+u*(-15+6*u)));};
      const smooth=x=>{const u=unit(x);return unit(u*u*(3-2*u));};
      const glide=e((ms-80)/220),grow=e((ms-240)/380),shellOut=e((ms-60)/280);
      const botIn=e((ms-260)/300),botRow=smooth((ms-360)/320);
      return{
        x:-63*(1-glide),y:-26*(1-glide),scale:(1+3.5*grow)/4.5,
        text:1-smooth(ms/160),textX:smooth(ms/160)*5,
        shell:1-shellOut,shellSx:1-.10*shellOut,shellSy:1-.06*shellOut,shellY:3*shellOut,
        mist:1-e((ms-60)/190),
        logo:smooth((ms-500)/180),
        botOp:botIn,botY:(1-botIn)*6,botS:.94+.06*botIn,
        botRowOp:botRow,botRowY:(1-botRow)*2,
      };
    }
    const BRAND_SIGNATURE_SPECS={
      gabriola:{durationMs:1450,reveal:'calligraphy',font:'18.5px "Gabriola", "Georgia", serif',tracking:0},
      'palatino-italic':{durationMs:780,reveal:'veil',font:'italic 13.5px "Palatino Linotype", "Book Antiqua", "Georgia", serif',tracking:.4},
      'minimal-sans':{durationMs:650,reveal:'glint',font:'300 11.5px "Segoe UI Variable Display", "Segoe UI", system-ui, sans-serif',tracking:1.15},
      'segoe-script':{durationMs:1780,reveal:'mask',font:'12.5px "Segoe Script", "Segoe UI"',tracking:0},
    };
    const easeQuint=x=>{const u=unit(x);return unit(u*u*u*(10+u*(-15+6*u)));};
    function SignaturePreview({inverse,clock,fontId}){
      const activeFont=Object.hasOwn(BRAND_SIGNATURE_SPECS,fontId)?fontId:'gabriola';
      const ref=react.useRef(null),origin=react.useRef(null),clockRef=react.useRef(clock),fontRef=react.useRef(activeFont),effect=react.useLayoutEffect??react.useEffect;
      effect(()=>{
        const cv=ref.current;if(!cv?.getContext)return undefined;const dpr=Math.min(window.devicePixelRatio||1,3),w=136,h=19;
        cv.width=Math.round(w*dpr);cv.height=Math.round(h*dpr);const out=cv.getContext('2d');if(!out)return undefined;
        const mountedAt=performance.now();
        if(clockRef.current!==clock){clockRef.current=clock;fontRef.current=activeFont;origin.current=null;}
        else if(fontRef.current!==activeFont){fontRef.current=activeFont;origin.current=clock.start===null?null:mountedAt;}
        const spec=BRAND_SIGNATURE_SPECS[activeFont],isMask=spec.reveal==='mask';
        const reduced=window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches;
        const rgb=inverse?[44,54,68]:[222,232,244];
        const mask=isMask?getSignatureMask():null;let buffer,im,bx,leftX=0,drawnW=w;
        if(isMask&&mask){buffer=document.createElement('canvas');buffer.width=mask.w;buffer.height=mask.h;bx=buffer.getContext('2d');im=bx.createImageData(mask.w,mask.h);}
        else if(!isMask){
          buffer=document.createElement('canvas');buffer.width=cv.width;buffer.height=cv.height;bx=buffer.getContext('2d');
          if(bx){
            bx.setTransform(cv.width/w,0,0,cv.height/h,0,0);bx.font=spec.font;bx.fillStyle='rgba('+rgb.join(',')+',.90)';bx.textBaseline='alphabetic';
            const label='DeepSeek Harness',m=bx.measureText(label);
            const bh=Math.max(1,(m.actualBoundingBoxAscent||8)+(m.actualBoundingBoxDescent||2));
            if(spec.tracking>0){
              let totalW=0;const widths=[];
              for(let i=0;i<label.length;i++){const cw=bx.measureText(label[i]).width;widths.push(cw);totalW+=cw+(i<label.length-1?spec.tracking:0);}
              const s=Math.min(1,(w-4)/Math.max(1,totalW),(h-2)/bh);
              drawnW=totalW*s;leftX=(w-drawnW)/2;
              bx.translate(w/2,h/2);bx.scale(s,s);
              let x=-totalW/2;const y=((m.actualBoundingBoxAscent||8)-(m.actualBoundingBoxDescent||2))/2;
              for(let i=0;i<label.length;i++){bx.fillText(label[i],x,y);x+=widths[i]+spec.tracking;}
            }else{
              const bw=Math.max(1,(m.actualBoundingBoxLeft||0)+(m.actualBoundingBoxRight||100));
              const s=Math.min(1,(w-4)/bw,(h-2)/bh);
              drawnW=bw*s;leftX=(w-drawnW)/2;
              bx.translate(w/2,h/2);bx.scale(s,s);
              bx.fillText(label,((m.actualBoundingBoxLeft||0)-(m.actualBoundingBoxRight||bw))/2,((m.actualBoundingBoxAscent||8)-(m.actualBoundingBoxDescent||2))/2);
            }
          }
        }
        let raf=0,last=-1;
        const frame=now=>{
          const instant=reduced||clock.instant===true;
          // Wait for the actual first shell frame. A cold mist/font cache cannot
          // advance the mark's or signature's clock before the shell is visible.
          const isDroplet=clock?.motion==='droplet';
          const readyMs=isDroplet?TAKEOVER_MARK_READY_MS:TAKEOVER_FADE_MARK_READY_MS;
          const poseFn=isDroplet?previewTakeoverMarkPose:previewTakeoverFadePose;
          if(origin.current===null){
            if(!instant&&clock.start===null){if(cv.style)cv.style.opacity='0';raf=requestAnimationFrame(frame);return;}
            origin.current=Math.max(mountedAt,(clock.start??now)+readyMs);
          }
          const p=instant?1:unit((now-origin.current)/spec.durationMs),step=Math.round(p*120);
          const op=instant?1:(clock.start===null?0:poseFn(Math.max(0,now-clock.start)).logo);
          if(cv.style)cv.style.opacity=String(op);
          if(step!==last){
            out.setTransform(cv.width/w,0,0,cv.height/h,0,0);out.clearRect(0,0,w,h);
            out.globalCompositeOperation='source-over';out.globalAlpha=1;
            if(isMask){
              if(p>0&&mask){for(const i of mask.ink){const q=i*4;im.data[q]=rgb[0];im.data[q+1]=rgb[1];im.data[q+2]=rgb[2];im.data[q+3]=Math.round(mask.px[q+3]*229/255*(step>=120?1:unit((step/120-mask.arrival[i])*70+.30)));}bx.putImageData(im,0,0);out.drawImage(buffer,(w-123)/2,(h-15.5)/2,123,15.5);}
              else if(p>0){out.fillStyle='rgba('+rgb.join(',')+',.90)';out.font='12.5px "Segoe Script","Segoe UI"';out.textAlign='center';out.textBaseline='top';out.fillText('DeepSeek Harness',w/2,(h-15.5)/2);}
            }else if(p>0&&buffer){
              const q=step>=120?1:step/120;
              if(spec.reveal==='calligraphy'){
                out.globalAlpha=Math.min(1,q*4.5);out.drawImage(buffer,0,0,w,h);
                if(q<1){
                  const edge=q*1.18,tail=edge-.18;
                  const g=out.createLinearGradient(leftX+drawnW*tail,0,leftX+drawnW*edge,0);
                  g.addColorStop(0,'#000');g.addColorStop(1,'rgba(0,0,0,0)');
                  out.globalCompositeOperation='destination-in';out.globalAlpha=1;out.fillStyle=g;out.fillRect(0,0,w,h);
                  out.globalCompositeOperation='source-over';
                }
              }else if(spec.reveal==='veil'){
                const e=easeQuint(q);
                out.save();out.globalAlpha=e;out.translate(w/2,h/2+(1-e)*2.5);out.scale(1+.035*(1-e),1);
                out.drawImage(buffer,-w/2,-h/2,w,h);out.restore();
              }else{
                const e=easeQuint(q);
                out.globalAlpha=.15+.85*e;out.drawImage(buffer,0,(1-e)*1.5,w,h);
                if(q<1){
                  const edge=e*1.24,tail=edge-.24;
                  const g=out.createLinearGradient(leftX+drawnW*tail,0,leftX+drawnW*edge,0);
                  g.addColorStop(0,'#000');g.addColorStop(.55,'rgba(0,0,0,.28)');g.addColorStop(1,'rgba(0,0,0,0)');
                  out.globalCompositeOperation='destination-in';out.globalAlpha=1;out.fillStyle=g;out.fillRect(0,0,w,h);
                  out.globalCompositeOperation='source-over';
                }
              }
              out.globalAlpha=1;
            }
            last=step;
          }
          if(!instant&&(clock.start===null||p<1||op<1))raf=requestAnimationFrame(frame);
        };frame(performance.now());return()=>{if(raf)cancelAnimationFrame(raf);out.clearRect(0,0,w,h);};
      },[inverse,clock,activeFont]);
      return h('canvas',{ref,className:'dsh-uia-tk-signature','aria-label':'DeepSeek Harness'});
    }

    // Preview geometry mirrors worker/assets/silk-motion.cs CapsuleFlight. Parameters stay
    // physical-DIP relative, with the same directional release, world-angle support, approach
    // lip and exact endpoint. This is only the in-page visual; no operation/handoff authority.
    function makePreviewCapsuleFlight(from,to,screen,back=false,scale=1/1.7){
      const clamp=(x,lo=0,hi=1)=>Math.min(hi,Math.max(lo,x)),mix=(a,b,t)=>a+(b-a)*t;
      const ease=x=>{const u=clamp(x);return u*u*u*(10+u*(-15+6*u));};
      const easeVelocity=(u,start,duration)=>{const p=clamp((u-start)/duration);return 30*p*p*(1-p)*(1-p)/duration;};
      const release=back?0:TAKEOVER_RELEASE_MS,total=back?1450:TAKEOVER_FLIGHT_MS,settle=back?total-180:total;
      const travelFinish=.86,spreadStart=.735;
      const a={x:from.x+from.w*.5,y:from.y+from.h*.5},d={x:to.x+to.w*.5,y:to.y+to.h*.5};
      const dx=d.x-a.x,dy=d.y-a.y,span=Math.hypot(dx,dy);
      const margin=Math.min(90*scale,screen.w*.06);
      let min=screen.x+margin,max=screen.x+screen.w-margin;
      if(min>max)min=max=screen.x+screen.w*.5;
      let b,c;
      if(Math.abs(dy)<120*scale||span<180*scale){
        b={x:a.x+dx*.31,y:a.y+dy*.31};c={x:d.x-dx*.31,y:d.y-dy*.31};
      }else if(Math.abs(dx)>=240*scale){
        const lead=Math.min(Math.abs(dx)*.46,210*scale),dir=Math.sign(dx);
        b={x:clamp(a.x+dir*lead,min,max),y:a.y+dy*.08};
        c={x:clamp(d.x-dir*lead,min,max),y:d.y-dy*.08};
      }else{
        const arch=Math.min(165*scale,span*.22)*(Math.abs(dx)>24*scale?Math.sign(back?-dx:dx):1);
        b={x:clamp(a.x+arch*(back?.92:1),min,max),y:a.y+dy*.1};
        c={x:clamp(d.x+arch*(back?1:.92),min,max),y:d.y-dy*.1};
      }
      const dep={x:b.x-a.x,y:b.y-a.y},arr={x:d.x-c.x,y:d.y-c.y};
      const depLen=Math.hypot(dep.x,dep.y),arrLen=Math.hypot(arr.x,arr.y);
      const launch=depLen>1e-6?{x:dep.x/depLen,y:dep.y/depLen}:{x:0,y:dy>=0?1:-1};
      const directionStrength=ease(span/(1.2*Math.max(from.h,to.h)));
      const departureSide=clamp(launch.x,-1,1)*directionStrength,arrivalSide=arrLen>1e-6?clamp(arr.x/arrLen,-1,1)*directionStrength:0;
      const sa=Math.max(0,(from.w-from.h)*.5);
      const free=Math.abs(launch.x)<1e-6?sa:(launch.x>0?screen.x+screen.w-a.x:a.x-screen.x)/Math.abs(launch.x);
      const launchReach=Math.max(0,Math.min(Math.min(sa*.72,Math.max(0,free-from.h*.65)),span*.27))*Math.abs(departureSide);
      const iw=Math.max(0,Math.min(from.x+from.w,to.x+to.w)-Math.max(from.x,to.x));
      const ih=Math.max(0,Math.min(from.y+from.h,to.y+to.h)-Math.max(from.y,to.y));
      const overlap=span<Math.max(from.h,to.h)||iw*ih>=.33*Math.min(from.w*from.h,to.w*to.h);
      const contactAxis=overlap?0:Math.abs(dy)>=Math.max(1e-6,Math.abs(dx)*.18)?(dy>=0?2:-2):(dx>=0?1:-1);
      const bounds=pts=>{
        let minX=Infinity,minY=Infinity,maxX=-Infinity,maxY=-Infinity;
        for(const p of pts){minX=Math.min(minX,p.x);minY=Math.min(minY,p.y);maxX=Math.max(maxX,p.x);maxY=Math.max(maxY,p.y);}
        return{x:minX,y:minY,w:maxX-minX,h:maxY-minY};
      };
      const cross=(o,p,q)=>(p.x-o.x)*(q.y-o.y)-(p.y-o.y)*(q.x-o.x);
      const hull=pts=>{
        pts.sort((p,q)=>p.x-q.x||p.y-q.y);const lo=[],hi=[];
        for(const p of pts){while(lo.length>=2&&cross(lo[lo.length-2],lo[lo.length-1],p)<=1e-9)lo.pop();lo.push(p);}
        for(let j=pts.length-1;j>=0;j--){const p=pts[j];while(hi.length>=2&&cross(hi[hi.length-2],hi[hi.length-1],p)<=1e-9)hi.pop();hi.push(p);}
        lo.pop();hi.pop();return lo.concat(hi);
      };
      const sample=ms=>{
        const u=clamp((ms-release)/(settle-release)),bottom=back?1-ease(u):ease(u);
        if(u<=0)return{rect:{...from},radius:from.h*.5,bottom};
        if(u>=1)return{rect:{...to},radius:to.h*.5,bottom};
        const delayLeft=Math.max(0,departureSide),delayRight=Math.max(0,-departureSide);
        const gather=ease(u/.33),gLeft=ease((u-.032*delayLeft)/(TAKEOVER_GATHER_PORTION+.045*delayLeft));
        const gRight=ease((u-.032*delayRight)/(TAKEOVER_GATHER_PORTION+.045*delayRight));
        const leadGather=ease(u/TAKEOVER_GATHER_PORTION);
        const dropBias=1-ease((u-.23)/.42),bias=launchReach*leadGather*dropBias;
        const biasVelocity=launchReach*(easeVelocity(u,0,TAKEOVER_GATHER_PORTION)*dropBias-leadGather*easeVelocity(u,.23,.42));
        const travelU=clamp(u/travelFinish),travel=ease(travelU),v=1-travel;
        const center={x:a.x*v*v*v+3*b.x*v*v*travel+3*c.x*v*travel*travel+d.x*travel*travel*travel+launch.x*bias,
          y:a.y*v*v*v+3*b.y*v*v*travel+3*c.y*v*travel*travel+d.y*travel*travel*travel+launch.y*bias};
        const tx=3*((b.x-a.x)*v*v+2*(c.x-b.x)*v*travel+(d.x-c.x)*travel*travel);
        const ty=3*((b.y-a.y)*v*v+2*(c.y-b.y)*v*travel+(d.y-c.y)*travel*travel);
        // Velocity includes the signed source-shoulder advance and subsequent relaxation.
        const vx=tx*easeVelocity(u,0,travelFinish)+launch.x*biasVelocity,vy=ty*easeVelocity(u,0,travelFinish)+launch.y*biasVelocity;
        const vLen=Math.hypot(vx,vy);
        let hx=vLen>1e-6?vx:tx,hy=vLen>1e-6?vy:ty;
        if(Math.hypot(hx,hy)<1e-6){hx=dx;hy=dy;}
        let phi=Math.atan2(hy,hx);
        const landingPitch=ease((u-.69)/.26),flat=arrivalSide<0?Math.PI:0;
        phi+=Math.atan2(Math.sin(flat-phi),Math.cos(flat-phi))*landingPitch;
        const cs=Math.cos(phi),sn=Math.sin(phi),speed=clamp(vLen/((settle-release)/1000*1100*scale));
        const land=ease((u-.75)/.25);
        const leftStart=spreadStart+.035*Math.max(0,arrivalSide),rightStart=spreadStart+.035*Math.max(0,-arrivalSide);
        const lLeft=ease((u-leftStart)/(1-leftStart)),lRight=ease((u-rightStart)/(1-rightStart));
        const ra=from.h*.5,rb=to.h*.5,sb=Math.max(0,to.w*.5-rb);
        const le=sa*(1-gLeft)+sb*lLeft,re=sa*(1-gRight)+sb*lRight;
        const rad=(31.9+1.5*Math.sin(Math.PI*u)**2)*scale,ex=rad*(1+.29*speed),ey=rad*(.97-.13*speed);
        const impact=Math.sin(Math.PI*clamp((u-.78)/.22))**2,pts=[];
        for(let i=0;i<128;i++){
          // Align world-angle samples before blending; left/reversed travel cannot
          // collapse opposite points against a rotating local index.
          const world=2*Math.PI*i/128,q=world-phi,co=Math.cos(q),si=Math.sin(q),tail=.5*(1-co);
          const wc=Math.cos(world),ws=Math.sin(world);
          const x=ex*(co-.19*tail**3*speed+.055*(1-co*co));
          const y=ey*si*(1+.24*co*speed);
          const xx=mix(mix(ra*wc,x*cs-y*sn,gather),rb*wc,land)*(1+.070*impact);
          const yy=mix(mix(ra*ws,x*sn+y*cs,gather),rb*ws,land)*(1-.055*impact);
          pts.push({x:center.x+xx+re,y:center.y+yy},{x:center.x+xx-le,y:center.y+yy});
        }
        const outline=hull(pts),rect=bounds(outline),lock=ease((u-.72)/(.80-.72));
        let shiftX=0,shiftY=0;
        if(contactAxis===2)shiftY=(to.y+to.h-rect.y-rect.h)*lock;
        else if(contactAxis===-2)shiftY=(to.y-rect.y)*lock;
        // Nearly horizontal routes lock the midpoint, not a fictitious far-side lip;
        // already overlapping routes do not invent any contact translation.
        else if(Math.abs(contactAxis)===1)shiftX=(d.x-(rect.x+(rect.x+rect.w))*.5)*lock;
        if(shiftX||shiftY){for(const p of outline){p.x+=shiftX;p.y+=shiftY;}rect.x+=shiftX;rect.y+=shiftY;}
        return{rect,outline,bottom};
      };
      return{total,settle,release,sample};
    }

    function CapsulePreview(props) {
      const theme = props.theme;
      const styleId = props.styleId;
      const ringOn = props.ringOn !== false;
      const pillOn = props.pillOn !== false;
      const mistOn = props.mistOn;
      const showBrandSignature = props.showBrandSignature === true;
      const brandSignatureFont = Object.hasOwn(BRAND_SIGNATURE_SPECS, props.brandSignatureFont) ? props.brandSignatureFont : 'gabriola';
      const takeoverMotion = props.takeoverMotion === 'droplet' ? 'droplet' : 'fade';
      const isDroplet = takeoverMotion === 'droplet';
      const [preview, setPreview] = react.useState({ mode: 'acting', paused: false, replay: 0 });
      const mode = preview.mode;
      const takeover = mode === 'takeover';
      const ended = mode === 'stopped';
      const tkPaused = preview.paused === true;
      const canvas = react.useRef(null);
      const pill = react.useRef(null);
      const tkCanvas = react.useRef(null);
      const tkApp = react.useRef(null);
      const tkWhale = react.useRef(null);
      const tkEpoch = react.useRef({
        replay: -1, motion: takeoverMotion,
        releaseMs: isDroplet ? TAKEOVER_RELEASE_MS : TAKEOVER_FADE_RELEASE_MS,
        start: null, locked: false, landed: false, instant: false,
      });
      if (takeover && (tkEpoch.current.replay !== preview.replay || tkEpoch.current.motion !== takeoverMotion)) tkEpoch.current = {
        replay: preview.replay, motion: takeoverMotion,
        releaseMs: isDroplet ? TAKEOVER_RELEASE_MS : TAKEOVER_FADE_RELEASE_MS,
        start: null, locked: false, landed: false, instant: false,
      };
      const from = theme?.ringFrom ?? '#2A2E34';
      const to = theme?.ringTo ?? '#000000';
      const usePreviewEffect = react.useLayoutEffect ?? react.useEffect;
      usePreviewEffect(() => playPreview(canvas.current, pill.current, ended, from, to),
        [mode, preview.replay, ringOn, pillOn, from, to]);
      const inverse = styleId === 'inverse';

      usePreviewEffect(() => {
        const cv=tkCanvas.current,app=tkApp.current,whale=tkWhale.current,clock=tkEpoch.current;
        if(!takeover||!pillOn)return undefined;
        const row=app?.querySelector?.('.dsh-uia-tk-row')??null;
        const clearBotStyles=()=>{
          if(app?.style){app.style.opacity='';app.style.transform='';}
          if(row?.style){row.style.opacity='';row.style.transform='';}
        };
        const poseFn=isDroplet?previewTakeoverMarkPose:previewTakeoverFadePose;
        const readyMs=isDroplet?TAKEOVER_MARK_READY_MS:TAKEOVER_FADE_MARK_READY_MS;
        const applyMark=ms=>{
          const p=poseFn(ms);
          if(whale?.style)whale.style.transform='translate('+p.x+'px,'+p.y+'px) scale('+p.scale+')';
          return p;
        };
        const landed=()=>{clearBotStyles();clock.landed=true;applyMark(readyMs);if(app?.dataset)app.dataset.landed='true';};
        const instant=()=>{clock.instant=true;clock.start??=performance.now();clock.locked=true;landed();};
        const reduced=window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches;
        if(reduced||!cv?.getContext){instant();return undefined;}
        const ctx=cv.getContext('2d');if(!ctx){instant();return undefined;}
        // Repainting a theme/mist while held does not create another flight.
        if(clock.landed||clock.locked){ctx.clearRect(0,0,cv.width,cv.height);landed();return undefined;}
        if(app?.dataset)delete app.dataset.landed;
        const dpr=Math.min(window.devicePixelRatio||1,2),W=260,H=168;
        cv.width=W*dpr;cv.height=H*dpr;
        const mix=(a,b,t)=>a+(b-a)*t;
        const flight=isDroplet?makePreviewCapsuleFlight(
          {x:44,y:0,w:172,h:36},{x:50,y:136,w:160,h:32},{x:0,y:0,w:260,h:168}):null;
        const total=isDroplet?flight.total:TAKEOVER_FADE_MS,shape=isDroplet?flight.sample:null;
        const tone=mistToneOf(inverse,false);
        // Only droplet mode runs per-frame IndSmoke compositing; fade mode uses pure 2D glass gradients.
        const white=[255,255,255],TW=256,TH=20,MW=160,MH=32;
        const far=isDroplet?bakeSilkMist(TW,TH,7309,4,2,4,.26,.30,.20,.12,1.9,.14,1.15,1,1.8,.16,white,true):null;
        const near=isDroplet?bakeSilkMist(TW,TH,4421,6,2.6,4,.34,.38,.30,.32,1.7,.22,1.22,1,1.9,.06,white,true):null;
        const nearB=isDroplet?bakeSilkMist(TW,TH,9157,5,2.4,4,.32,.36,.26,.28,1.7,.20,1.22,1,1.9,.06,white,true):null;
        const mat=isDroplet?document.createElement('canvas'):null;
        if(mat){mat.width=MW;mat.height=MH;}
        const mx=mat?mat.getContext('2d'):null,im=mx?mx.createImageData(MW,MH):null;
        const lateralLut=isDroplet?new Float32Array(MW):null;
        if(lateralLut){for(let x=0;x<MW;x++){const u=(x+.5)/MW,d=Math.min(u,1-u);lateralLut[x]=d<.06?mix(0,28,d/.06)/255:d<.14?mix(28,132,(d-.06)/.08)/255:d<.24?mix(132,255,(d-.14)/.1)/255:1;}}
        const field=(f,u,y)=>{
          if(!f?.length)return 0;const x=(u-Math.floor(u))*TW-.5,fy=Math.max(0,Math.min(TH-1,y));
          const i=Math.floor(x),j=Math.floor(fy),i0=(i+TW)%TW,i1=(i+1+TW)%TW,j1=Math.min(j+1,TH-1);
          return mix(mix(f[(j*TW+i0)*4+3],f[(j*TW+i1)*4+3],x-i),mix(f[(j1*TW+i0)*4+3],f[(j1*TW+i1)*4+3],x-i),fy-j)/255;
        };
        const material=(ms,bottom,mistAmt)=>{
          const t=ms/1000,opacity=mistAmt===undefined?mix(mistOn?1:0,1,bottom):mistAmt,fo=mix(tone.farOp,inverse?.24:.36,bottom)*opacity;
          const no=mix(tone.nearOp,inverse?.34:.26,bottom)*opacity*mix(.46,1,.5+.5*Math.sin(t/11*Math.PI*2));
          const nbo=mix(tone.nearBOp,inverse?.28:.22,bottom)*opacity*mix(.46,1,.5+.5*Math.sin((t+5.5)/11*Math.PI*2));
          const ro=mix(tone.rimOp,inverse?.20:.28,bottom)*opacity*(.9+.1*Math.sin(t*1.3));
          const top=inverse?[255,255,255,252]:[11,13,16,248],end=inverse?[233,237,242,245]:[11,13,16,236],dest=inverse?[235,239,245,246]:[14,17,22,239];
          const buoy=Math.sin(t/9.5*Math.PI*2)*.55,buoyB=Math.sin(t/12.5*Math.PI*2)*.45;
          for(let y=0;y<MH;y++){
            const sy=(y+.5)/MH,base=top.map((v,i)=>mix(mix(v,end[i],sy),mix(v,dest[i],sy),bottom)),fy=y-MH+TH;
            for(let x=0;x<MW;x++){
              let [r,g,bl,al]=base;
              if(fy>=0&&opacity>.001){
                const lat=lateralLut[x],rx=2*(x+.5)/MW-1,dy=(MH-.5-y)/6.2,di=Math.hypot(rx,dy);
                let q=(di<.38?mix(.72,.30,di/.38):di<.75?mix(.30,.08,(di-.38)/.37):di<1?mix(.08,0,(di-.75)/.25):0)*ro*lat;
                r=mix(r,tone.rim[0],q);g=mix(g,tone.rim[1],q);bl=mix(bl,tone.rim[2],q);
                q=field(far,(x+.5)/224+t/43,fy)*fo*lat;r=mix(r,tone.far[0],q);g=mix(g,tone.far[1],q);bl=mix(bl,tone.far[2],q);
                q=field(near,(x+.5)/154+t/19,fy+buoy)*no*lat;r=mix(r,tone.near[0],q);g=mix(g,tone.near[1],q);bl=mix(bl,tone.near[2],q);
                q=field(nearB,(x+.5)/188+t/29,fy+buoyB)*nbo*lat;r=mix(r,tone.near[0],q);g=mix(g,tone.near[1],q);bl=mix(bl,tone.near[2],q);
              }
              const i=(y*MW+x)*4;im.data[i]=r;im.data[i+1]=g;im.data[i+2]=bl;im.data[i+3]=al;
            }
          }
          mx.putImageData(im,0,0);return mat;
        };
        let raf=0;
        const draw=now=>{
          // The shape, position and scale share the very same elapsed frame.
          clock.start??=now;
          const ms=Math.max(0,Math.min(total,now-clock.start)),mark=applyMark(ms);
          ctx.setTransform(dpr,0,0,dpr,0,0);ctx.clearRect(0,0,W,H);
          if(clock.locked){landed();return;}
          if(isDroplet){
            const f=shape(ms),r=f.rect;ctx.save();ctx.beginPath();
            if(f.outline){ctx.moveTo(f.outline[0].x,f.outline[0].y);for(const p of f.outline.slice(1))ctx.lineTo(p.x,p.y);ctx.closePath();}
            else if(ctx.roundRect)ctx.roundRect(r.x,r.y,r.w,r.h,f.radius);
            else{ctx.moveTo(r.x+f.radius,r.y);ctx.arcTo(r.x+r.w,r.y,r.x+r.w,r.y+r.h,f.radius);ctx.arcTo(r.x+r.w,r.y+r.h,r.x,r.y+r.h,f.radius);ctx.arcTo(r.x,r.y+r.h,r.x,r.y,f.radius);ctx.arcTo(r.x,r.y,r.x+r.w,r.y,f.radius);ctx.closePath();}
            ctx.clip();ctx.drawImage(material(ms,f.bottom),r.x,r.y,r.w,r.h);
            const edge=ctx.createLinearGradient(0,r.y,0,r.y+r.h);
            edge.addColorStop(0,inverse?'rgba(0,0,0,.173)':'rgba(235,242,252,.212)');edge.addColorStop(1,inverse?'rgba(0,0,0,.039)':'rgba(235,242,252,.039)');
            ctx.strokeStyle=edge;ctx.lineWidth=2;ctx.stroke();ctx.restore();
            if(mark.text>0){
              const alpha=mark.text;ctx.font='700 13px "Microsoft YaHei UI",system-ui,sans-serif';
              ctx.fillStyle=inverse?'rgba(8,9,11,'+alpha+')':'rgba(242,245,250,'+alpha+')';ctx.textAlign='left';ctx.textBaseline='middle';ctx.fillText('DSH',85,18.5);
              ctx.font='400 13px "Microsoft YaHei UI",system-ui,sans-serif';ctx.textAlign='right';ctx.globalAlpha=.74;ctx.fillText('正在操控电脑',202,18.5);ctx.globalAlpha=1;
            }
          }else{
            if(mark.shell>.004){
              const w=172*mark.shellSx,h=36*mark.shellSy,x=44+(172-w)*.5,y=mark.shellY+(36-h)*.5,rad=h*.5;
              ctx.save();ctx.globalAlpha=mark.shell;ctx.beginPath();
              if(ctx.roundRect)ctx.roundRect(x,y,w,h,rad);
              else{ctx.moveTo(x+rad,y);ctx.arcTo(x+w,y,x+w,y+h,rad);ctx.arcTo(x+w,y+h,x,y+h,rad);ctx.arcTo(x,y+h,x,y,rad);ctx.arcTo(x,y,x+w,y,rad);ctx.closePath();}
              ctx.clip();
              const glass=ctx.createLinearGradient(0,y,0,y+h);
              if(inverse){glass.addColorStop(0,'rgba(255,255,255,.99)');glass.addColorStop(1,'rgba(233,237,242,.96)');}
              else{glass.addColorStop(0,'rgba(11,13,16,.975)');glass.addColorStop(1,'rgba(11,13,16,.925)');}
              ctx.fillStyle=glass;ctx.fillRect(x,y,w,h);
              if(mistOn&&mark.mist>.004){
                const [rr,rg,rb]=tone.rim,ra=(tone.rimOp*mark.mist*.65).toFixed(3);
                const rgd=ctx.createRadialGradient(x+w*.5,y+h,0,x+w*.5,y+h,w*.5);
                rgd.addColorStop(0,`rgba(${rr},${rg},${rb},${ra})`);
                rgd.addColorStop(.55,`rgba(${rr},${rg},${rb},${(tone.rimOp*mark.mist*.22).toFixed(3)})`);
                rgd.addColorStop(1,`rgba(${rr},${rg},${rb},0)`);
                ctx.fillStyle=rgd;ctx.fillRect(x,y+h*.3,w,h*.7);
              }
              const edge=ctx.createLinearGradient(0,y,0,y+h);
              edge.addColorStop(0,inverse?'rgba(0,0,0,.173)':'rgba(235,242,252,.212)');edge.addColorStop(1,inverse?'rgba(0,0,0,.039)':'rgba(235,242,252,.039)');
              ctx.strokeStyle=edge;ctx.lineWidth=2;ctx.stroke();ctx.restore();
            }
            if(mark.text>.004){
              const alpha=mark.text;ctx.font='700 13px "Microsoft YaHei UI",system-ui,sans-serif';
              ctx.fillStyle=inverse?'rgba(8,9,11,'+alpha+')':'rgba(242,245,250,'+alpha+')';ctx.textAlign='left';ctx.textBaseline='middle';ctx.fillText('DSH',85+mark.textX,18.5);
              ctx.font='400 13px "Microsoft YaHei UI",system-ui,sans-serif';ctx.textAlign='right';ctx.globalAlpha=.74;ctx.fillText('正在操控电脑',202+mark.textX,18.5);ctx.globalAlpha=1;
            }
            if(app?.style){app.style.opacity=String(mark.botOp);app.style.transform='translateY('+mark.botY.toFixed(2)+'px) scale('+mark.botS.toFixed(4)+')';}
            if(row?.style){row.style.opacity=String(mark.botRowOp);row.style.transform='translateY('+mark.botRowY.toFixed(2)+'px)';}
          }
          if(ms>=total)clock.locked=true;raf=requestAnimationFrame(draw);
        };
        // First actual frame is t=0 even if texture preparation was slow. Appearance
        // refreshes reuse the existing replay clock, so they cannot restart the whale.
        if(clock.start===null)raf=requestAnimationFrame(draw);else draw(performance.now());
        return()=>{if(raf)cancelAnimationFrame(raf);ctx.clearRect(0,0,W,H);clearBotStyles();if(app?.dataset)delete app.dataset.landed;};
      }, [takeover, preview.replay, takeoverMotion, pillOn, inverse, mistOn]);

      const lastTakeoverHint = react.useRef(props.takeoverHint ?? 0);
      react.useEffect(() => {
        const hint = props.takeoverHint ?? 0;
        if (hint === lastTakeoverHint.current) return;
        lastTakeoverHint.current = hint;
        setPreview((p) => (p.mode === 'takeover' ? p : { ...p, mode: 'takeover', paused: false, replay: p.replay + 1 }));
      }, [props.takeoverHint]);

      const renderToneSheet = (isEnded, active) => {
        const mp = mistToneOf(inverse, isEnded);
        const farUrl = bakeSilkMist(256, 44, 7309, 4.0, 2.0, 4, 0.26, 0.30, 0.20, 0.12, 1.9, 0.14, 1.15, 1.00, 1.80, 0.16, mp.far);
        const nearUrl = bakeSilkMist(256, 44, 4421, 6.0, 2.6, 4, 0.34, 0.38, 0.30, 0.32, 1.7, 0.22, 1.22, 1.00, 1.90, 0.06, mp.near);
        const nearBUrl = bakeSilkMist(256, 44, 9157, 5.0, 2.4, 4, 0.32, 0.36, 0.26, 0.28, 1.7, 0.20, 1.20, 1.00, 1.88, 0.06, mp.near);
        const [rr, rg, rb] = mp.rim;
        const causticBg = `radial-gradient(50% 100% at 50% 100%, rgba(${rr},${rg},${rb},${(mp.rimOp * 0.72).toFixed(3)}) 0%, rgba(${rr},${rg},${rb},${(mp.rimOp * 0.30).toFixed(3)}) 38%, rgba(${rr},${rg},${rb},${(mp.rimOp * 0.08).toFixed(3)}) 75%, rgba(${rr},${rg},${rb},0) 100%)`;
        return h('div', { className: 'dsh-uia-pill-tone', 'data-active': active ? 'true' : undefined },
          h('div', { className: 'dsh-uia-pill-caustic', style: { background: causticBg } }),
          farUrl === '' ? null : h('div', {
            className: 'dsh-uia-pill-far',
            style: { opacity: mp.farOp, backgroundImage: `url(${farUrl})` },
          }),
          nearUrl === '' ? null : h('div', { className: 'dsh-uia-pill-near-wrap' },
            h('div', { className: 'dsh-uia-pill-near-breath' },
              h('div', {
                className: 'dsh-uia-pill-near',
                style: { opacity: mp.nearOp, backgroundImage: `url(${nearUrl})` },
              }))),
          nearBUrl === '' ? null : h('div', { className: 'dsh-uia-pill-nearb-wrap' },
            h('div', { className: 'dsh-uia-pill-nearb-breath' },
              h('div', {
                className: 'dsh-uia-pill-nearb',
                style: { opacity: mp.nearBOp, backgroundImage: `url(${nearBUrl})` },
              }))));
      };

      const hairline = inverse
        ? 'linear-gradient(180deg, rgba(0,0,0,.17), rgba(0,0,0,.04))'
        : 'linear-gradient(180deg, rgba(255,255,255,.22), rgba(255,255,255,.04))';
      const shellBg = inverse
        ? 'linear-gradient(180deg, rgba(255,255,255,.99), rgba(233,237,242,.96))'
        : 'linear-gradient(180deg, rgba(11,13,16,.975), rgba(11,13,16,.925))';
      const fg = inverse ? 'rgb(8,9,11)' : 'rgb(242,245,250)';
      const pillBloom = ended
        ? (inverse ? '0 0 22px rgba(235,96,100,.24)' : '0 0 24px rgba(255,95,99,.40)')
        : (inverse ? '0 4px 20px rgba(15,23,36,.10), 0 0 22px rgba(214,220,228,.45)' : '0 4px 22px rgba(0,0,0,.45), 0 0 24px rgba(169,180,196,.22)');
      const bottomBloom = tkPaused
        ? (inverse ? '0 3px 14px rgba(15,23,36,.08), 0 0 14px rgba(148,152,158,.24)' : '0 3px 14px rgba(0,0,0,.42), 0 0 16px rgba(144,150,158,.24)')
        : (inverse ? '0 4px 18px rgba(15,23,36,.10), 0 0 18px rgba(140,152,168,.28)' : '0 4px 18px rgba(0,0,0,.45), 0 0 18px rgba(176,198,228,.24)');

      const markNode = h('span', { className: 'dsh-uia-pill-mark-slot' },
        h(WhaleMark, { tone: inverse ? 'paper' : 'silver', size: 18, animate: !ended }));

      const renderTakeoverScene = () => {
        const whaleFilter = inverse
          ? 'drop-shadow(0 1px 2px rgba(255,255,255,.85))'
          : 'drop-shadow(0 1px 3px rgba(10,14,22,.8))';
        const ptrSvg = tkPaused
          ? h('svg', { width: 11, height: 11, viewBox: '0 0 12 12', fill: 'none', 'aria-hidden': 'true' },
              h('rect', { x: 0.3, y: 1.8, width: 2.7, height: 8.4, rx: 1.05, fill: inverse ? 'rgb(43,46,52)' : 'rgba(238,245,251,.97)' }),
              h('rect', { x: 5.2, y: 1.8, width: 2.7, height: 8.4, rx: 1.05, fill: inverse ? 'rgb(43,46,52)' : 'rgba(238,245,251,.97)' }))
          : h('svg', { className: 'dsh-uia-tk-ptr', width: 11, height: 11, viewBox: '0 0 33 33', fill: 'none', 'aria-hidden': 'true' },
              h('path', {
                d: 'M1.833,4.652 Q0,0 4.652,1.833 L27.883,10.984 Q33,13 27.945,15.167 L21.941,17.739 Q19,19 17.739,21.941 L15.167,27.945 Q13,33 10.984,27.883 Z',
                fill: inverse ? 'rgb(42,51,66)' : 'rgb(230,238,248)',
              }));

        return h('div', { key: `tk-${preview.replay}`, className: 'dsh-uia-tk-scene', 'aria-hidden': 'true' },
          h('canvas', { ref: tkCanvas, className: 'dsh-uia-tk-morph' }),
          h('div', { className: 'dsh-uia-tk-top' },
            h('div', { ref: tkWhale, className: 'dsh-uia-tk-whale', style: { filter: whaleFilter } },
              h(WhaleMark, { tone: inverse ? 'paper' : 'silver', size: 76.5, animate: true, motionClock: tkEpoch.current })),
            showBrandSignature ? h(SignaturePreview, { inverse, clock: tkEpoch.current, fontId: brandSignatureFont }) : null),
          h('div', {
            ref: tkApp,
            className: 'dsh-uia-tk-app',
            'data-paused': tkPaused ? 'true' : undefined,
            style: { background: hairline, boxShadow: bottomBloom },
          },
            h('div', { className: 'dsh-uia-tk-app-in', style: { background: shellBg, color: fg } },
              h('div', {
                className: 'dsh-uia-tk-floor',
                'data-on': mistOn ? 'true' : undefined,
                'data-paused': tkPaused ? 'true' : undefined,
              },
                renderToneSheet(false, true)),
              h('div', { className: 'dsh-uia-tk-row' },
                h('span', { className: 'dsh-uia-tk-icon' }, ptrSvg),
                h('span', { className: 'dsh-uia-pill-brand' }, 'DSH'),
                h('span', { className: 'dsh-uia-tk-state' }, tkPaused ? '已暂停' : '正在操作')))));
      };

      return h('div', {
        className: 'dsh-uia-stage',
        'data-surface': inverse ? 'paper' : 'dark',
        'data-takeover': takeover ? 'true' : undefined,
      },
        ringOn ? h('canvas', { ref: canvas, className: 'dsh-uia-stage-ring', 'aria-hidden': 'true' }) : null,
        pillOn
          ? (takeover
              ? renderTakeoverScene()
              : h('div', {
                  ref: pill,
                  className: 'dsh-uia-pill',
                  'aria-hidden': 'true',
                  style: { background: hairline, boxShadow: pillBloom },
                },
                  h('div', { className: 'dsh-uia-pill-inner', style: { background: shellBg, color: fg } },
                    h('div', { className: 'dsh-uia-pill-floor', 'data-on': mistOn ? 'true' : undefined },
                      renderToneSheet(false, !ended),
                      renderToneSheet(true, ended)),
                    markNode,
                    h('span', { className: 'dsh-uia-pill-brand' }, 'DSH'),
                    h('span', { className: 'dsh-uia-pill-state' }, ended ? '已停止' : '正在操控电脑'))))
          : h('div', { className: 'dsh-uia-pill-off' },
              ringOn ? '胶囊已关闭 · 仅显示屏幕边缘氛围光' : '胶囊与氛围光均已关闭 · 仍支持实时预览'),
        h('div', { className: 'dsh-uia-stage-bar' },
          h('div', { className: 'dsh-uia-stage-left' },
            h('span', { className: 'dsh-uia-stage-hint' }, takeover ? '1:1 窗口接管预览' : '1:1 桌面胶囊预览 · 急停仅作用于御屏可控操作'),
            takeover && pillOn ? h('button', {
              type: 'button',
              className: 'dsh-uia-tk-subbtn',
              onClick: () => setPreview(p => ({ ...p, mode: 'takeover', paused: false, replay: p.replay + 1 })),
            }, '重播') : null,
            takeover && pillOn ? h('button', {
              type: 'button',
              className: 'dsh-uia-tk-subbtn',
              onClick: () => setPreview(p => ({ ...p, paused: !p.paused })),
            }, tkPaused ? '运行态' : '暂停态') : null),
          h('div', { className: 'dsh-uia-phase-sw', role: 'group', 'aria-label': '预览状态' },
            h('button', {
              type: 'button',
              className: 'dsh-uia-phase-btn',
              'data-on': mode === 'acting' ? 'true' : undefined,
              onClick: () => setPreview(p => ({ ...p, mode: 'acting' })),
            }, '操控态'),
            h('button', {
              type: 'button',
              className: 'dsh-uia-phase-btn',
              'data-on': takeover ? 'true' : undefined,
              onClick: () => setPreview(p => ({ ...p, mode: 'takeover', paused: false, replay: p.replay + 1 })),
            }, '接管态'),
            h('button', {
              type: 'button',
              className: 'dsh-uia-phase-btn',
              'data-on': ended ? 'true' : undefined,
              onClick: () => setPreview(p => ({ ...p, mode: 'stopped' })),
            }, '已停止'))));
    }

    function PillSwitch(props) {
      return h('button', {
        type: 'button',
        className: 'dsh-uia-toggle',
        'data-on': props.on ? 'true' : undefined,
        'data-pending': props.pending ? 'true' : undefined,
        'aria-pressed': props.on ? 'true' : 'false',
        title: props.title,
        onClick: props.onClick,
      },
        h('span', { className: 'dsh-uia-track', 'aria-hidden': 'true' },
          h('span', { className: 'dsh-uia-thumb' })),
        h('span', null, props.on ? '开' : '关'));
    }

    /**
     * The bundle's config block. Rendered by the plugin page itself (keyed by package name), so it
     * is the one place on the page that writes. The controls below are the runtime-editable
     * appearance and behavior settings, and each one persists to settings.json. Everything else
     * here is a fact read back from the process -- printing it as a disabled control would suggest
     * it can be edited from here.
     */
    function ConfigPanel({ connection, onOpenRecipes, remount }) {
      const { summary, error, apply, refresh, send } = useSummary(connection, { remount });
      const mode = summary?.pointerMode ?? 'background';
      const cfg = summary?.config ?? null;
      const protection = useProtection(connection, summary?.instanceId);
      const coverage = protection.cap;
      const themeId = summary?.theme ?? cfg?.defaultTheme ?? 'brand';
      const themes = cfg?.themes ?? [];
      const styles = (cfg?.styles ?? []).filter((s) => s.id === 'orb' || s.id === 'inverse');
      const styleId = (summary?.style ?? cfg?.defaultStyle) === 'inverse' ? 'inverse' : 'orb';
      const takeoverMotions = Array.isArray(cfg?.takeoverMotions) && cfg.takeoverMotions.length
        ? cfg.takeoverMotions.filter((m) => m.id === 'fade' || m.id === 'droplet')
        : [
          { id: 'fade', name: '简洁渐隐', hint: '鲸鱼脱壳，顶壳渐隐与底壳渐显柔和交接' },
          { id: 'droplet', name: '水滴形变', hint: '鲸鱼脱壳，顶部胶囊化为液滴飞抵受控窗口' },
        ];
      const takeoverMotion = (summary?.takeoverMotion ?? cfg?.defaultTakeoverMotion) === 'droplet' ? 'droplet' : 'fade';
      const brandSignatureFonts = Array.isArray(cfg?.brandSignatureFonts) && cfg.brandSignatureFonts.length
        ? cfg.brandSignatureFonts.filter((f) => Object.hasOwn(BRAND_SIGNATURE_SPECS, f.id))
        : [
          { id: 'gabriola', name: '羽翎花体', hint: 'Gabriola 细锋花体，修长轻盈的钢笔手签质感（默认）' },
          { id: 'palatino-italic', name: '典藏斜衬', hint: 'Palatino Linotype 斜体衬线，柔墨浮现、克制书卷感' },
          { id: 'minimal-sans', name: '极简铭标', hint: 'Segoe UI Light 细体标题大小写，轻光掠现、工业极简风' },
          { id: 'segoe-script', name: '银毫手写', hint: 'Segoe Script 原款 22 笔顺写遮罩，温润手写签名' },
        ];
      const rawBrandFont = summary?.brandSignatureFont ?? cfg?.defaultBrandSignatureFont;
      const brandSignatureFont = Object.hasOwn(BRAND_SIGNATURE_SPECS, rawBrandFont) ? rawBrandFont : 'gabriola';
      const activeBrandSignatureFont = brandSignatureFonts.find((f) => f.id === brandSignatureFont) ?? brandSignatureFonts[0];
      const activeTheme = themes.find((t) => t.id === themeId) ?? null;
      const activeStyle = styles.find((s) => s.id === styleId) ?? null;
      const activeTakeoverMotion = takeoverMotions.find((m) => m.id === takeoverMotion) ?? takeoverMotions[0];
      const allowSysInput = mode === 'foreground';
      /** Shared feedback scaffold: one success/failure/network-error state for this panel. */
      const fb = usePanelFeedback(error);

      const [pending, setPending] = react.useState(null);
      const [doctorReport, setDoctorReport] = react.useState(null);
      const [guardOpen, setGuardOpen] = react.useState(false);
      const [captureDialogOpen, setCaptureDialogOpen] = react.useState(false);
      const [kwInput, setKwInput] = react.useState('');
      const [appInput, setAppInput] = react.useState('');
      const [takeoverHint, setTakeoverHint] = react.useState(0);
      const focusTakeoverPreview = () => setTakeoverHint((n) => n + 1);
      const commitSeqRef = react.useRef(0);
      const commit = async (field, value, body) => {
        const before = summary?.[field];
        if (value === before) return;
        const seq = ++commitSeqRef.current;
        setPending(field);
        apply({ [field]: value });
        // Pull once after the write: the optimistic value is already right, and this makes the rest
        // of the summary (config facts, killed/running) agree without waiting for the next tick.
        await fb.run(() => send(body), {
          after: refresh,
          onFail: () => apply({ [field]: before }),
        });
        if (seq === commitSeqRef.current) setPending(null);
      };

      const onMode = (next) => void commit('pointerMode', next, { kind: 'mode', mode: next });
      const onTheme = (next) => void commit('theme', next, { kind: 'theme', theme: next });
      const onStyle = (next) => void commit('style', next, { kind: 'style', style: next });
      const onTakeoverMotion = (next) => {
        focusTakeoverPreview();
        void commit('takeoverMotion', next, { kind: 'takeoverMotion', takeoverMotion: next });
      };
      const ringOn = summary?.ring !== false;
      const onRing = (next) => void commit('ring', next, { kind: 'ring', ring: next });
      const pillOn = summary?.pill !== false;
      const onPill = (next) => void commit('pill', next, { kind: 'pill', pill: next });
      const mistOn = summary?.mist !== false;
      const onMist = (next) => void commit('mist', next, { kind: 'mist', mist: next });
      const showBrandSignature = summary?.showBrandSignature === true;
      const onBrandSignature = (next) => {
        if (next === true) focusTakeoverPreview();
        void commit('showBrandSignature', next, { kind: 'brandSignature', showBrandSignature: next });
      };
      const onBrandSignatureFont = (next) => {
        if (showBrandSignature) focusTakeoverPreview();
        void commit('brandSignatureFont', next, { kind: 'brandSignatureFont', brandSignatureFont: next });
      };
      const captureOn = summary?.captureExclude === true;
      const closeCaptureDialog = react.useCallback(() => setCaptureDialogOpen(false), []);
      const onCapture = (next) => {
        if (next === true) {
          setCaptureDialogOpen(true);
          return;
        }
        closeCaptureDialog();
        void commit('captureExclude', false, { kind: 'capture', captureExclude: false });
      };
      const onConfirmCapture = () => {
        closeCaptureDialog();
        void commit('captureExclude', true, { kind: 'capture', captureExclude: true });
      };
      const previewOn = summary?.livePreview !== false;
      const onPreview = (next) => void commit('livePreview', next, { kind: 'preview', livePreview: next });
      const winAnimOn = summary?.winAnim !== false;
      const onWinAnim = (next) => void commit('winAnim', next, { kind: 'anim', winAnim: next });
      const scenarioOn = summary?.scenarioBatches !== false;
      const onScenarioBatches = (next) => void commit('scenarioBatches', next, { kind: 'scenario_batches', scenarioBatches: next });
      const multiPointerOn = summary?.multiPointer === true;
      const onMultiPointer = (next) => void commit('multiPointer', next, { kind: 'multi_pointer', multiPointer: next });
      // Follow the live summary only: `cfg.readOnly` is a config snapshot from the last poll (it
      // lags an optimistic write), so letting it win would bounce the switch back on until the
      // follow-up refresh arrives. The summary always carries `readOnly`.
      const readOnlyOn = summary?.readOnly === true;
      const onReadOnly = (next) => void commit('readOnly', next, { kind: 'read_only', readOnly: next });
      const customKeywords = Array.isArray(summary?.customKeywords) ? summary.customKeywords : [];
      const customApps = Array.isArray(summary?.customApps) ? summary.customApps : [];
      const appGrants = Array.isArray(summary?.appGrants) ? summary.appGrants : [];
      const appIcons = summary?.appIcons && typeof summary.appIcons === 'object' ? summary.appIcons : {};
      const appGrantsPersistent = summary?.appGrantsPersistent === true;
      const appGrantsAvailable = summary?.appGrantsAvailable !== false;
      const appGrantsError = typeof summary?.appGrantsError === 'string' && summary.appGrantsError ? summary.appGrantsError : '';
      const appIconsError = typeof summary?.appIconsError === 'string' && summary.appIconsError ? summary.appIconsError : '';
      const auditTail = Array.isArray(summary?.auditTail) ? summary.auditTail : [];
      const auditLabels = {
        running: '进行中', dispatched: '已投递，未复核', posted: '已投递，未复核',
        failed: '失败', cancelled: '已取消', unknown: '结果未知', observed: '已读取',
        'not-dispatched': '确认未派发', rejected: '系统拒绝', partial: '部分执行，待复核',
        succeeded: '执行成功', allowed: '已授权', blocked: '已拦截',
        created: '已创建', closed: '已关闭',
      };
      const capability = runtimeCapabilitySummary(summary, coverage);
      const onRevokeGrant = async (g) => {
        await fb.run(() => send({ kind: 'revoke_grant', id: g.id, name: g.name, decision: g.decision }), {
          failure: '撤销失败',
          success: () => {
            const actionLabel = g.decision === 'always_allow' ? '已撤销始终允许' : '已撤销始终拒绝';
            return `${actionLabel}：${g.name}。后续选择该应用时将再次询问。`;
          },
          after: refresh,
        });
      };
      const renderAppGrant = (g) => {
        const iconSrc = g.iconTarget ? appIcons[g.iconTarget] : '';
        const isAllow = g.decision === 'always_allow';
        const isSession = g.decision === 'session_deny';
        // One app can be denied by several live Sessions; scope the key by sessionId so React
        // does not collapse those rows into one.
        return h('div', { key: `${g.id}:${g.decision}:${g.sessionId ?? ''}`, className: 'dsh-uia-approval-row' },
          h('span', { className: 'dsh-uia-approval-icon' },
            iconSrc
              ? h('img', { src: iconSrc, alt: '', width: 20, height: 20, draggable: false })
              : h('span', { className: 'dsh-uia-approval-fallback', 'aria-hidden': 'true' })),
          h('div', { className: 'dsh-uia-approval-copy' },
            h('span', { className: 'dsh-uia-approval-name' }, g.name),
            h('span', { className: 'dsh-uia-approval-kind', 'data-allow': isAllow ? 'true' : 'false' },
              isAllow ? '始终允许' : (isSession ? '当前会话临时拒绝' : '始终拒绝'))),
          isSession ? null : h('button', {
            type: 'button',
            className: 'dsh-uia-btn',
            disabled: !appGrantsPersistent && isAllow,
            title: isAllow ? `撤销 ${g.name} 的始终允许，后续将再次询问` : `清除 ${g.name} 的始终拒绝，后续将再次询问`,
            onClick: () => void onRevokeGrant(g),
          }, '再次询问'));
      };
      const onToggleGuardEditor = () => {
        if (!guardOpen) {
          setKwInput(customKeywords.join(', '));
          setAppInput(customApps.join(', '));
        }
        setGuardOpen(!guardOpen);
      };
      const onSaveCustomGuard = async () => {
        await fb.run(() => send({ kind: 'custom_guard', keywords: kwInput, apps: appInput }), {
          failure: '保存失败',
          success: (outcome) => `已保存自定义守卫（敏感词 ${outcome.customKeywords?.length ?? 0} 个，敏感应用 ${outcome.customApps?.length ?? 0} 个）`,
          after: () => {
            setGuardOpen(false);
            refresh();
          },
        });
      };
      const onKillRun = async () => {
        await fb.run(() => send({ kind: 'kill' }), {
          failure: '终止失败',
          success: '已请求停止御屏可控的操作',
          after: refresh,
        });
      };
      const onRunDoctor = async () => {
        await fb.run(() => send({ kind: 'doctor' }), {
          failure: '自检失败',
          after: (outcome) => setDoctorReport(outcome.report ?? null),
        });
      };

      const lookSummary = [
        ringOn ? (activeTheme?.name ?? '氛围光开') : '氛围光关',
        pillOn ? (activeStyle?.name ?? '胶囊开') : '胶囊关',
        pillOn ? (mistOn ? '薄云开' : '薄云关') : '',
        captureOn ? '截屏排除开' : '',
      ].filter(Boolean).join(' · ');

      return h('section', { className: 'dsh-uia-cfg', 'aria-label': `${PANEL_TITLE}插件详情` },
        error || !protection.loading ? kernelDetails(coverage) : null,
        h('div', { className: 'dsh-uia-card' },
          h('div', { className: 'dsh-uia-item' },
            h('div', { className: 'dsh-uia-copy' },
              h('span', { className: 'dsh-uia-label' }, '配方与应用笔记'),
              h('span', { className: 'dsh-uia-note' }, '管理自动化配方与应用经验笔记。')),
            h('button', { type: 'button', className: 'dsh-uia-btn', onClick: onOpenRecipes }, '打开管理'))),
        h('div', { className: 'dsh-uia-group' },
          h('div', { className: 'dsh-uia-head' },
            h('div', { className: 'dsh-uia-section', role: 'heading', 'aria-level': 3 }, '外观'),
            lookSummary === '' ? null : h('span', { className: 'dsh-uia-meta' }, lookSummary)),
          h(CapsulePreview, { theme: activeTheme, styleId, ringOn, pillOn, mistOn, showBrandSignature, brandSignatureFont, takeoverMotion, takeoverHint }),
          h('div', { className: 'dsh-uia-card' },
            themes.length === 0 ? null : h('div', { className: 'dsh-uia-item dsh-uia-item-col' },
              h('div', { className: 'dsh-uia-item-top' },
                h('div', { className: 'dsh-uia-copy' },
                  h('span', { className: 'dsh-uia-label' }, '氛围光'),
                  h('span', { className: 'dsh-uia-note' }, ringOn ? '屏幕边缘运行柔光色板，即时作用于当前悬浮层' : '屏幕边缘氛围光已关闭，运行期间不点亮屏边光环')),
                h('div', { className: 'dsh-uia-ctrl-row' },
                  h('div', { className: ringOn ? 'dsh-uia-sw-row' : 'dsh-uia-sw-row dsh-uia-dim' },
                    themes.map((t) => h('button', {
                      key: t.id,
                      type: 'button',
                      className: 'dsh-uia-sw-btn',
                      'data-on': themeId === t.id ? 'true' : undefined,
                      'data-pending': pending === 'theme' && themeId === t.id ? 'true' : undefined,
                      'aria-label': `氛围光：${t.name}`,
                      'aria-pressed': themeId === t.id ? 'true' : 'false',
                      title: t.name,
                      onClick: () => onTheme(t.id),
                    },
                      h('span', {
                        className: 'dsh-uia-sw',
                        style: { background: `linear-gradient(135deg, ${t.ringFrom}, ${t.ringTo})` },
                      }),
                      h('span', null, t.name)))),
                  h(PillSwitch, {
                    on: ringOn,
                    pending: pending === 'ring',
                    title: ringOn ? '屏幕边缘氛围光已开启，点击关闭' : '屏幕边缘氛围光已关闭，点击开启',
                    onClick: () => onRing(!ringOn),
                  }))),
              activeTheme === null ? null : h('div', {
                className: 'dsh-uia-atmo',
                title: activeTheme.name,
                style: {
                  background: `linear-gradient(90deg, transparent, ${activeTheme.ringFrom}, ${activeTheme.ringTo}, transparent)`,
                  opacity: ringOn ? 0.88 : 0.16,
                },
              })),
            styles.length === 0 ? null : h('div', { className: 'dsh-uia-item' },
              h('div', { className: 'dsh-uia-copy' },
                h('span', { className: 'dsh-uia-label' }, '胶囊'),
                h('span', { className: 'dsh-uia-note' }, pillOn ? (activeStyle?.hint ?? '切换顶部控制胶囊外观形态') : '顶部控制胶囊已关闭，操控期间不在屏幕顶部显示')),
              h('div', { className: 'dsh-uia-ctrl-row' },
                h('div', { className: pillOn ? 'dsh-uia-seg' : 'dsh-uia-seg dsh-uia-dim', role: 'group', 'aria-label': '胶囊样式' },
                  styles.map((s) => h('button', {
                    key: s.id,
                    type: 'button',
                    className: 'dsh-uia-btn',
                    'data-on': styleId === s.id ? 'true' : undefined,
                    'data-pending': pending === 'style' && styleId === s.id ? 'true' : undefined,
                    'aria-pressed': styleId === s.id ? 'true' : 'false',
                    title: s.hint,
                    onClick: () => onStyle(s.id),
                  }, s.name))),
                h(PillSwitch, {
                  on: pillOn,
                  pending: pending === 'pill',
                  title: pillOn ? '顶部控制胶囊已开启，点击关闭' : '顶部控制胶囊已关闭，点击开启',
                  onClick: () => onPill(!pillOn),
                }))),
            h('div', { className: 'dsh-uia-item' },
              h('div', { className: 'dsh-uia-copy' },
                h('span', { className: 'dsh-uia-label' }, '接管动效'),
                h('span', { className: 'dsh-uia-note' }, pillOn ? (activeTakeoverMotion?.hint ?? '选择脱壳后的控制过渡方式') : '胶囊已关闭，重新开启胶囊后生效')),
              h('div', { className: pillOn ? 'dsh-uia-seg' : 'dsh-uia-seg dsh-uia-dim', role: 'group', 'aria-label': '接管动效' },
                takeoverMotions.map((m) => h('button', {
                  key: m.id,
                  type: 'button',
                  className: 'dsh-uia-btn',
                  'data-on': takeoverMotion === m.id ? 'true' : undefined,
                  'data-pending': pending === 'takeoverMotion' && takeoverMotion === m.id ? 'true' : undefined,
                  'aria-pressed': takeoverMotion === m.id ? 'true' : 'false',
                  title: m.hint,
                  onClick: () => onTakeoverMotion(m.id),
                }, m.name)))),
            h('div', { className: 'dsh-uia-item' },
              h('div', { className: 'dsh-uia-copy' },
                h('span', { className: 'dsh-uia-label' }, '薄云'),
                h('span', { className: 'dsh-uia-note' }, !pillOn ? '胶囊已关闭，重新开启胶囊后生效' : (mistOn ? '底缘柔丝流岚装饰雾开启中' : '底缘装饰雾已关闭，胶囊纯色呈现'))),
              h(PillSwitch, {
                on: mistOn,
                pending: pending === 'mist',
                title: mistOn ? '底缘薄云正在显示，点击关闭' : '底缘薄云已关闭，点击开启',
                onClick: () => onMist(!mistOn),
              })),
            h('div', { className: 'dsh-uia-item' },
              h('div', { className: 'dsh-uia-copy' },
                h('span', { className: 'dsh-uia-label' }, '鲸鱼品牌署名'),
                h('span', { className: 'dsh-uia-note' }, showBrandSignature ? (activeBrandSignatureFont?.hint ?? '脱壳鲸鱼下方书写艺术署名') : '脱壳时仅显示鲸鱼图标')),
              h('div', { className: 'dsh-uia-ctrl-row' },
                h('div', { className: showBrandSignature ? 'dsh-uia-seg' : 'dsh-uia-seg dsh-uia-dim', role: 'group', 'aria-label': '品牌署名字体' },
                  brandSignatureFonts.map((f) => h('button', {
                    key: f.id,
                    type: 'button',
                    className: 'dsh-uia-btn',
                    'data-on': brandSignatureFont === f.id ? 'true' : undefined,
                    'data-pending': pending === 'brandSignatureFont' && brandSignatureFont === f.id ? 'true' : undefined,
                    'aria-pressed': brandSignatureFont === f.id ? 'true' : 'false',
                    title: f.hint,
                    onClick: () => onBrandSignatureFont(f.id),
                  }, f.name))),
                h(PillSwitch, {
                  on: showBrandSignature,
                  pending: pending === 'showBrandSignature',
                  title: showBrandSignature ? '品牌署名已开启，点击关闭' : '品牌署名已关闭，点击开启',
                  onClick: () => onBrandSignature(!showBrandSignature),
                }))),
            h('div', { className: 'dsh-uia-item' },
              h('div', { className: 'dsh-uia-copy' },
                h('span', {
                  className: 'dsh-uia-label',
                  title: '开：胶囊和屏边氛围光仍显示在物理屏幕上，但截屏/录屏拍不到；关：录屏可见',
                }, '截屏排除'),
                h('span', { className: 'dsh-uia-note' }, captureOn ? '录屏不可见（仅物理屏幕显示）' : '录屏可见（WDA 截屏排除已关闭）')),
              h(PillSwitch, {
                on: captureOn,
                pending: pending === 'captureExclude',
                title: captureOn ? '截屏排除已开启，点击关闭' : '截屏排除已关闭，点击开启',
                onClick: () => onCapture(!captureOn),
              })))),

        h('div', { className: 'dsh-uia-group' },
          h('div', { className: 'dsh-uia-head' },
            h('div', { className: 'dsh-uia-section', role: 'heading', 'aria-level': 3 }, '行为')),
          h('div', { className: 'dsh-uia-card' },
            h('div', { className: 'dsh-uia-item' },
              h('div', { className: 'dsh-uia-copy' },
                h('div', { className: 'dsh-uia-title-row' },
                  h('span', {
                    className: 'dsh-uia-label',
                    title: '与内置官方操控内核 cuaInputPreference 双向实时同步：开启允许会话确认后接管系统键鼠，并让独立弹窗改用系统输入；开启期间背景多路虚拟鼠标消息不可用',
                  }, '允许请求使用系统鼠标和键盘'),
                  h('span', { className: 'dsh-uia-tag' }, '双向同步内核')),
                h('span', { className: 'dsh-uia-note' }, allowSysInput
                  ? '已允许在会话中申请接管系统键鼠（每次会话仍需手动确认；独立弹窗同步改用系统输入，多路虚拟鼠标消息在此模式下不可用）'
                  : '已禁止接管系统键鼠：默认仅后台操控，不抢焦点、不动真实鼠标（多路虚拟鼠标可用）')),
              h(PillSwitch, {
                on: allowSysInput,
                pending: pending === 'pointerMode',
                title: allowSysInput ? '已允许请求使用系统鼠标和键盘，点击切回纯后台操控' : '已禁止接管系统鼠标和键盘，点击允许按会话申请接管',
                onClick: () => onMode(allowSysInput ? 'background' : 'foreground'),
              })),
            h('div', { className: 'dsh-uia-item' },
              h('div', { className: 'dsh-uia-copy' },
                h('span', {
                  className: 'dsh-uia-label',
                  title: '与官方 ui-cua cuaPreviewPreference 双向同步：智能体自动化操作应用时，在 DeepSeek Harness 中通过 GPU App-Cast 实时预览窗口（60fps 零拷贝，支持右侧栏停靠）',
                }, '显示实时预览'),
                h('span', { className: 'dsh-uia-note' }, previewOn
                  ? '智能体自动化操作应用时，在 DeepSeek Harness 中实时预览窗口（Win11 预览期间目标窗四周会显示系统浅红捕获框，关闭即消失）'
                  : '已关闭窗口实时预览（仅显示顶部控制胶囊与边缘氛围光）')),
              h(PillSwitch, {
                on: previewOn,
                pending: pending === 'livePreview',
                title: previewOn ? '显示实时预览已开启，点击关闭' : '显示实时预览已关闭，点击开启',
                onClick: () => onPreview(!previewOn),
              })),
            h('div', { className: 'dsh-uia-item' },
              h('div', { className: 'dsh-uia-copy' },
                h('span', {
                  className: 'dsh-uia-label',
                  title: '与官方 ui-cua cuaAnimationPreference 双向同步：控制 Direct3D12 窗口级动效与虚拟指针操作动画；关闭可减少延迟、加快执行速度',
                }, '逐窗与点击动效'),
                h('span', { className: 'dsh-uia-note' }, winAnimOn
                  ? '显示目标窗高亮边框与虚拟指针操作动画；这会给指针操作增加一定延迟并占用额外性能开销，关闭可获得更快的执行速度'
                  : '已关闭操作动画（低动态模式），跳过过渡动画以获得更快的执行速度')),
              h(PillSwitch, {
                on: winAnimOn,
                pending: pending === 'winAnim',
                title: winAnimOn ? '逐窗与点击动效已开启，点击关闭以加快执行速度' : '逐窗与点击动效已关闭，点击开启操作动画',
                onClick: () => onWinAnim(!winAnimOn),
              })),
            h('div', { className: 'dsh-uia-item' },
              h('div', { className: 'dsh-uia-copy' },
                h('div', { className: 'dsh-uia-title-row' },
                  h('span', {
                    className: 'dsh-uia-label',
                    title: '控制给模型的执行节奏提示：开启鼓励同一窗口内已确定的可逆步骤在一次 cua_run_code 中连续完成；关闭切为保守单步模式（每写入一步先读取窗口核对）',
                  }, '同窗连续多步执行'),
                  h('span', { className: 'dsh-uia-tag' }, '提示词偏好')),
                h('span', { className: 'dsh-uia-note' }, scenarioOn
                  ? '连续多步（默认）：提示模型将同一窗口已确定的可逆步骤在一次 cua_run_code 中连续完成。填表、筛选、展开与选择按顺序执行，复用上一步回读；未确认即停，不自动补点。'
                  : '保守单步：提示模型每次写入后先读取窗口核对实际变化再做下一步，不做连续多步批量派发；运行时安全守卫与授权检查仍照常生效')),
              h(PillSwitch, {
                on: scenarioOn,
                pending: pending === 'scenarioBatches',
                title: scenarioOn ? '同窗连续多步执行已开启，点击切为保守单步' : '保守单步模式已开启，点击恢复连续多步',
                onClick: () => onScenarioBatches(!scenarioOn),
              })),
            h('div', { className: 'dsh-uia-item' },
              h('div', { className: 'dsh-uia-copy' },
                h('div', { className: 'dsh-uia-title-row' },
                  h('span', {
                    className: 'dsh-uia-label',
                    title: '开启后可同时使用两项纯后台能力：① computer_mouse 创建彩色虚拟指针，向目标窗口投递真实后台窗口消息（PostMessage）完成点击、移动、拖拽、滚轮与修饰键操作；② 2–4 个已授权窗口并行鼠标与批量填字（parallelInput：不同应用并行、同应用顺序写入并回读）。不移动系统光标、不抢焦点；开启系统键鼠接管时多路鼠标消息暂不可用。默认关闭',
                  }, '多路虚拟鼠标与跨窗并行'),
                  allowSysInput && multiPointerOn ? h('span', {
                    className: 'dsh-uia-tag',
                    style: {
                      color: 'var(--dsw-alias-state-warn-primary)',
                      borderColor: 'color-mix(in srgb,var(--dsw-alias-state-warn-primary) 45%,transparent)',
                    },
                  }, '系统键鼠已开，鼠标消息暂不可用') : null),
                h('span', { className: 'dsh-uia-note' }, multiPointerOn
                  ? (allowSysInput
                    ? '已开启，但当前允许请求系统键鼠导致多路鼠标消息暂被拦截（关闭上方系统键鼠后恢复）；支持统一彩色指针层真实后台窗口消息（PostMessage 点击/移动/拖拽/滚轮/修饰键）与 2–4 窗并行填字'
                    : '已开启：统一彩色指针层，使用真实后台窗口消息（PostMessage）点击、移动、拖拽、滚轮及修饰键，并开放 2–4 窗并行鼠标与批量填字（parallelInput：不同应用并行，同应用顺序写入）；posted 不代表控件已响应，请读树/OCR/截图复核')
                  : '已关闭：computer_mouse 与跨窗并行均禁用（MULTI_POINTER_DISABLED / PARALLEL_WINDOWS_DISABLED）；默认关闭，开启后才创建虚拟指针层')),
              h(PillSwitch, {
                on: multiPointerOn,
                pending: pending === 'multiPointer',
                title: multiPointerOn ? '多路虚拟鼠标与跨窗并行已开启，点击关闭' : '多路虚拟鼠标与跨窗并行已关闭，点击开启',
                onClick: () => onMultiPointer(!multiPointerOn),
              })),
            summary?.parallelTimings ? h('div', { className: 'dsh-uia-note' },
              `最近一组 ${summary.parallelTimings.lanes} 路，共 ${summary.parallelTimings.totalMs} ms；单次最长：排队 ${summary.parallelTimings.queueWaitMs}、授权 ${summary.parallelTimings.authorizationMs}（${summary.parallelTimings.authorizationChecks} 次）、守卫 ${summary.parallelTimings.guardMs}、整组复核 ${summary.parallelTimings.preflightMs}、原生派发 ${summary.parallelTimings.nativeDispatchMs} ms。各阶段可重叠。`) : null,
            h('div', { className: 'dsh-uia-item' },
              h('div', { className: 'dsh-uia-copy' },
                h('span', {
                  className: 'dsh-uia-label',
                  title: '只限制经过御屏守卫的写入；不会更改官方或第三方内核的授权',
                }, '只读观察模式'),
                h('span', { className: 'dsh-uia-note' }, !summary ? '当前偏好未确认' : readOnlyOn
                  ? (coverage?.readOnlyRequested && coverage?.kernelReadOnly
                    ? '已开启 · 内核只读：已拦截写入；经过御屏守卫的工具同样受限。'
                    : '已开启：经过御屏守卫的写入受限；当前内核实际范围尚未确认或不覆盖。')
                  : '已关闭：御屏不以只读模式拦截写入。')),
              h(PillSwitch, {
                on: readOnlyOn,
                pending: pending === 'readOnly',
                title: readOnlyOn ? '只读观察模式已开启，点击恢复操控' : '只读观察模式已关闭，点击开启只读',
                onClick: () => onReadOnly(!readOnlyOn),
              })),
            h('div', { className: 'dsh-uia-item dsh-uia-item-col' },
              h('div', { className: 'dsh-uia-item-top' },
                h('div', { className: 'dsh-uia-copy' },
                  h('div', { className: 'dsh-uia-title-row' },
                    h('span', { className: 'dsh-uia-label' }, '自定义高危守卫'),
                    h('span', { className: 'dsh-uia-tag' }, `敏感词 ${customKeywords.length}`),
                    h('span', { className: 'dsh-uia-tag' }, `敏感应用 ${customApps.length}`)),
                  h('span', { className: 'dsh-uia-note' }, '补充需要弹窗二次确认的输入敏感词或敏感应用名（如转账、alipay），多个项用逗号或换行分隔')),
                h('button', {
                  type: 'button',
                  className: 'dsh-uia-btn',
                  onClick: onToggleGuardEditor,
                }, guardOpen ? '收起' : '编辑规则')),
              guardOpen ? h('div', { className: 'dsh-uia-form' },
                h('input', {
                  type: 'text',
                  className: 'dsh-uia-input',
                  value: kwInput,
                  placeholder: '输入敏感关键词（如：转账, 确认付款, 群发）',
                  onChange: (e) => setKwInput(e.target.value),
                }),
                h('input', {
                  type: 'text',
                  className: 'dsh-uia-input',
                  value: appInput,
                  placeholder: '敏感应用/进程名（如：alipay, wechat, bank）',
                  onChange: (e) => setAppInput(e.target.value),
                }),
                h('div', { className: 'dsh-uia-act-bar', style: { justifyContent: 'flex-end' } },
                  h('button', {
                    type: 'button',
                    className: 'dsh-uia-btn',
                    onClick: () => setGuardOpen(false),
                  }, '取消'),
                  h('button', {
                    type: 'button',
                    className: 'dsh-uia-btn',
                    'data-on': 'true',
                    onClick: () => void onSaveCustomGuard(),
                  }, '保存规则'))) : null),
            h('div', { className: 'dsh-uia-item dsh-uia-item-col' },
              h('div', { className: 'dsh-uia-copy' },
                h('div', { className: 'dsh-uia-title-row' },
                  h('span', { className: 'dsh-uia-label' }, '已保存的应用权限'),
                  h('span', { className: 'dsh-uia-tag' }, appGrants.length > 0 ? `${appGrants.length} 个应用` : '暂无记录')),
                h('span', { className: 'dsh-uia-note' }, appGrantsPersistent
                  ? '官方 CUA 记住的「始终允许 / 始终拒绝」应用。点击「再次询问」撤销保存的决策，后续请求会重新弹窗确认'
                  : (appGrantsAvailable
                    ? '当前宿主未提供持久化存储；这里的授权仅对本次运行有效，仍可查看或清除已记录的决策'
                    : '官方 CUA 授权服务尚未就绪，暂时无法读取已保存的应用权限'))),
              appGrantsError !== '' ? h('div', { className: 'dsh-uia-warn', role: 'alert' },
                `无法读取应用授权：${appGrantsError}`,
                h('button', {
                  type: 'button',
                  className: 'dsh-uia-btn',
                  style: { marginLeft: '8px' },
                  onClick: refresh,
                }, '重试')) : null,
              appGrants.length === 0
                ? h('div', { className: 'dsh-uia-approval-empty' },
                  appGrantsError !== '' ? '应用授权读取失败，无法确认当前是否有已保存的权限。' : '暂无已保存的应用权限。')
                : h('div', { className: 'dsh-uia-approval-list' }, appGrants.map(renderAppGrant)),
              appIconsError !== '' && appGrants.length > 0 ? h('div', { className: 'dsh-uia-approval-empty' },
                `应用图标暂时无法加载（${appIconsError}），将在下次刷新时重试。`) : null))),

        cfg === null ? null : h('div', { className: 'dsh-uia-group' },
          h('div', { className: 'dsh-uia-head' },
            h('div', { className: 'dsh-uia-section', role: 'heading', 'aria-level': 3 }, '运行与能力状态'),
            h('div', { className: 'dsh-uia-act-bar' },
              h('button', {
                type: 'button',
                className: 'dsh-uia-btn',
                title: '检查本地 OCR/WGC 助手、官方授权服务、急停服务与数据目录',
                onClick: () => void onRunDoctor(),
              }, '环境自检'),
              h('span', { className: 'dsh-uia-meta' },
                summary?.running === true || summary?.busy === true ? '控制中' : '待命'),
              (summary?.running === true || summary?.busy === true)
                ? h('button', {
                    type: 'button',
                    className: 'dsh-uia-del',
                    title: '请求中止御屏可控的操作，不保证停止其他提供者',
                    onClick: () => void onKillRun(),
                  }, '立即停止本轮')
                : null)),
          h('div', { className: 'dsh-uia-kv' },
            h('div', { className: 'dsh-uia-stat' },
              h('span', { className: 'dsh-uia-k' }, '监听'),
              h('span', { className: 'dsh-uia-v' }, `${cfg.host}:${cfg.port}`)),
            h('div', { className: 'dsh-uia-stat' },
              h('span', { className: 'dsh-uia-k' }, '运行能力'),
              h('span', { className: 'dsh-uia-v' }, capability.line)),
            h('div', { className: 'dsh-uia-stat' },
              h('span', { className: 'dsh-uia-k' }, '视觉与指示层'),
              h('span', { className: 'dsh-uia-v' },
                `OCR ${capability.ocr}${(summary?.indicatorScreens ?? 0) > 0 ? ` · ${summary.indicatorScreens} 块屏` : ''}`)),
            h('div', { className: 'dsh-uia-stat' },
              h('span', { className: 'dsh-uia-k' }, '租约 / 空转'),
              h('span', { className: 'dsh-uia-v' }, `${humanMs(cfg.leaseMs)} / ${humanMs(cfg.idleMs)}`)))),

        // The success line already sat here, above the self-check report and the audit block, so it
        // stays here; only the network error and the failure line moved into the shared banner.
        h(PanelFeedback, { notice: fb.notice }),
        doctorReport === null ? null : h('div', { className: doctorReport.ok ? 'dsh-uia-ok' : 'dsh-uia-warn' },
          h('b', null, `环境自检：${doctorReport.checks.filter((c) => c.ok).length}/${doctorReport.checks.length} 项通过`),
          h('ul', { style: { margin: '6px 0 0 0', paddingLeft: '18px' } },
            doctorReport.checks.map((c) => h('li', { key: c.name }, `${c.ok ? '✓' : (c.optional ? '○' : '✗')} ${c.name}${c.detail ? ` — ${c.detail}` : ''}`)))),
        auditTail.length === 0 ? null : h('div', { className: 'dsh-uia-group' },
          h('div', { className: 'dsh-uia-head' },
            h('div', { className: 'dsh-uia-section', role: 'heading', 'aria-level': 3 }, '最近操作审计')),
          h('div', { className: 'dsh-uia-card' },
            auditTail.slice(-8).reverse().map((entry, i) => h('div', { key: `${entry.at}-${i}`, className: 'dsh-uia-row' },
              h('span', { className: 'dsh-uia-note' },
                `${entry.method}${entry.outcome ? ` · ${auditLabels[entry.outcome] ?? entry.outcome}` : ` · ${auditLabels[entry.decision] ?? entry.decision}`}${entry.partial === true && entry.outcome === 'unknown' ? ' · 已有部分输入' : ''}${entry.releasePosted === false ? ' · 抬键未确认' : ''}${entry.application?.name ? ` · ${entry.application.name}` : ''}${entry.code ? ` · ${entry.code}` : ''}${entry.windowId ? ` · 窗口 ${entry.windowId}` : ''}`))))),
        h(PanelFeedback, { error: fb.error, failed: fb.failed }),
        h(CaptureExcludeDialog, {
          open: captureDialogOpen,
          onCancel: closeCaptureDialog,
          onConfirm: onConfirmCapture,
        }));
    }

    /**
     * Component-level panel registered on `plugins.row.config` (`dsh-native-uia#native-uia`),
     * matching `dsh-goal-iteration`'s pattern: clicking the `native-uia` component row title in
     * the plugin details page opens the dedicated Recipe Library & App Notes manager without
     * cluttering the main bundle configuration panel.
     */
    const NOTE_KIND_LABELS = {
      control: '控件',
      shortcut: '快捷键',
      popup: '弹窗',
      focus: '焦点',
      quirk: '避坑',
      general: '通用',
    };

    function RecipeNotesPanel({ connection, remount }) {
      // Only this panel needs the full payload: recipe code (up to 32 KiB per entry) is what makes
      // `/api/summary` heavy, and the bundle config panel never reads it.
      const { summary, error, refresh, send } = useSummary(connection, { remount, include: ['notes', 'recipes'] });
      /** Same feedback scaffold as ConfigPanel: one success/failure/network-error state. */
      const fb = usePanelFeedback(error);
      const [expanded, setExpanded] = react.useState(null);
      const [editing, setEditing] = react.useState(null);
      const [query, setQuery] = react.useState('');
      const [noteForm, setNoteForm] = react.useState(null);
      const fileRef = react.useRef(null);
      const rawRecipes = Array.isArray(summary?.recipes) ? summary.recipes : [];
      const rawNotes = Array.isArray(summary?.notes) ? summary.notes : [];
      const legacyRecipesCount = Number(summary?.legacyRecipesCount ?? 0);
      const q = query.trim().toLowerCase();
      const recipeList = q
        ? rawRecipes.filter((r) => [r.name, r.app, ...(r.aliases ?? []), ...(r.tags ?? []), r.description, r.code]
          .some((s) => String(s ?? '').toLowerCase().includes(q)))
        : rawRecipes;
      const noteGroups = q
        ? rawNotes
          .map((g) => {
            const appMatch = [g.app, ...(g.aliases ?? [])].some((s) => String(s ?? '').toLowerCase().includes(q));
            const rawItems = Array.isArray(g.items) && g.items.length
              ? g.items
              : (g.notes ?? []).map((t) => ({ text: t, kind: 'general', tags: [], hits: 0, stale: false }));
            const filteredItems = appMatch
              ? rawItems
              : rawItems.map((it, i) => ({ ...it, storedIndex: i + 1 })).filter((it) => [it.scene, it.text, NOTE_KIND_LABELS[it.kind], ...(it.tags ?? [])]
                .some((s) => String(s ?? '').toLowerCase().includes(q)));
            return { ...g, items: filteredItems, partial: filteredItems.length < rawItems.length, notes: filteredItems.map((it) => it.text) };
          })
          .filter((g) => (g.notes ?? []).length > 0)
        : rawNotes;
      const notesTotal = typeof summary?.notesCount === 'number'
        ? summary.notesCount
        : rawNotes.reduce((acc, g) => acc + (Array.isArray(g.notes) ? g.notes.length : 0), 0);

      const onDeleteRecipe = async (name) => {
        await fb.run(() => send({ kind: 'delete_recipe', name }), {
          failure: '删除配方失败',
          after: () => {
            if (editing?.previousName === name) setEditing(null);
            refresh();
          },
        });
      };
      const onSaveRecipe = async () => {
        if (!editing) return;
        await fb.run(() => send({ kind: 'save_recipe', ...editing }), {
          failure: '保存配方失败',
          success: (outcome) => `已保存配方「${outcome?.recipe?.name ?? editing.name}」`,
          after: () => {
            setEditing(null);
            refresh();
          },
        });
      };
      const onRollbackRecipe = async (name) => {
        await fb.run(() => send({ kind: 'rollback_recipe', name }), {
          failure: '回滚配方失败',
          success: (outcome) => `已回滚配方「${outcome?.recipe?.name ?? name}」`,
          after: refresh,
        });
      };
      const onRecipeFeedback = async (name, outcome) => {
        await fb.run(() => send({ kind: 'recipe_feedback', name, outcome }), {
          failure: '更新配方状态失败',
          success: () => outcome === 'stale' ? `已标记配方「${name}」为过期` : `已恢复配方「${name}」可用状态`,
          after: refresh,
        });
      };
      const onPruneLegacy = async () => {
        await fb.run(() => send({ kind: 'prune_legacy_recipes' }), {
          failure: '清理旧配方失败',
          success: (outcome) => `已清理 ${outcome?.removed ?? 0} 个旧格式无效配方`,
          after: refresh,
        });
      };
      const onExportRecipes = () => {
        if (recipeList.length === 0 || typeof document === 'undefined') return;
        const payload = {
          format: 'yuping-recipes-v1',
          exportedAt: Date.now(),
          recipes: recipeList.map((r) => ({
            name: r.name,
            app: r.app || '',
            aliases: r.aliases || [],
            tags: r.tags || [],
            description: r.description || '',
            code: r.code || '',
          })),
        };
        const blob = new Blob([`${JSON.stringify(payload, null, 2)}\n`], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = 'yuping-recipes.json';
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        fb.setNotice(`已导出 ${recipeList.length} 个配方到 yuping-recipes.json`);
      };
      const onImportFile = async (e) => {
        const file = e.target?.files?.[0];
        if (e.target) e.target.value = '';
        if (!file) return;
        await fb.run(async () => {
          const parsed = JSON.parse(await file.text());
          return send({ kind: 'import_recipes', payload: parsed });
        }, {
          failure: '导入失败',
          success: (outcome) => `已导入 ${outcome.imported ?? 0} 个配方${outcome.skipped ? `（跳过 ${outcome.skipped} 个）` : ''}`,
          after: refresh,
        });
      };
      const onSaveNote = async () => {
        if (!noteForm) return;
        await fb.run(() => send({
          kind: 'save_note',
          app: noteForm.app,
          aliases: noteForm.aliases,
          noteKind: noteForm.kind,
          scene: noteForm.scene,
          tags: noteForm.tags,
          note: noteForm.note,
        }), {
          failure: '保存笔记失败',
          success: (outcome) => `已添加「${outcome?.app ?? noteForm.app}」应用笔记`,
          after: () => {
            setNoteForm(null);
            refresh();
          },
        });
      };
      const onNoteFeedback = async (app, index, outcome, noteId) => {
        await fb.run(() => send({ kind: 'note_feedback', app, index, outcome, ...(noteId ? { noteId } : {}) }), {
          failure: '更新笔记状态失败',
          success: () => outcome === 'stale' ? `已标记「${app}」#${index} 为过期` : `已恢复「${app}」#${index} 为有效`,
          after: refresh,
        });
      };
      const onDeleteNote = async (app, index, noteId) => {
        await fb.run(() => send({ kind: 'delete_note', app, ...(index !== undefined ? { index } : { clearAll: true }), ...(noteId ? { noteId } : {}) }), {
          failure: '删除笔记失败',
          after: refresh,
        });
      };

      return h('section', { className: 'dsh-uia-cfg', 'aria-label': `${PANEL_TITLE}配方与笔记` },
        h('input', {
          type: 'text',
          className: 'dsh-uia-input',
          value: query,
          placeholder: '搜索配方或应用笔记（应用 / 别名 / 标签 / 内容）',
          onChange: (e) => setQuery(e.target.value),
        }),
        h('div', { className: 'dsh-uia-group' },
          h('div', { className: 'dsh-uia-head' },
            h('div', { className: 'dsh-uia-section', role: 'heading', 'aria-level': 3 }, '自动化配方库'),
            h('span', { className: 'dsh-uia-meta' }, q ? `${recipeList.length}/${rawRecipes.length} 个` : `${rawRecipes.length} 个配方`)),
          h('div', { className: 'dsh-uia-card' },
            h('div', { className: 'dsh-uia-item dsh-uia-item-col' },
              h('div', { className: 'dsh-uia-item-top' },
                h('div', { className: 'dsh-uia-copy' },
                  h('span', { className: 'dsh-uia-note' }, recipeList.length === 0
                    ? '暂无已保存配方（可导入 JSON，或在操控成功后让模型沉淀为可复用配方）'
                    : '点击配方名展开代码；支持应用别名、标签、参数模板、历史回滚与过期标记')),
                h('div', { className: 'dsh-uia-act-bar' },
                  legacyRecipesCount > 0 ? h('button', {
                    type: 'button',
                    className: 'dsh-uia-del',
                    title: '清理早期不兼容且无法执行的无代码旧配方文件',
                    onClick: () => void onPruneLegacy(),
                  }, `清理旧格式 (${legacyRecipesCount})`) : null,
                  h('input', {
                    ref: fileRef,
                    type: 'file',
                    accept: '.json,application/json',
                    style: { display: 'none' },
                    onChange: (e) => void onImportFile(e),
                  }),
                  h('button', {
                    type: 'button',
                    className: 'dsh-uia-btn',
                    title: '从 yuping-recipes.json 导入配方',
                    onClick: () => fileRef.current?.click(),
                  }, '导入 JSON'),
                  h('button', {
                    type: 'button',
                    className: 'dsh-uia-btn',
                    disabled: recipeList.length === 0,
                    title: '导出全部配方为 JSON 文件',
                    onClick: onExportRecipes,
                  }, '导出 JSON'))),
              recipeList.length === 0 ? null : h('div', { className: 'dsh-uia-list' },
                recipeList.map((r) => {
                  const key = r.slug || r.name;
                  const open = expanded === key;
                  const isEditing = editing?.previousName === r.name;
                  const pList = Array.isArray(r.params) ? r.params : [];
                  const aliasList = Array.isArray(r.aliases) ? r.aliases : [];
                  const tagList = Array.isArray(r.tags) ? r.tags : [];
                  return h('div', { key, className: 'dsh-uia-row', style: { flexDirection: 'column', alignItems: 'stretch' } },
                    h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '10px' } },
                      h('div', {
                        className: 'dsh-uia-row-main',
                        style: { cursor: r.code ? 'pointer' : 'default' },
                        onClick: () => { if (r.code) setExpanded(open ? null : key); },
                      },
                        h('div', { className: 'dsh-uia-row-title' },
                          h('span', null, `${open ? '▾ ' : '▸ '}${r.name}`),
                          r.app ? h('span', { className: 'dsh-uia-tag' }, r.app) : null,
                          aliasList.map((a) => h('span', { key: `al-${a}`, className: 'dsh-uia-tag' }, a)),
                          r.version ? h('span', { className: 'dsh-uia-tag' }, `v${r.version}`) : null,
                          Number(r.successCount) > 0 ? h('span', { className: 'dsh-uia-tag', title: '实际按配方执行并核验成功后反馈 worked 的次数' }, `验证复用成功 ${r.successCount} 次`) : null,
                          Math.max(Number(r.viewCount) || 0, Number(r.useCount) || 0) > 0 ? h('span', { className: 'dsh-uia-tag', title: '查看/取用次数，不代表执行成功' }, `查看/取用 ${Math.max(Number(r.viewCount) || 0, Number(r.useCount) || 0)} 次`) : null,
                          r.stale ? h('span', { className: 'dsh-uia-tag', style: { color: 'var(--dsw-alias-state-warn-primary)' } }, '已过期') : null,
                          Number(r.failCount) > 0 && !r.stale ? h('span', { className: 'dsh-uia-tag' }, `失败 ${r.failCount}`) : null,
                          tagList.map((t) => h('span', { key: `tg-${t}`, className: 'dsh-uia-tag' }, `#${t}`)),
                          pList.map((p) => h('span', { key: p, className: 'dsh-uia-tag' }, `{{${p}}}`))),
                        r.description ? h('span', { className: 'dsh-uia-row-desc', title: r.description }, r.description) : null),
                      h('div', { className: 'dsh-uia-act-bar' },
                        Number(r.historyCount) > 0 ? h('button', {
                          type: 'button',
                          className: 'dsh-uia-btn',
                          title: `回滚配方 ${r.name} 到上一版本`,
                          onClick: () => void onRollbackRecipe(r.name),
                        }, '回滚') : null,
                        h('button', {
                          type: 'button',
                          className: 'dsh-uia-btn',
                          title: r.stale ? '恢复为可用状态' : '标记为已过期（检索默认跳过）',
                          onClick: () => void onRecipeFeedback(r.name, r.stale ? 'helpful' : 'stale'),
                        }, r.stale ? '恢复' : '标旧'),
                        h('button', {
                          type: 'button',
                          className: 'dsh-uia-btn',
                          title: `编辑配方 ${r.name}`,
                          onClick: () => setEditing(isEditing ? null : {
                            previousName: r.name,
                            name: r.name,
                            app: r.app || '',
                            aliases: aliasList.join(', '),
                            tags: tagList.join(', '),
                            description: r.description || '',
                            code: r.code || '',
                          }),
                        }, isEditing ? '收起' : '编辑'),
                        h('button', {
                          type: 'button',
                          className: 'dsh-uia-del',
                          title: `删除配方 ${r.name}`,
                          onClick: () => void onDeleteRecipe(r.name),
                        }, '删除'))),
                    isEditing ? h('div', { className: 'dsh-uia-form' },
                      h('div', { className: 'dsh-uia-form-row' },
                        h('input', {
                          type: 'text',
                          className: 'dsh-uia-input dsh-uia-input-half',
                          value: editing.name,
                          placeholder: '配方名称',
                          onChange: (e) => setEditing({ ...editing, name: e.target.value }),
                        }),
                        h('input', {
                          type: 'text',
                          className: 'dsh-uia-input dsh-uia-input-half',
                          value: editing.app,
                          placeholder: '适用应用（如 微信 或 WeChat）',
                          onChange: (e) => setEditing({ ...editing, app: e.target.value }),
                        })),
                      h('div', { className: 'dsh-uia-form-row' },
                        h('input', {
                          type: 'text',
                          className: 'dsh-uia-input dsh-uia-input-half',
                          value: editing.aliases,
                          placeholder: '应用别名（逗号分隔，如 weixin, WeChat）',
                          onChange: (e) => setEditing({ ...editing, aliases: e.target.value }),
                        }),
                        h('input', {
                          type: 'text',
                          className: 'dsh-uia-input dsh-uia-input-half',
                          value: editing.tags,
                          placeholder: '标签（逗号分隔，如 发图, 快捷键）',
                          onChange: (e) => setEditing({ ...editing, tags: e.target.value }),
                        })),
                      h('input', {
                        type: 'text',
                        className: 'dsh-uia-input',
                        value: editing.description,
                        placeholder: '简短说明',
                        onChange: (e) => setEditing({ ...editing, description: e.target.value }),
                      }),
                      h('textarea', {
                        className: 'dsh-uia-textarea',
                        value: editing.code,
                        placeholder: 'cua_run_code 脚本代码（可用 {{param}} 占位）',
                        onChange: (e) => setEditing({ ...editing, code: e.target.value }),
                      }),
                      h('div', { className: 'dsh-uia-act-bar', style: { justifyContent: 'flex-end' } },
                        h('button', {
                          type: 'button',
                          className: 'dsh-uia-btn',
                          onClick: () => setEditing(null),
                        }, '取消'),
                        h('button', {
                          type: 'button',
                          className: 'dsh-uia-btn',
                          'data-on': 'true',
                          onClick: () => void onSaveRecipe(),
                        }, '保存'))) : null,
                    !isEditing && open && r.code ? h('pre', { className: 'dsh-uia-code' }, r.code) : null);
                }))))),

        h('div', { className: 'dsh-uia-group' },
          h('div', { className: 'dsh-uia-head' },
            h('div', { className: 'dsh-uia-section', role: 'heading', 'aria-level': 3 }, '应用经验笔记'),
            h('span', { className: 'dsh-uia-meta' }, `${notesTotal} 条笔记`)),
          h('div', { className: 'dsh-uia-card' },
            h('div', { className: 'dsh-uia-item dsh-uia-item-col' },
              h('div', { className: 'dsh-uia-item-top' },
                h('div', { className: 'dsh-uia-copy' },
                  h('span', { className: 'dsh-uia-note' }, noteGroups.length === 0
                    ? (q ? '未找到匹配的应用笔记' : '暂无应用笔记（模型可通过 computer_note 记住各应用快捷键与避坑要点，或手动新增）')
                    : '按应用持久化存储，操控时按需检索（不自动注入系统提示词），支持分类、别名、标记过期与逐条管理')),
                h('div', { className: 'dsh-uia-act-bar' },
                  h('button', {
                    type: 'button',
                    className: 'dsh-uia-btn',
                    title: '手动为指定应用添加一条经验笔记',
                    onClick: () => setNoteForm(noteForm ? null : { app: '', aliases: '', kind: 'general', scene: '', tags: '', note: '' }),
                  }, noteForm ? '收起' : '+ 新增笔记'))),
              noteForm ? h('div', { className: 'dsh-uia-form' },
                h('div', { className: 'dsh-uia-form-row' },
                  h('input', {
                    type: 'text',
                    className: 'dsh-uia-input dsh-uia-input-half',
                    value: noteForm.app,
                    placeholder: '应用名（如 微信、Excel）',
                    onChange: (e) => setNoteForm({ ...noteForm, app: e.target.value }),
                  }),
                  h('input', {
                    type: 'text',
                    className: 'dsh-uia-input dsh-uia-input-half',
                    value: noteForm.aliases,
                    placeholder: '进程/英文别名（如 weixin, WeChat）',
                    onChange: (e) => setNoteForm({ ...noteForm, aliases: e.target.value }),
                  })),
                h('div', { className: 'dsh-uia-form-row' },
                  h('select', {
                    className: 'dsh-uia-input dsh-uia-input-half',
                    value: noteForm.kind,
                    onChange: (e) => setNoteForm({ ...noteForm, kind: e.target.value }),
                  },
                    Object.entries(NOTE_KIND_LABELS).map(([k, label]) => h('option', { key: k, value: k }, `类型：${label}`))),
                  h('input', {
                    type: 'text',
                    className: 'dsh-uia-input dsh-uia-input-half',
                    value: noteForm.tags,
                    placeholder: '标签（逗号分隔，可选）',
                    onChange: (e) => setNoteForm({ ...noteForm, tags: e.target.value }),
                  })),
                h('input', {
                  type: 'text',
                  className: 'dsh-uia-input',
                  value: noteForm.scene,
                  placeholder: '适用场景（如「导出预览 → 选择格式」，可选，最多 64 字）',
                  maxLength: 64,
                  onChange: (e) => setNoteForm({ ...noteForm, scene: e.target.value }),
                }),
                h('input', {
                  type: 'text',
                  className: 'dsh-uia-input',
                  value: noteForm.note,
                  maxLength: 240,
                  placeholder: '已验证的做法 → 如何确认成功（3–240 字，不含业务数据）',
                  onChange: (e) => setNoteForm({ ...noteForm, note: e.target.value }),
                }),
                h('div', { className: 'dsh-uia-act-bar', style: { justifyContent: 'flex-end' } },
                  h('button', {
                    type: 'button',
                    className: 'dsh-uia-btn',
                    onClick: () => setNoteForm(null),
                  }, '取消'),
                  h('button', {
                    type: 'button',
                    className: 'dsh-uia-btn',
                    'data-on': 'true',
                    onClick: () => void onSaveNote(),
                  }, '保存笔记'))) : null,
              noteGroups.length === 0 ? null : h('div', { className: 'dsh-uia-list' },
                noteGroups.map((g) => {
                  const groupItems = Array.isArray(g.items) && g.items.length
                    ? g.items
                    : (g.notes ?? []).map((t) => ({ text: t, kind: 'general', tags: [], hits: 0, stale: false }));
                  const groupAliases = Array.isArray(g.aliases) ? g.aliases : [];
                  return h('div', { key: g.slug || g.app, className: 'dsh-uia-row', style: { flexDirection: 'column', alignItems: 'stretch', gap: '4px' } },
                    h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '10px' } },
                      h('div', { className: 'dsh-uia-row-title' },
                        h('span', null, g.app),
                        groupAliases.map((a) => h('span', { key: `na-${a}`, className: 'dsh-uia-tag' }, a)),
                        h('span', { className: 'dsh-uia-tag' }, `${groupItems.length} 条`)),
                      h('button', {
                        type: 'button',
                        className: 'dsh-uia-del',
                        disabled: g.partial === true,
                        title: g.partial ? '请先清除筛选再清空全部笔记' : `清空 ${g.app} 的全部笔记`,
                        onClick: () => void onDeleteNote(g.app),
                      }, '清空')),
                    h('div', null,
                      groupItems.map((item, i) => h('div', { key: item.id || `${g.slug}-${i}`, className: 'dsh-uia-note-line' },
                        h('span', { style: { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap', flex: 1, opacity: item.stale ? 0.65 : 1 } },
                          h('span', null, `${item.storedIndex ?? i + 1}.`),
                          item.kind && item.kind !== 'general'
                            ? h('span', { className: 'dsh-uia-tag' }, NOTE_KIND_LABELS[item.kind] ?? item.kind)
                            : null,
                          item.scene ? h('strong', null, item.scene + '：') : null,
                          h('span', null, item.text),
                          (item.tags ?? []).map((t) => h('span', { key: `nt-${t}`, className: 'dsh-uia-tag' }, `#${t}`)),
                          Number(item.hits) > 0 ? h('span', { className: 'dsh-uia-tag' }, `有帮助 ${item.hits}`) : null,
                          item.stale ? h('span', { className: 'dsh-uia-tag', style: { color: 'var(--dsw-alias-state-warn-primary)' } }, '已过期') : null),
                        h('div', { className: 'dsh-uia-act-bar', style: { flexShrink: 0 } },
                          h('button', {
                            type: 'button',
                            className: 'dsh-uia-del',
                            title: item.stale ? '恢复为有效状态' : '标记为已过期',
                            onClick: () => void onNoteFeedback(g.app, item.storedIndex ?? i + 1, item.stale ? 'helpful' : 'stale', item.id),
                          }, item.stale ? '恢复' : '标旧'),
                          h('button', {
                            type: 'button',
                            className: 'dsh-uia-del',
                            title: '删除此条笔记',
                            onClick: () => void onDeleteNote(g.app, item.storedIndex ?? i + 1, item.id),
                          }, '×'))))));
                }))))),

        h(PanelFeedback, { notice: fb.notice, error: fb.error, failed: fb.failed }));
    }

    function InstanceView({ panel, connection, onOpenRecipes }) {
      const [key, setKey] = react.useState(0);
      const remount = react.useCallback(() => setKey(n => n + 1), []);
      return h(panel, { key, connection, onOpenRecipes, remount });
    }

    // The host exposes bundle/item/section navigation, but no row-navigation API.
    // Keep one view mounted here and reuse the exact existing row manager rather than
    // guessing a host route or mounting the full notes/recipes payload beside settings.
    function BundleConfigView({ connection }) {
      const [recipesOpen, setRecipesOpen] = react.useState(false);
      return recipesOpen
        ? h('div', { className: 'dsh-uia-cfg' },
          h('div', { className: 'dsh-uia-head' },
            h('button', { type: 'button', className: 'dsh-uia-btn', onClick: () => setRecipesOpen(false) }, '返回插件详情'),
            h('span', { className: 'dsh-uia-section', role: 'heading', 'aria-level': 3 }, '配方与应用笔记')),
          h(InstanceView, { panel: RecipeNotesPanel, connection }))
        : h(InstanceView, { panel: ConfigPanel, connection, onOpenRecipes: () => setRecipesOpen(true) });
    }

    const inject = ['slots', 'connection'];

    function apply(ctx) {
      ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
        name: 'plugins.bundle.config',
        key: PKG,
        order: 40,
      }, () => h(BundleConfigView, { connection: ctx.connection })));
      ctx.slots.inject('plugins.row.config', () => ctx.slots.register({
        name: 'plugins.row.config',
        key: ROW_KEY,
      }, (props) => props?.view === 'summary' ? '管理自动化配方与应用经验笔记。'
        : h(InstanceView, { panel: RecipeNotesPanel, connection: ctx.connection })));
      // Take over the embedded CUA kernel's one-time first-use question with 御屏's own card.
      // The host's official dsh-cua client registers the same selector at priority -1; chain
      // selectors run in ascending priority order, so -10 is evaluated first and wins.
      ctx.inject(['uiSession'], (scope) => {
        scope.slots.inject('conversation.composer', () => scope.slots.register({
          name: 'conversation.composer',
          priority: -10,
          select: selectYupingFirstUse,
          inject: (sessionId) => ({
            keyedHooks: {
              questionCard: (key) => {
                const pending = scope.uiSession.pendingInteractions.getSnapshot().get(sessionId);
                return pending?.kind === 'question' && pending.key === key ? pending : undefined;
              },
            },
            openDetails: () => {
              const navigation = ctx.get('pluginNavigation');
              if (typeof navigation?.openBundle === 'function') navigation.openBundle(PKG);
              else if (typeof navigation?.openList === 'function') navigation.openList();
            },
          }),
        }, YupingFirstUseNotice));
      });
    }

    exports.apply = apply;
    exports.inject = inject;
    return module.exports;
  },
});
