import { evaluate } from "./project-switch-sampler.mjs";

export const isolationStates = {
  A: { full: true, playing: true },
  B: { full: true, playing: false },
  C: { full: false, playing: true },
  D: { full: false, playing: false },
};
export const isolationContrasts = ["A-B", "C-D", "A-C", "B-D"];
export const isolationGroups = [
  "chat",
  "project-sidebar",
  "settings-relations",
];

export function isolationOrder(index, firstState, contrast) {
  const states = contrast ? contrast.split("-") : ["A", "C", "B", "D"];
  // Keep B/D adjacent so both paused samples can use the same presented frame.
  if (firstState === states[1] || firstState === states[3]) states.reverse();
  if (states[0] !== firstState) states.push(...states.splice(0, 2));
  if (!contrast && index % 4 >= 2) states.push(...states.splice(0, 2));
  return index % 2 ? states.reverse() : states;
}

const session = "__codexWallpaperProjectIsolation";
const videoSelector =
  "#codex-wallpaper-p1 [data-codex-wallpaper-layer] .media:not(.staged) video";

export function readProjectPlayback(page, paused) {
  return evaluate(
    page,
    async (selector, paused) => {
      const videos = document.querySelectorAll(selector);
      if (videos.length !== 1) return null;
      const video = videos[0];
      if (paused === true) video.pause();
      if (paused === false && video.paused) await video.play();
      return video.paused;
    },
    videoSelector,
    paused ?? null
  );
}

