import { performance } from "node:perf_hooks";

export interface Clock {
  monotonicMs(): number;
  wallNow(): Date;
  schedule(delayMs: number, callback: () => void): () => void;
}

export class SystemClock implements Clock {
  monotonicMs() {
    return performance.now();
  }

  wallNow() {
    return new Date();
  }

  schedule(delayMs: number, callback: () => void) {
    const timer = setTimeout(callback, delayMs);
    return () => clearTimeout(timer);
  }
}
