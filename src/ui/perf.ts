import { appendFileSync, writeFileSync } from "node:fs";

/**
 * Timing log for tracking down lag, written once a second to the file named by
 * FIX_STORAGE_PERF. Off (and free) unless that variable is set.
 */
const file = process.env.FIX_STORAGE_PERF;
export const perfOn = Boolean(file);

type Stat = { n: number; sum: number; max: number };
const stats = new Map<string, Stat>();
const counts = new Map<string, number>();
let extra: () => Record<string, unknown> = () => ({});

export function perfTime(name: string, ms: number) {
  if (!file) return;
  const s = stats.get(name) ?? { n: 0, sum: 0, max: 0 };
  s.n++;
  s.sum += ms;
  s.max = Math.max(s.max, ms);
  stats.set(name, s);
}

export function perfCount(name: string) {
  if (!file) return;
  counts.set(name, (counts.get(name) ?? 0) + 1);
}

export function perfExtra(fn: () => Record<string, unknown>) {
  extra = fn;
}

/** Times a call. */
export function timed<T>(name: string, fn: () => T): T {
  if (!file) return fn();
  const t = performance.now();
  try {
    return fn();
  } finally {
    perfTime(name, performance.now() - t);
  }
}

if (file) {
  writeFileSync(file, "");
  // Event-loop lag: how late a 10ms timer fires.
  let expected = performance.now() + 10;
  const tick = () => {
    const now = performance.now();
    perfTime("loop.lag", Math.max(0, now - expected));
    expected = now + 10;
    setTimeout(tick, 10).unref();
  };
  setTimeout(tick, 10).unref();
  setInterval(() => {
    const out: Record<string, unknown> = { t: Math.round(performance.now()) };
    for (const [k, s] of stats) out[k] = `n=${s.n} avg=${(s.sum / s.n).toFixed(1)} max=${s.max.toFixed(1)}`;
    for (const [k, c] of counts) out[k] = c;
    try {
      Object.assign(out, extra());
    } catch (error) {
      out.extraError = String(error);
    }
    appendFileSync(file, JSON.stringify(out) + "\n");
    stats.clear();
    counts.clear();
  }, 1000).unref();
}
