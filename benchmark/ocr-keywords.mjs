// OCR accuracy probe: same real 2560x1600 desktop PNG at upscale 1 vs 2, keyword recall.
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { VisionDaemon } from '../src/vision-daemon.js';

const KEYWORDS = ['Windows PowerShell', 'IntelliJ IDEA', 'WorkBuddy', '腾讯会议', '豆包', 'Yu Ping', 'SpeedReady', '2026'];
const v = new VisionDaemon();
try {
  const shot = await v.screenCapture({ outPath: join(tmpdir(), 'yp-accuracy.png'), monitor: 'primary', maxDim: 2560 });
  const res = {};
  for (const up of [1, 2, 3]) {
    const t0 = Date.now();
    const r = await v.ocrFile(shot.path, { lang: 'auto', upscale: up });
    const ms = Date.now() - t0;
    const text = r.lines.map((l) => l.text).join(' | ').replace(/\s+/g, '');
    const hits = KEYWORDS.filter((k) => text.toLowerCase().includes(k.toLowerCase().replace(/\s+/g, '')));
    res[up] = { ms, lines: r.lines.length, hits };
    console.log(`upscale=${up}: ${ms}ms lines=${r.lines.length} keywordHits=${hits.length}/${KEYWORDS.length} ${JSON.stringify(hits)}`);
  }
  console.log('all text upscale=1:', JSON.stringify(res[1].hits));
} finally {
  v.dispose();
}
process.exit(0);
