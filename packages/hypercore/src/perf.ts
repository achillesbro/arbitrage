import { performance } from "node:perf_hooks";

export function mark(name: string) {
  performance.mark(name);
}

export function measure(name: string, start: string, end: string) {
  try {
    performance.measure(name, start, end);
  } catch {
    // Ignore if marks don't exist
  }
}

export function since(start: string): number {
  try {
    const m = performance.measure("tmp", start, performance.now().toString());
    return m.duration;
  } catch {
    return 0;
  }
}

export function getMeasurements(): Array<{ name: string; duration: number }> {
  const entries = performance.getEntriesByType("measure");
  return entries.map((e) => ({
    name: e.name,
    duration: e.duration,
  }));
}
