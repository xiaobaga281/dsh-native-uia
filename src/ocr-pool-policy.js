import { availableParallelism, freemem, totalmem } from 'node:os';

const GiB = 1024 ** 3;
export const OCR_RESOURCE_SAMPLE_MS = 1000;
export const OCR_SECONDARY_RETRY_MS = 30_000;
export const OCR_SECONDARY_IDLE_MS = 120_000;

export function resolveOcrWorkerPolicy({ ocrConcurrency, ocrWorkers, envWorkers }) {
  // Keep the old explicit constructor option's precedence for existing callers.
  if (ocrWorkers != null) return { mode: Number(ocrWorkers) === 2 ? 2 : 1, source: 'legacy-option' };
  if (envWorkers !== undefined) return { mode: Number(envWorkers) === 2 ? 2 : 1, source: 'environment' };
  return { mode: ocrConcurrency === 1 || ocrConcurrency === 2 ? ocrConcurrency : 'auto', source: 'config' };
}

export function detectedOcrResources() {
  return { platform: process.platform, parallelism: availableParallelism(),
    totalBytes: totalmem(), freeBytes: freemem() };
}

export function allowsAutomaticOcrSecondary(readResources) {
  try {
    const { platform, parallelism, totalBytes, freeBytes } = readResources();
    return platform === 'win32' && Number.isSafeInteger(parallelism) && parallelism >= 8 &&
      Number.isSafeInteger(totalBytes) && totalBytes >= 8 * GiB &&
      Number.isSafeInteger(freeBytes) && freeBytes <= totalBytes &&
      freeBytes >= Math.max(2 * GiB, totalBytes / 8);
  } catch {
    return false; // Unknown pressure never turns on extra native workers.
  }
}
