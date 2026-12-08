// Dev perf HUD (localStorage.rcPerf = "1"): fps, stream frame cost, long tasks (10 s), heap, list DOM nodes,
// last chat-switch → first paint.
import { useEffect, useState } from "react";
import { streamStore } from "../../state/stream";
import { onPerfSample, perfSamples } from "./perf";

interface HudState {
  fps: number;
  frameMs: number;
  longTasks: number;
  heapMb: number | null;
  nodes: number;
  switchMs: number | null;
}

export function PerfHud(): JSX.Element {
  const [s, setS] = useState<HudState>({ fps: 0, frameMs: 0, longTasks: 0, heapMb: null, nodes: 0, switchMs: null });

  useEffect(() => {
    let frames = 0;
    let raf = 0;
    let last = performance.now();
    let frameMs = 0;
    const longs: number[] = [];
    const loop = () => {
      frames++;
      raf = requestAnimationFrame(loop);
    };
    raf = requestAnimationFrame(loop);

    let po: PerformanceObserver | null = null;
    try {
      po = new PerformanceObserver((list) => {
        for (const e of list.getEntries()) longs.push(e.startTime);
      });
      po.observe({ type: "longtask", buffered: true });
    } catch {
      po = null;
    }

    const offFlush = streamStore.onFlush(() => {
      const t0 = performance.now();
      setTimeout(() => {
        frameMs = frameMs * 0.8 + (performance.now() - t0) * 0.2;
      }, 0);
    });

    const tick = setInterval(() => {
      const now = performance.now();
      const fps = Math.round((frames * 1000) / (now - last));
      frames = 0;
      last = now;
      while (longs.length && longs[0] < now - 10_000) longs.shift();
      const mem = (performance as Performance & { memory?: { usedJSHeapSize: number } }).memory;
      const sw = [...perfSamples()].reverse().find((x) => x.name === "chat-first-paint");
      setS({
        fps,
        frameMs: Math.round(frameMs * 10) / 10,
        longTasks: longs.length,
        heapMb: mem ? Math.round(mem.usedJSHeapSize / 1048576) : null,
        nodes: document.querySelector(".ch-list")?.getElementsByTagName("*").length ?? 0,
        switchMs: sw ? Math.round(sw.ms) : null,
      });
    }, 1000);
    const offSample = onPerfSample(() => {});
    return () => {
      cancelAnimationFrame(raf);
      clearInterval(tick);
      po?.disconnect();
      offFlush();
      offSample();
    };
  }, []);

  return (
    <div className="ch-perf" aria-hidden="true">
      <span>{s.fps} fps</span>
      <span>stream {s.frameMs} ms</span>
      <span className={s.longTasks ? "is-bad" : undefined}>long {s.longTasks}</span>
      {s.heapMb !== null && <span>heap {s.heapMb} MB</span>}
      <span className={s.nodes > 3000 ? "is-bad" : undefined}>dom {s.nodes.toLocaleString()}</span>
      {s.switchMs !== null && <span className={s.switchMs > 150 ? "is-bad" : undefined}>switch {s.switchMs} ms</span>}
    </div>
  );
}