async function inPage(key, videoSelector, action, options) {
  const findVideo = () => document.querySelector(videoSelector);
  const original = globalThis[key];
  if (action === "start") {
    if (original) return { error: "存在未清理的样式隔离状态" };
    const style = document.getElementById("codex-wallpaper-p1-style");
    const video = findVideo();
    if (
      !style?.sheet ||
      !video ||
      document.querySelectorAll(videoSelector).length !== 1 ||
      video.readyState < 2 ||
      !video.videoWidth ||
      !video.videoHeight ||
      !video.requestVideoFrameCallback ||
      !video.getVideoPlaybackQuality().totalVideoFrames
    )
      return { error: "隔离需要已呈现画面的单一原生视频和完整壁纸样式" };

    const styleText = style.textContent;
    if (options.expectedStyleHash) {
      const bytes = new TextEncoder().encode(styleText.replace(/\r\n/g, "\n"));
      const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
      if (
        [...hash].map((byte) => byte.toString(16).padStart(2, "0")).join("") !==
        options.expectedStyleHash
      )
        return { error: "当前壁纸样式文本与候选不匹配" };
    }
    const sheet = style.sheet;
    const parsed = new CSSStyleSheet();
    parsed.replaceSync(styleText);
    const sidebarSelectors = new Set(
      Array.from(parsed.cssRules)
        .filter((rule) =>
          rule.style
            ?.getPropertyValue("backdrop-filter")
            .includes("--codex-wallpaper-project-sidebar-blur")
        )
        .map((rule) => rule.selectorText)
    );

    // Replay the runtime's appearance bindings only on the detached template.
    // Other declarations, selectors, and grouping rules must still match in full.
    const { settings = {} } = JSON.parse(
      localStorage.getItem("codex-wallpaper-p1-config")
    );
    const surface = Math.max(
      20,
      Math.min(100, Number(settings.surfaceOpacity) || 72)
    );
    const appearance = { "surface-opacity": `${surface}%` };
    for (const [area, factor] of Object.entries({
      chat: 0.25,
      left: 1,
      sidebar: 1,
      right: 0,
    })) {
      const override = settings.surfaceOverrides?.[area];
      const value =
        override != null && Number.isFinite(Number(override))
          ? Math.max(0, Math.min(100, Number(override)))
          : Math.min(100, Math.round(surface * factor));
      appearance[`${area}-opacity`] = `${value}%`;
    }
    for (const area of [
      "settings",
      "settings-glass",
      "settings-canvas",
      "settings-card",
    ])
      appearance[`${area}-opacity`] = "0%";
    for (const [area, configKey] of Object.entries({
      settings: "interfaceBlur",
      chat: "chatBlur",
      right: "rightBlur",
      "project-sidebar": "projectSidebarBlur",
    })) {
      const pixels = Math.max(
        0,
        Math.min(24, Number(settings[configKey]) || 0)
      );
      appearance[`${area}-blur`] = pixels > 0 ? `blur(${pixels}px)` : "none";
    }
    const token =
      /var\(--codex-wallpaper-((?:surface|chat|left|sidebar|right|settings(?:-canvas|-card|-glass)?)-opacity|(?:settings|chat|right|project-sidebar)-blur)\)/g;
    function verifyBindings(templates, rules) {
      if (templates.length !== rules.length) return false;
      for (const [index, template] of Array.from(templates).entries()) {
        const live = rules[index];
        for (const property of Array.from(template.style ?? [])) {
          const source = template.style.getPropertyValue(property);
          const effective = source.replace(
            token,
            (_, name) => appearance[name]
          );
          if (effective === source) continue;
          template.style.setProperty(
            property,
            effective,
            template.style.getPropertyPriority(property)
          );
        }
        if (
          template.cssRules &&
          (!live.cssRules || !verifyBindings(template.cssRules, live.cssRules))
        )
          return false;
        if (template.cssText !== live.cssText) return false;
      }
      return true;
    }
    const css = Array.from(sheet.cssRules, (rule) => rule.cssText);
    if (sheet.disabled || !verifyBindings(parsed.cssRules, sheet.cssRules))
      return { error: "当前壁纸样式已有临时改动" };

    function inGroup(selector) {
      if (options.group === "project-sidebar")
        return (
          sidebarSelectors.has(selector) &&
          /data-app-navigation-rail|data-slate-sidebar-content/.test(selector)
        );
      if (!selector.includes(":has(")) return false;
      if (options.group === "settings-relations")
        return /data-settings-nav-scroll-container|Open profile menu/.test(
          selector
        );
      return (
        /data-composer-surface-variant|app-shell-main-content-layout|app-shell-content-fade|data-thread-scroll-footer|data-app-shell-surface-backing/.test(
          selector
        ) && !/right-panel|data-app-shell-trailing-sidebar/.test(selector)
      );
    }
    const rules = Array.from(sheet.cssRules).flatMap((rule, index) => {
      if (!rule.selectorText || !inGroup(rule.selectorText)) return [];
      return [
        {
          index,
          rule,
          property:
            options.group === "project-sidebar" ? "backdrop-filter" : null,
          selector: rule.selectorText,
          declarations: rule.style.cssText,
          css: rule.cssText,
        },
      ];
    });
    const selected = options.rules
      ? options.rules.map((index) => rules.find((rule) => rule.index === index))
      : rules;
    if (!selected.length || selected.some((rule) => !rule))
      return {
        error: "待测样式组为空或规则编号与当前候选不符",
        availableRules: rules.map(({ index, selector }) => ({
          index,
          selector,
        })),
      };
    if (options.replacement && (selected.length !== 1 || selected[0].property))
      return { error: "替换选择器需要指定一条关系规则" };
    const change = new AbortController();
    const state = {
      style,
      sheet,
      css,
      video,
      selected,
      change,
      activity: 0,
      full: true,
      source: video.currentSrc,
      stream: video.srcObject,
      paused: video.paused,
      dimensions: [video.videoWidth, video.videoHeight],
      layer: video.closest("[data-codex-wallpaper-layer]"),
      replacement: options.replacement,
    };
    globalThis[key] = state;
    for (const type of ["play", "pause", "emptied", "seeking"])
      video.addEventListener(
        type,
        () => {
          if (type !== "seeking" || video.paused) state.activity++;
        },
        { signal: change.signal }
      );
    return {
      originalPaused: video.paused,
      availableRules: rules.map(({ index, selector }) => ({ index, selector })),
      changes: selected.map(({ index, css, property }) => ({
        index,
        css,
        property,
      })),
    };
  }
  if (!original) return { error: "样式隔离状态已丢失" };

  const { style, sheet, css, video, layer, selected, replacement } = original;
  const sameVideo = () =>
    findVideo() === video &&
    document.querySelectorAll(videoSelector).length === 1 &&
    video.closest("[data-codex-wallpaper-layer]") === layer &&
    video.currentSrc === original.source &&
    video.srcObject === original.stream;
  const activeSheet = () =>
    style.isConnected && style.sheet === sheet && !sheet.disabled;
  const sheetMatches = () => {
    if (!activeSheet() || sheet.cssRules.length !== css.length) return false;
    return Array.from(sheet.cssRules).every((rule, index) => {
      const modified =
        !original.full && selected.find((entry) => entry.index === index);
      return rule.cssText === (modified ? modified.modifiedCss : css[index]);
    });
  };
  function apply(full) {
    for (const entry of selected) {
      const { rule, property, selector, declarations } = entry;
      if (property) {
        if (full) rule.style.cssText = declarations;
        else rule.style.removeProperty(property);
      } else {
        rule.selectorText = full ? selector : (replacement ?? ":not(*)");
      }
      entry.modifiedCss = rule.cssText;
    }
    original.full = full;
  }
  if (action === "restore") {
    let temporaryStylesRemoved = false;
    let originalPlayback = false;
    try {
      apply(true);
      temporaryStylesRemoved = sheetMatches();
    } finally {
      original.change.abort();
      try {
        if (sameVideo()) {
          if (original.paused) video.pause();
          else if (video.paused) await video.play();
          originalPlayback = video.paused === original.paused;
        }
      } finally {
        delete globalThis[key];
      }
    }
    return { temporaryStylesRemoved, originalPlayback };
  }
  if (!sameVideo() || !sheetMatches())
    return {
      contextChanged: true,
      error: "视频元素、素材、壁纸层或样式表已改变",
    };
  if (action === "apply") {
    apply(options.full);
    if (
      !options.full &&
      selected.some((entry) => entry.modifiedCss === entry.css)
    )
      return { error: "指定变体未实际改变全部待测规则" };
    if (options.playing && video.paused) await video.play();
    if (!options.playing) video.pause();
    return {
      applied: selected.map(({ index, rule }) => ({
        index,
        css: rule.cssText,
      })),
    };
  }

  const frames = await new Promise((resolve) => {
    let request,
      callbacks = 0,
      first,
      last,
      deadline;
    const started = performance.now();
    const observationMs = 250;
    const count = (_, { presentedFrames }) => {
      first ??= presentedFrames;
      last = presentedFrames;
      callbacks++;
      if (options.playing && performance.now() - started >= observationMs)
        finish();
      else request = video.requestVideoFrameCallback(count);
    };
    request = video.requestVideoFrameCallback(count);
    const minimum = setTimeout(() => {
      if (!options.playing || callbacks) finish();
    }, observationMs);
    if (options.playing)
      deadline = setTimeout(
        finish,
        Math.max(observationMs, options.frameTimeoutMs)
      );
    function finish() {
      clearTimeout(minimum);
      clearTimeout(deadline);
      video.cancelVideoFrameCallback(request);
      resolve({
        callbacks,
        first: first ?? null,
        last: last ?? null,
        observedMs: performance.now() - started,
      });
    }
  });
  const sameDimensions =
    video.videoWidth === original.dimensions[0] &&
    video.videoHeight === original.dimensions[1];
  const framesMatch = options.playing
    ? frames.callbacks > 0
    : frames.callbacks === 0;
  const mediaTime = video.currentTime;
  const retainedFrame =
    options.playing ||
    options.pausedAt === undefined ||
    Math.abs(mediaTime - options.pausedAt) < 0.001;
  const contextChanged =
    !sameVideo() ||
    !sameDimensions ||
    !sheetMatches() ||
    original.full !== options.full;
  const valid =
    !contextChanged &&
    video.paused !== options.playing &&
    !video.seeking &&
    video.readyState >= 2 &&
    framesMatch &&
    retainedFrame &&
    video.checkVisibility({
      opacityProperty: true,
      visibilityProperty: true,
    }) &&
    (options.activity === null || original.activity === options.activity);

  const active = document.querySelector(
    '[data-app-shell-active-page="true"] [data-app-shell-main-surface]'
  );
  const appearance = {};
  for (const [name, node, pseudo] of [
    ["wallpaper", layer],
    ["video", video],
    ["chatBlur", video.closest("#codex-wallpaper-p1"), "::after"],
    ["sidebar", document.querySelector("[data-slate-sidebar-content]")],
    ["navigation", document.querySelector("[data-app-navigation-rail]")],
    ["main", active],
    ["chat", active?.querySelector("[data-app-shell-main-content-layout]")],
    ["composer", active?.querySelector("[data-composer-surface-variant]")],
    ["scroll", active?.querySelector("[data-app-action-timeline-scroll]")],
  ]) {
    if (!node) continue;
    const computed = getComputedStyle(node, pseudo);
    const box = node.getBoundingClientRect();
    appearance[name] = {
      bounds: [box.x, box.y, box.width, box.height].map(
        (dimension) => Math.round(dimension * 10) / 10
      ),
      styles: Object.fromEntries(
        [
          "display",
          "visibility",
          "opacity",
          "position",
          "anchor-name",
          "background-color",
          "background-image",
          "mask-image",
          "backdrop-filter",
          "object-fit",
          "border-inline-start-width",
          "inset",
          "z-index",
        ].map((property) => {
          const value = computed.getPropertyValue(property);
          return [property, /url\(/i.test(value) ? "url(omitted)" : value];
        })
      ),
    };
  }
  const matches = selected
    .filter((entry) => !entry.property)
    .map(({ index, selector }) => {
      const query = (css) => [
        ...document.querySelectorAll(css.replace(/::(?:before|after)\b/g, "")),
      ];
      const originalNodes = query(selector);
      const replacementNodes = replacement ? query(replacement) : null;
      return {
        index,
        original: originalNodes.length,
        equivalent:
          replacementNodes &&
          originalNodes.length === replacementNodes.length &&
          originalNodes.every((node, i) => node === replacementNodes[i]),
      };
    });
  return {
    valid,
    contextChanged,
    sameVideo: sameVideo(),
    sameDimensions,
    paused: video.paused,
    mediaTime,
    retainedFrame,
    activity: original.activity,
    full: original.full,
    frames,
    appearance,
    matches,
    ...(valid ? {} : { error: "未核验样式、同一视频或预期出帧状态" }),
  };
}

export function createProjectIsolation(page) {
  return (action, options) =>
    evaluate(page, inPage, session, videoSelector, action, options ?? null);
}
