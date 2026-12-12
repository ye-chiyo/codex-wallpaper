import { setTimeout as delay } from "node:timers/promises";

const slot = "__codexWallpaperProjectSwitchSample";

export async function sendWithDeadline(
  page,
  method,
  params,
  timeoutMs = 8_000
) {
  const controller = new AbortController();
  try {
    return await Promise.race([
      page.send(method, params),
      delay(timeoutMs, undefined, { signal: controller.signal }).then(() => {
        throw new Error("Codex 璋冭瘯杩炴帴绛夊緟瓒呮椂");
      }),
    ]);
  } finally {
    controller.abort();
  }
}

async function evaluateExpression(page, expression, timeoutMs) {
  const response = await sendWithDeadline(
    page,
    "Runtime.evaluate",
    {
      expression,
      returnByValue: true,
      awaitPromise: true,
    },
    timeoutMs
  );
  if (response.exceptionDetails) throw new Error("Codex 诊断界面检查失败");
  return response.result.value;
}

export function evaluate(page, fn, ...args) {
  return evaluateExpression(page, `(${fn})(...${JSON.stringify(args)})`);
}

function withSidebar(page, fn, ...args) {
  return evaluateExpression(
    page,
    `(${fn})(${projectSidebar}, ...${JSON.stringify(args)})`
  );
}

// Kept self-contained so the same DOM checks run in a fixture and in Codex.
function projectSidebar(operation, target) {
  if (operation === "conversation") {
    const surfaces = document.querySelectorAll(
      '[data-app-shell-active-page="true"] [data-app-shell-main-surface]'
    );
    const surface = surfaces.length === 1 ? surfaces[0] : null;
    const id = surface
      ?.querySelector("[data-above-composer-conversation-id]")
      ?.getAttribute("data-above-composer-conversation-id");
    const composer = surface?.querySelector("[data-composer-input]");
    return {
      id,
      usable: Boolean(
        composer &&
        !composer.closest('[hidden], [aria-hidden="true"], [inert]') &&
        !composer.disabled &&
        composer.getAttribute("aria-disabled") !== "true"
      ),
    };
  }

  const rowSelector = "[data-app-action-sidebar-thread-row]";
  const listSelector = "[data-app-action-sidebar-project-list-id]";
  const key = (node) => ({
    project: node
      .closest(listSelector)
      ?.getAttribute("data-app-action-sidebar-project-list-id"),
    thread: node.getAttribute("data-app-action-sidebar-thread-id"),
  });
  const selected = (row) =>
    row.getAttribute("data-app-action-sidebar-thread-selected") === "true";
  if (operation !== "target") {
    const rows = [
      ...document.querySelectorAll(
        `[data-slate-sidebar-content] ${listSelector} ${rowSelector}`
      ),
    ];
    if (operation === "active") {
      const active = rows.filter(selected);
      return active.length === 1 ? key(active[0]) : null;
    }
    const projects = [
      ...document.querySelectorAll(
        "[data-slate-sidebar-content] [data-app-action-sidebar-project-row]"
      ),
    ];
    return projects.map((row) => {
      const project = row.getAttribute("data-app-action-sidebar-project-id");
      const items = rows.filter((item) => key(item).project === project);
      return {
        project,
        threads: items.map((item) => ({
          ...key(item),
          selected: selected(item),
        })),
      };
    });
  }
  const matches = document.querySelectorAll(
    `[data-slate-sidebar-content] [data-app-action-sidebar-project-list-id="${CSS.escape(target.project)}"] ` +
      `[data-app-action-sidebar-thread-row][data-app-action-sidebar-thread-id="${CSS.escape(target.thread)}"]`
  );
  const row = matches.length === 1 ? matches[0] : null;
  const button = row?.querySelector("button[data-interactive-row-button]");
  return { row, button, selected: Boolean(row && selected(row)) };
}

function readPoint(read, operation, target, activeSlot) {
  if (activeSlot && !globalThis[activeSlot]) return null;
  if (!document.hasFocus() || document.visibilityState !== "visible")
    return null;
  const { button, status } = read(operation, target);
  if (
    status ||
    !button ||
    button.matches(":disabled") ||
    button.getAttribute("aria-disabled") === "true"
  )
    return null;

  const bounds = button.getBoundingClientRect();
  const x = bounds.x + bounds.width / 2,
    y = bounds.y + bounds.height / 2;
  const hit = document.elementFromPoint(x, y);
  return button.contains(hit) ? { x, y } : null;
}

