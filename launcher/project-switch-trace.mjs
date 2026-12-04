import { mkdir, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { sendWithDeadline } from "./project-switch-sampler.mjs";

const eventsToKeep = new Set([
  "EventDispatch",
  "RunTask",
  "FunctionCall",
  "RunMicrotasks",
  "EvaluateScript",
  "TimerFire",
  "FireAnimationFrame",
  "UpdateLayoutTree",
  "Layout",
  "PrePaint",
  "Paint",
  "Commit",
  "CompositeLayers",
  "BeginFrame",
  "DrawFrame",
  "HitTest",
  "GPUTask",
  "RasterTask",
]);
const mouseEvents = new Set([
  "click",
  "mousedown",
  "mouseup",
  "pointerdown",
  "pointerup",
]);
const clickMark = "codex-wallpaper-project-switch-click";
const readyMark = "codex-wallpaper-project-switch-ready";

function traceStats(events, start, end) {
  const durations = events
    .map(({ ts, dur }) => Math.min(ts + dur, end) - Math.max(ts, start))
    .filter((duration) => duration > 0);
  return {
    count: durations.length,
    totalMs: durations.reduce((total, duration) => total + duration, 0) / 1000,
    longestMs:
      durations.reduce((max, duration) => Math.max(max, duration), 0) / 1000,
  };
}

function summarizeProjectTrace(events) {
  const clicks = events.filter((event) => event.name === clickMark);
  const ready = events.filter((event) => event.name === readyMark);
  if (clicks.length !== 1 || ready.length !== 1)
    return {
      boundary: "missing-or-ambiguous",
      clickMarks: clicks.length,
      readyMarks: ready.length,
    };
  const [start] = clicks;
  const [end] = ready;
  const sameThread = ({ pid, tid }) => pid === start.pid && tid === start.tid;
  if (!sameThread(end) || end.ts < start.ts) return { boundary: "invalid" };
  const dispatch = events.filter(
    (event) =>
      sameThread(event) &&
      event.args?.data?.type === "click" &&
      event.ts >= start.ts &&
      event.ts <= end.ts
  );
  const renderer = Object.fromEntries(
    [...eventsToKeep]
      .filter((name) =>
        [
          "UpdateLayoutTree",
          "Layout",
          "PrePaint",
          "Paint",
          "Commit",
          "CompositeLayers",
        ].includes(name)
      )
      .map((name) => {
        return [
          name,
          traceStats(
            events.filter((event) => event.name === name && sameThread(event)),
            start.ts,
            end.ts
          ),
        ];
      })
  );
  const workers = Map.groupBy(
    events.filter(
      (event) =>
        event.pid === start.pid &&
        event.tid !== start.tid &&
        event.ts < end.ts &&
        event.ts + event.dur > start.ts &&
        [
          "RasterTask",
          "DrawFrame",
          "Paint",
          "Commit",
          "CompositeLayers",
        ].includes(event.name)
    ),
    ({ tid, name }) => `${tid}:${name}`
  );
  return {
    boundary: "user-timing-marks",
    clickTsUs: start.ts,
    readyTsUs: end.ts,
    intervalMs: (end.ts - start.ts) / 1000,
    rendererThread: { pid: start.pid, tid: start.tid },
    clickDispatchMs: dispatch.length === 1 ? dispatch[0].dur / 1000 : null,
    renderer,
    sameProcessRenderingThreads: [...workers.values()].map((events) => ({
      tid: events[0].tid,
      name: events[0].name,
      ...traceStats(events, start.ts, end.ts),
    })),
  };
}

export function makeProjectSwitchTracer(
  page,
  directory,
  scenario = "project-switch"
) {
  let capture;
  page.on("Tracing.dataCollected", ({ value }) => {
    if (!capture) return;
    for (const event of value) {
      const mark = event.name === clickMark || event.name === readyMark;
      if (!mark && (event.ph !== "X" || !eventsToKeep.has(event.name)))
        continue;
      const { name, cat, ts, dur, ph, pid, tid } = event;
      const type = event.args?.data?.type;
      const elementCount =
        event.args?.endData?.elementCount ?? event.args?.data?.elementCount;
      capture.events.push({
        name,
        cat,
        ts,
        dur,
        ph,
        pid,
        tid,
        ...(name === "EventDispatch" && mouseEvents.has(type)
          ? { args: { data: { type } } }
          : {}),
        ...(name === "UpdateLayoutTree" && Number.isFinite(elementCount)
          ? { args: { data: { elementCount } } }
          : {}),
      });
    }
  });
  page.on("Tracing.tracingComplete", () => capture?.complete.resolve());
  page.onClose(() => {
    if (!capture) return;
    capture.closed = true;
    capture.complete.resolve();
  });

  return async (operation, { startedAt, pair, state }) => {
    const complete = Promise.withResolvers();
    capture = { complete, events: [] };
    try {
      await sendWithDeadline(page, "Tracing.start", {
        transferMode: "ReportEvents",
        categories: `devtools.timeline,disabled-by-default-devtools.timeline.frame,cc${scenario === "project-switch" ? ",blink.user_timing" : ""}`,
      });
      let result;
      try {
        result = await operation();
      } finally {
        try {
          await sendWithDeadline(page, "Tracing.end");
        } catch (error) {
          await sendWithDeadline(page, "Tracing.end", {}, 1_000).catch(
            () => {}
          );
          throw error;
        }
        const deadline = new AbortController();
        try {
          await Promise.race([
            complete.promise,
            delay(5_000, undefined, { signal: deadline.signal }).then(() => {
              throw new Error("未收到性能轨迹结束事件");
            }),
          ]);
        } finally {
          deadline.abort();
        }
      }
      if (capture.closed) throw new Error("连接断开，性能轨迹未收完");
      const file = join(
        directory,
        `${scenario}-trace-${startedAt.replace(/[:.]/g, "-")}-${pair}-${state}.json`
      );
      await mkdir(directory, { recursive: true });
      await writeFile(
        file,
        JSON.stringify({
          traceEvents: capture.events,
          displayTimeUnit: "ms",
        }) + "\n",
        "utf8"
      );
      return {
        ...result,
        trace: basename(file),
        ...(scenario === "project-switch"
          ? { traceSummary: summarizeProjectTrace(capture.events) }
          : {}),
      };
    } finally {
      capture = null;
    }
  };
}
