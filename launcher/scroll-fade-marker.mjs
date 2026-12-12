export const scrollFadeMarkerAttribute = "data-codex-wallpaper-scroll-fade";
export const scrollFadeMarkerSlot = "__codexWallpaperScrollFadeMarker";
export const scrollFadeOriginalSelector =
  'body [data-app-shell-main-content-layout] :has(> [aria-hidden="true"][class*="--app-shell-content-fade,"]) [data-app-action-timeline-scroll]';
export const scrollFadeCandidateSelector =
  "body [data-app-shell-main-content-layout] [data-codex-wallpaper-scroll-fade][data-codex-wallpaper-scroll-fade] [data-app-action-timeline-scroll]";

// Kept self-contained so the same implementation can run in a fixture and in
// the already-verified Codex window. It only writes the marker attribute.
export function installScrollFadeMarker(slot, attribute) {
  const previous = globalThis[slot];
  if (previous?.stop) previous.stop();
  delete globalThis[slot];

  const fadeSelector =
    "[aria-hidden='true'][class*='--app-shell-content-fade,']";
  const layoutSelector = "[data-app-shell-main-content-layout]";
  const markedSelector = `[${attribute}]`;
  const tracked = new Set();
  const pending = new Set();
  const stats = {
    batches: 0,
    records: 0,
    checked: 0,
    writes: 0,
    initialWrites: 0,
    initialFades: 0,
    initialWrappers: 0,
    maxPending: 0,
    callbackMs: 0,
    maxCallbackMs: 0,
  };

  const eligible = (wrapper) => {
    if (!(wrapper instanceof Element) || !wrapper.isConnected) return false;
    const layout = wrapper.parentElement?.closest(layoutSelector);
    if (!layout || !document.body?.contains(layout)) return false;
    for (const child of wrapper.children)
      if (child.matches(fadeSelector)) return true;
    return false;
  };

  const sync = (wrapper) => {
    if (!(wrapper instanceof Element)) return;
    stats.checked++;
    const shouldMark = eligible(wrapper);
    const marked = wrapper.hasAttribute(attribute);
    if (shouldMark === marked) return;
    if (shouldMark) wrapper.setAttribute(attribute, "");
    else wrapper.removeAttribute(attribute);
    stats.writes++;
    if (shouldMark) tracked.add(wrapper);
    else tracked.delete(wrapper);
  };

  const queueFadeParents = (root) => {
    if (!(root instanceof Element)) return;
    if (root.matches(fadeSelector) && root.parentElement)
      pending.add(root.parentElement);
    for (const fade of root.querySelectorAll(fadeSelector))
      if (fade.parentElement) pending.add(fade.parentElement);
  };

  const queueRemoved = (root) => {
    if (!(root instanceof Element)) return;
    for (const wrapper of tracked)
      if (root === wrapper || root.contains(wrapper)) pending.add(wrapper);
  };

  const process = () => {
    stats.batches++;
    stats.maxPending = Math.max(stats.maxPending, pending.size);
    const started = performance.now();
    for (const wrapper of pending) sync(wrapper);
    pending.clear();
    const elapsed = performance.now() - started;
    stats.callbackMs += elapsed;
    stats.maxCallbackMs = Math.max(stats.maxCallbackMs, elapsed);
  };

  const observer = new MutationObserver((records) => {
    stats.records += records.length;
    for (const record of records) {
      if (record.type === "attributes") {
        const target = record.target;
        if (!(target instanceof Element)) continue;
        if (
          record.attributeName === "class" ||
          record.attributeName === "aria-hidden"
        ) {
          const parent = target.parentElement;
          if (
            parent &&
            (target.matches(fadeSelector) || parent.hasAttribute(attribute))
          )
            pending.add(parent);
        } else if (
          record.attributeName === "data-app-shell-main-content-layout"
        ) {
          for (const wrapper of tracked)
            if (target === wrapper || target.contains(wrapper))
              pending.add(wrapper);
          if (target.hasAttribute(attribute)) pending.add(target);
          queueFadeParents(target);
        }
        continue;
      }
      if (record.type !== "childList") continue;
      const target = record.target;
      if (target instanceof Element) pending.add(target);
      for (const added of record.addedNodes) {
        if (!(added instanceof Element)) continue;
        queueFadeParents(added);
        if (added.matches(fadeSelector) && added.parentElement)
          pending.add(added.parentElement);
      }
      for (const removed of record.removedNodes) queueRemoved(removed);
    }
    process();
  });

  try {
    if (!document.body) throw new Error("scroll fade marker needs a body");
    observer.observe(document.documentElement, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: [
        "class",
        "aria-hidden",
        "data-app-shell-main-content-layout",
      ],
    });
    const initial = new Set();
    for (const fade of document.querySelectorAll(fadeSelector)) {
      stats.initialFades++;
      if (fade.parentElement) initial.add(fade.parentElement);
    }
    stats.initialWrappers = initial.size;
    for (const wrapper of initial) sync(wrapper);
    stats.initialWrites = stats.writes;
  } catch (error) {
    observer.disconnect();
    for (const wrapper of tracked) wrapper.removeAttribute(attribute);
    for (const node of document.querySelectorAll(markedSelector))
      node.removeAttribute(attribute);
    tracked.clear();
    pending.clear();
    throw error;
  }

  const controller = {
    stop() {
      if (controller.stopped) return;
      controller.stopped = true;
      observer.disconnect();
      for (const wrapper of tracked) wrapper.removeAttribute(attribute);
      tracked.clear();
      for (const node of document.querySelectorAll(markedSelector))
        node.removeAttribute(attribute);
      pending.clear();
      if (globalThis[slot] === controller) delete globalThis[slot];
    },
    stats() {
      return {
        ...stats,
        active: !controller.stopped,
        marked: document.querySelectorAll(markedSelector).length,
        tracked: tracked.size,
      };
    },
  };
  globalThis[slot] = controller;
  return controller.stats();
}