function projectInteraction(sidebar) {
  return (operation, target, observer) => {
    if (operation === "observe") {
      observer.observe(document.querySelector("[data-slate-sidebar-content]"), {
        subtree: true,
        childList: true,
        attributes: true,
        attributeFilter: ["data-app-action-sidebar-thread-selected"],
      });
      const workspace = document.querySelector("[data-app-shell-workspace]");
      if (workspace)
        observer.observe(workspace, {
          subtree: true,
          childList: true,
          attributes: true,
          attributeFilter: [
            "data-app-shell-active-page",
            "data-above-composer-conversation-id",
            "hidden",
            "inert",
            "aria-hidden",
            "aria-disabled",
            "disabled",
          ],
        });
      return;
    }
    const { button, selected } = sidebar("target", target);
    if (operation === "start")
      return {
        button,
        status: !button
          ? "target-not-available"
          : selected
            ? "target-already-selected"
            : null,
      };

    const usable =
      selected &&
      button &&
      !button.closest('[hidden], [aria-hidden="true"], [inert]') &&
      !button.disabled &&
      button.getAttribute("aria-disabled") !== "true";
    const current = usable ? sidebar("conversation") : null;
    const expected = target.conversation ?? target.thread.split(":").at(-1);
    return {
      feedback: selected,
      ready: current?.usable && current.id === expected,
    };
  };
}

function armSample(
  read,
  slot,
  target,
  timeoutMs,
  manual,
  { observeFrames, trackExpansion, prepareMenu, traceTiming }
) {
  if (globalThis[slot]) return "another-sample-active";
  if (!document.hasFocus() || document.visibilityState !== "visible")
    return "not-foreground";
  const initial = read("start", target);
  const allowsMenu =
    manual &&
    prepareMenu &&
    initial.status === "target-not-available" &&
    read("menu").button;
  if (initial.status && !allowsMenu) return initial.status;

  const controller = new AbortController();
  const options = { capture: true, signal: controller.signal };
  const { promise, resolve } = Promise.withResolvers();
  let started = null,
    feedbackMs = null,
    readyMs = null,
    previousFrame,
    longestFrameMs = null,
    frame,
    bounds,
    stableFrames = 0,
    expansionSettled = false,
    destination;
  const observer = observeFrames ? null : new MutationObserver(() => inspect());
  let timeout = setTimeout(
    () => finish("unhit"),
    manual ? timeoutMs : Math.max(10_000, timeoutMs)
  );
  const sample = {
    result: promise,
    cancel: (status = "cancelled") => finish(status),
  };
  globalThis[slot] = sample;

  function mark(phase, startTime) {
    const name = `codex-wallpaper-project-switch-${phase}`;
    performance.mark(name, { startTime });
    performance.clearMarks(name);
  }

  function finish(status) {
    clearTimeout(timeout);
    observer?.disconnect();
    cancelAnimationFrame(frame);
    controller.abort();
    if (globalThis[slot] === sample) delete globalThis[slot];
    resolve({
      status,
      clock: "click.eventTimeStamp",
      feedbackMs,
      readyMs,
      ...(trackExpansion ? { longestFrameMs } : {}),
      ...(destination ? { destination } : {}),
    });
  }

  function inspect(timestamp) {
    const now = performance.now();
    if (trackExpansion && !expansionSettled && timestamp >= started) {
      if (previousFrame !== undefined)
        longestFrameMs = Math.max(
          longestFrameMs ?? 0,
          timestamp - previousFrame
        );
      previousFrame = timestamp;
    }
    if (now - started >= timeoutMs) {
      finish("timeout");
      return;
    }
    const state = read("timing", target);
    if (state.feedback) feedbackMs ??= Math.max(0, now - started);
    if (state.destination) {
      destination ??= state.destination;
      if (
        state.destination !== destination ||
        (target.destination && state.destination !== target.destination)
      ) {
        finish("destination-changed");
        return;
      }
    }
    if (state.bounds) {
      const still = bounds?.every(
        (value, index) => Math.abs(value - state.bounds[index]) < 0.25
      );
      stableFrames = still && !state.animating ? stableFrames + 1 : 0;
      if (stableFrames >= 2) expansionSettled = true;
      bounds = state.bounds;
    } else {
      stableFrames = 0;
      bounds = undefined;
    }
    if (state.ready && (!trackExpansion || stableFrames >= 2)) {
      readyMs = Math.max(0, now - started);
      if (traceTiming) mark("ready", now);
      finish("completed");
    } else if (observeFrames) {
      frame = requestAnimationFrame(inspect);
    }
  }

  function click(event) {
    if (!event.isTrusted || event.button !== 0) return;
    if (started !== null) {
      finish("repeated-input");
      return;
    }
    if (allowsMenu && read("menu").button?.contains(event.target)) return;
    const { button, status } = read("start", target);
    if (status || !button?.contains(event.target)) {
      finish(
        status === "already-open" || status === "not-collapsed"
          ? status
          : "unhit"
      );
      return;
    }

    started = event.timeStamp;
    if (traceTiming) mark("click", started);
    clearTimeout(timeout);
    timeout = setTimeout(
      () => finish("timeout"),
      Math.max(0, timeoutMs - (performance.now() - started))
    );
    if (observeFrames) {
      frame = requestAnimationFrame(inspect);
    } else {
      read("observe", target, observer);
      queueMicrotask(() => {
        if (!controller.signal.aborted) inspect();
      });
    }
  }

  document.addEventListener("click", click, options);
  document.addEventListener(
    "visibilitychange",
    () => {
      if (document.visibilityState !== "visible") finish("lost-focus");
    },
    options
  );
  window.addEventListener("blur", () => finish("lost-focus"), {
    signal: controller.signal,
  });
  return "armed";
}

