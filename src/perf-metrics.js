import { performance } from 'node:perf_hooks';

const PHASES = new Set([
  'audit.record', 'audit.encode', 'audit.append', 'audit.compact',
  'overlay.show.rtt', 'overlay.beat.rtt', 'overlay.phase.rtt', 'overlay.shutdown.rtt',
  'overlay.show.worker', 'overlay.beat.worker', 'overlay.phase.worker', 'overlay.shutdown.worker',
  'wgc.queue', 'wgc.ipc', 'wgc.session.acquire', 'wgc.frame.wait', 'wgc.frame.copy',
  'wgc.hash', 'wgc.png.encode', 'wgc.base64',
  'ocr.queue', 'ocr.decode', 'ocr.crop', 'ocr.recognize', 'ocr.merge',
  'wait.authorize', 'wait.poll', 'wait.detect', 'wait.confirm',
  'scene.observe', 'scene.validate', 'scene.invalidate', 'pointer.queue', 'pointer.guard', 'pointer.dispatch',
]);
const COUNTERS = new Set(['wgcRestarts', 'wgcSessionHits', 'wgcSessionMisses', 'wgcNoFreshFrames',
  'ocrRoiHits', 'ocrFullFallbacks', 'sceneFullReads', 'sceneLightReads', 'frameSingleFlightHits', 'ocrSingleFlightHits']);
const PEAK_LIMITS = new Map([['ocrWorkerCount',2],['ocrQueueHighWatermark',64]]);
const LIMITS_MS = Object.freeze([.025, .05, .1, .2, .35, .5, .75, 1, 1.5, 2, 3, 4, 6, 8, 12, 16, 24, 33,
  48, 66, 100, 150, 250, 500, 1000, 2000, 4000, 8000, 16000, 32000, 64000]);
const MAX_MS = 86_400_000;
const round = value => Math.round(value * 1000) / 1000;

function upperPercentile(bins, count, max, rank) {
  let remaining = Math.ceil(rank * count);
  for (let index = 0; index < bins.length; index++) {
    remaining -= bins[index];
    if (remaining <= 0) return Math.min(max, LIMITS_MS[index] ?? max);
  }
  return max;
}

/** In-memory, fixed-key, instance-local counters, disabled unless explicitly enabled. No request
 * labels, parameters, app/session/window IDs, pixel data, persistence, or background work. */
export function createPerfMetrics({ enabled = process.env.DSH_NATIVE_UIA_PERF === '1', clock = () => performance.now() } = {}) {
  if (!enabled) return null;
  const phases = new Map();
  const counters = new Map(), peaks = new Map();
  const increment = (key, amount = 1) => {
    if (!COUNTERS.has(key) || !Number.isSafeInteger(amount) || amount <= 0) return;
    counters.set(key, Math.min(Number.MAX_SAFE_INTEGER, (counters.get(key) ?? 0) + amount));
  };
  const highWater = (key, value) => {
    const cap = PEAK_LIMITS.get(key);
    if (cap === undefined || !Number.isSafeInteger(value) || value < 0 || value > cap) return;
    peaks.set(key, Math.max(peaks.get(key) ?? 0, value));
  };

  const add = (phase, value, failed = false) => {
    if (!PHASES.has(phase) || !Number.isFinite(value) || value < 0) return;
    const ms = Math.min(MAX_MS, value);
    let summary = phases.get(phase);
    if (!summary) {
      summary = { bins: Array(LIMITS_MS.length + 1).fill(0), count: 0, failed: 0, sum: 0, max: 0 };
      phases.set(phase, summary);
    }
    if (summary.count === Number.MAX_SAFE_INTEGER) return;
    const bucket = LIMITS_MS.findIndex(upper => ms <= upper);
    summary.bins[bucket === -1 ? LIMITS_MS.length : bucket]++;
    summary.count++;
    if (failed === true) summary.failed++;
    summary.sum += ms;
    summary.max = Math.max(summary.max, ms);
  };
  return Object.freeze({
    now: clock,
    elapsed: (phase, start, failed = false) => add(phase, clock() - start, failed),
    add, increment, highWater,
    snapshot: () => ({
      unit: 'ms',
      counters: Object.fromEntries(counters),
      highWater: Object.fromEntries(peaks),
      percentileEstimate: 'histogram upper bound',
      phases: Object.fromEntries([...phases].map(([phase, stats]) => [phase, {
        count: stats.count, failed: stats.failed, mean: round(stats.sum / stats.count), max: round(stats.max),
        p50: round(upperPercentile(stats.bins, stats.count, stats.max, .5)),
        p95: round(upperPercentile(stats.bins, stats.count, stats.max, .95)),
        p99: round(upperPercentile(stats.bins, stats.count, stats.max, .99)),
      }])),
    }),
  });
}