async function clickMouse(page, point) {
  for (const type of ["mousePressed", "mouseReleased"]) {
    await sendWithDeadline(page, "Input.dispatchMouseEvent", {
      type,
      ...point,
      button: "left",
      clickCount: 1,
    });
  }
}

export function createProjectSampler(page) {
  return {
    choices: () => evaluate(page, projectSidebar, "choices"),
    active: () => evaluate(page, projectSidebar, "active"),
    bookmark: () =>
      withSidebar(page, (sidebar) => {
        const thread = sidebar("active");
        const conversation = sidebar("conversation");
        return thread && conversation.usable && conversation.id
          ? { ...thread, conversation: conversation.id }
          : null;
      }),
    async reveal(target) {
      return withSidebar(
        page,
        (readSidebar, target) => {
          const button = readSidebar("target", target).button;
          button?.scrollIntoView({ block: "nearest", inline: "nearest" });
          return Boolean(button);
        },
        target
      );
    },
    ...createSampler(page, `(${projectInteraction})(${projectSidebar})`),
  };
}

export function createSampler(page, reader, sampling = {}) {
  const withReader = (fn, ...args) =>
    evaluateExpression(page, `(${fn})(${reader}, ...${JSON.stringify(args)})`);
  return {
    idle: () => evaluate(page, (slot) => !globalThis[slot], slot),
    point: (target) => withReader(readPoint, "start", target),
    read: (operation, target) =>
      withReader(
        (read, operation, target) => read(operation, target),
        operation,
        target
      ),
    async click(operation) {
      const point = await withReader(readPoint, operation);
      if (!point) return false;
      await clickMouse(page, point);
      return true;
    },
    async sample(
      target,
      { timeoutMs = 5_000, manual = false, signal, onArmed, traceTiming } = {}
    ) {
      const invalid = (status) => ({
        status,
        clock: "click.eventTimeStamp",
        feedbackMs: null,
        readyMs: null,
        ...(sampling.trackExpansion ? { longestFrameMs: null } : {}),
      });
      if (signal?.aborted) return invalid("cancelled");
      const armed = await withReader(
        armSample,
        slot,
        target,
        timeoutMs,
        manual,
        { ...sampling, traceTiming }
      );
      if (armed !== "armed")
        return invalid(
          !manual && armed === "target-not-available" ? "unhit" : armed
        );
      const finishSample = (status) =>
        evaluate(
          page,
          (slot, status) => {
            globalThis[slot]?.cancel(status ?? undefined);
          },
          slot,
          status
        ).catch(() => {});
      const cancel = () => finishSample();
      signal?.addEventListener("abort", cancel, { once: true });
      try {
        let finished = false;
        const result = evaluateExpression(
          page,
          `globalThis[${JSON.stringify(slot)}]?.result`,
          Math.max(10_000, timeoutMs) + timeoutMs + 5_000
        ).finally(() => {
          finished = true;
        });
        void result.catch(() => {});
        onArmed?.();
        if (signal?.aborted) await cancel();
        else if (!manual) {
          const point = await withReader(readPoint, "start", target, slot);
          if (signal?.aborted) await cancel();
          else if (!point) await finishSample("unhit");
          else if (!finished) await clickMouse(page, point);
        }
        return (await result) ?? invalid("sample-lost");
      } finally {
        signal?.removeEventListener("abort", cancel);
        await cancel();
      }
    },
  };
}
