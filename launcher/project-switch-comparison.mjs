import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { createProjectSampler, evaluate } from "./project-switch-sampler.mjs";
import { summarizeDiagnosis } from "./project-switch-report.mjs";
import {
  createProjectIsolation,
  isolationOrder,
  isolationStates,
  readProjectPlayback,
} from "./project-switch-isolation.mjs";
import {
  createNativeDiagnosis,
  nativeScenes,
} from "./native-interaction-diagnosis.mjs";

const sessionKey = "__codexWallpaperProjectSwitchSession";

export function sameThread(a, b) {
  return Boolean(a && b && a.project === b.project && a.thread === b.thread);
}

export function readWallpaper(page) {
  return evaluate(page, async () => {
    const api = globalThis.__codexWallpaperApi;
    const state = api?.state?.();
    const config = localStorage.getItem("codex-wallpaper-p1-config");
    if (!state || !config) return null;
    const data = JSON.parse(config);
    const fingerprint = await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(config)
    );
    const renderer =
      document
        .querySelector(
          "#codex-wallpaper-p1 .media:not(.staged) :is(video, canvas, iframe, img)"
        )
        ?.tagName.toLowerCase() ?? null;
    const root = document.documentElement;
    return {
      identity: api.identity(),
      digest: [...new Uint8Array(fingerprint)]
        .map((byte) => byte.toString(16).padStart(2, "0"))
        .join(""),
      focus: document.hasFocus() && document.visibilityState === "visible",
      window: {
        width: innerWidth,
        height: innerHeight,
        dpr: devicePixelRatio,
        theme: root.dataset.theme ?? getComputedStyle(root).colorScheme,
      },
      enabled: state.state === "enabled",
      presentation: api.startupPresentation(),
      layers: state.backgroundLayers,
      styles: state.styles,
      controls: state.controls,
      players: state.playerCount,
      asset: { kind: state.activeKind, id: state.activeId },
      renderer,
      settings: Object.fromEntries(
        Object.entries(data.settings ?? {}).filter(
          ([key, value]) =>
            /^(?:fps|opacity|blur|brightness|contrast|quality|dim|.*Blur|.*Opacity|videoFit|sceneFit)$/.test(
              key
            ) && ["number", "boolean", "string"].includes(typeof value)
        )
      ),
    };
  });
}

function wallMatches(
  actual,
  initial,
  enabled,
  signature = initial.enabled ? initial : null
) {
  if (
    !actual ||
    actual.enabled !== enabled ||
    actual.digest !== initial.digest ||
    JSON.stringify(actual.asset) !== JSON.stringify(initial.asset) ||
    actual.identity.runtimeHash !== initial.identity.runtimeHash ||
    actual.identity.styleHash !== initial.identity.styleHash
  )
    return false;
  if (enabled)
    return (
      actual.presentation === "visible" &&
      actual.layers === 1 &&
      actual.styles === 1 &&
      actual.controls > 0 &&
      (!signature ||
        (actual.renderer === signature.renderer &&
          actual.players === signature.players))
    );
  return (
    actual.layers === 0 &&
    actual.styles === 0 &&
    actual.controls === 0 &&
    actual.players === 0
  );
}

async function setWallpaper(page, enabled) {
  await evaluate(
    page,
    (enabled) => {
      const api = globalThis.__codexWallpaperApi;
      return enabled ? api.enable(false) : api.disable(false);
    },
    enabled
  );
}

async function pause(ms, signal) {
  if (ms > 0) await delay(ms, undefined, { signal });
  signal?.throwIfAborted();
}

async function waitForWallpaper(
  page,
  initial,
  enabled,
  timeoutMs,
  signal,
  signature
) {
  const deadline = Date.now() + timeoutMs;
  do {
    const actual = await readWallpaper(page);
    if (wallMatches(actual, initial, enabled, signature)) return actual;
    await pause(100, signal);
  } while (Date.now() < deadline);
  return false;
}

async function moveTo(sampler, target, timeoutMs, signal) {
  signal?.throwIfAborted();
  if (sameThread(await sampler.active(), target)) {
    const deadline = Date.now() + timeoutMs;
    do {
      if (await usableThread(sampler, target)) return;
      await pause(50, signal);
    } while (Date.now() < deadline);
    throw new Error("项目复位失败（已选会话的输入区尚不可操作）");
  }
  await sampler.reveal(target);
  const result = await sampler.sample(target, { timeoutMs, signal });
  if (result.status !== "completed")
    throw new Error(`项目复位失败（${result.status}）`);
}

async function usableThread(sampler, target) {
  const active = await sampler.bookmark();
  return (
    sameThread(active, target) &&
    active.conversation ===
      (target.conversation ?? target.thread.split(":").at(-1))
  );
}

export async function runProjectDiagnosis(
  page,
  {
    mode,
    scenario = "project-switch",
    source,
    target,
    pairs = 10,
    timeoutMs = 5_000,
    setupTimeoutMs = 7_000,
    settleMs = 300,
    warmup = 1,
    isolation,
    firstState = mode === "isolate"
      ? (isolation?.contrast?.[0] ?? "A")
      : "enabled",
    signal,
    candidate,
    selection,
    onPrompt,
    trace,
  }
) {
  const isolating = mode === "isolate";
  const automatic = mode !== "manual";
  if (
    trace &&
    (!automatic || pairs !== 1 || (isolating && !isolation?.contrast))
  )
    throw new Error("轨迹采集需单独运行一对样本");
  const project = scenario === "project-switch";
  if (isolating && (!project || !isolation))
    throw new Error("缺少切换项目隔离条件");
  const control = isolating ? createProjectIsolation(page) : null;
  const native = project
    ? null
    : createNativeDiagnosis(page, { scenario, mode, setupTimeoutMs, signal });
  const sampler = native?.sampler ?? createProjectSampler(page);
  const report = {
    mode,
    scenario,
    startedAt: new Date().toISOString(),
    status: "blocked",
    pairs: [],
    samples: [],
    restoration: { verified: false },
    candidate,
    conditions: {
      mode,
      target: selection,
      timeoutMs,
      setupTimeoutMs,
      settleMs,
      ...(automatic ? { pairs, warmupPerState: warmup, firstState } : {}),
      ...(isolating ? { isolation, states: isolationStates } : {}),
    },
  };
  let initial,
    originalThread,
    scrollTop,
    changedWallpaper = false,
    enabledSignature,
    initialPaused = null,
    isolationStarted = false;
  const owned = await evaluate(
    page,
    (key) => {
      if (globalThis[key]) return false;
      globalThis[key] = true;
      return true;
    },
    sessionKey
  );
  if (!owned) throw new Error("此窗口已有交互诊断正在运行");

  try {
    initial = await readWallpaper(page);
    if (!initial?.focus) throw new Error("Codex 主窗口须处于前台");
    if (!wallMatches(initial, initial, initial.enabled))
      throw new Error("初始壁纸状态不完整");
    enabledSignature = initial.enabled ? initial : null;
    if (project && automatic && initial.renderer === "video")
      initialPaused = await readProjectPlayback(page);
    if (project) {
      originalThread = await sampler.bookmark();
      if (sameThread(originalThread, source)) source = originalThread;
      if (sameThread(originalThread, target)) target = originalThread;
      scrollTop = await evaluate(
        page,
        () =>
          document.querySelector("[data-app-action-sidebar-scroll]")
            ?.scrollTop ?? null
      );
      if (!originalThread || source.project === target.project)
        throw new Error("切换项目要求有已选会话与两个不同项目");
    }

    Object.assign(report.conditions, {
      codex: candidate,
      wallKind: initial.asset.kind,
      wallpaperRenderer: initial.renderer,
      wallpaperSettings: initial.settings,
      wallpaperInitiallyEnabled: initial.enabled,
      wallpaperAssetFingerprint: createHash("sha256")
        .update(JSON.stringify(initial.asset))
        .digest("hex")
        .slice(0, 16),
      window: initial.window,
      traced: Boolean(trace),
      ...(initialPaused === null ? {} : { originallyPaused: initialPaused }),
      ...(project
        ? {
            measuredPath: "click an existing conversation in another project",
            sampleClock:
              "click.eventTimeStamp; observable selection and visible conversation state",
          }
        : {}),
    });
    await native?.start(report.conditions);
    if (control) {
      if (!initial.enabled || initial.renderer !== "video")
        throw new Error("四状态隔离需要已启用且呈现视频的壁纸");
      isolationStarted = true;
      const prepared = await control("start", {
        ...isolation,
        expectedStyleHash: candidate?.identity?.styleHash,
      });
      report.conditions.isolation = { ...isolation, ...prepared };
      if (prepared.error) {
        isolationStarted = false;
        throw new Error(prepared.error);
      }
    }

    async function verify(expected) {
      const actual = await readWallpaper(page);
      if (
        !actual?.focus ||
        JSON.stringify(actual.window) !== JSON.stringify(initial.window)
      )
        throw new Error("前台窗口、主题或尺寸已改变");
      if (!wallMatches(actual, initial, expected, enabledSignature))
        throw new Error("壁纸、素材或设置与当前测试条件不符");
    }

    async function measure(state, measuringTimeout, pair, evidence) {
      const variant = control && isolationStates[state];
      const frameTimeoutMs = Math.min(setupTimeoutMs, 5_000);
      const enabled = variant ? true : state === "enabled";
      signal?.throwIfAborted();
      const actual = await readWallpaper(page);
      if (!actual?.focus) throw new Error("Codex 已失去前台");
      if (actual.enabled !== enabled) {
        changedWallpaper = true;
        await setWallpaper(page, enabled);
      }
      const prepared = await waitForWallpaper(
        page,
        initial,
        enabled,
        setupTimeoutMs,
        signal,
        enabledSignature
      );
      if (!prepared) throw new Error("壁纸未在准备期限内达到预期启停状态");
      if (enabled && !enabledSignature) {
        enabledSignature = prepared;
        report.conditions.wallpaperRenderer = prepared.renderer;
      }
      if (variant) {
        const applied = await control("apply", variant);
        if (applied.error) throw new Error(applied.error);
        evidence.applied = applied.applied;
      } else if (project && enabled && prepared.renderer === "video") {
        if ((await readProjectPlayback(page, false)) !== false)
          throw new Error("启用基线时未能核验视频播放状态");
      }
      await pause(settleMs, signal);
      await verify(enabled);
      if (native) {
        await native.prepare();
      } else {
        await moveTo(sampler, source, setupTimeoutMs, signal);
        if (!(await sampler.reveal(target)))
          throw new Error("目标会话当前未在项目列表中");
      }
      await pause(settleMs, signal);
      await verify(enabled);
      if (variant) {
        evidence.before = await control("verify", {
          ...variant,
          activity: null,
          frameTimeoutMs,
        });
        evidence.targetPoint = await sampler.point(target);
        if (evidence.before.contextChanged)
          throw new Error(evidence.before.error);
        if (!evidence.before.valid)
          return {
            status: "invalid-state",
            reason: evidence.before.error,
            verification: evidence,
          };
      }
      const options = {
        timeoutMs: measuringTimeout,
        signal,
        traceTiming: Boolean(project && trace && pair),
      };
      const sample = () =>
        native ? native.sample(options) : sampler.sample(target, options);
      const result =
        trace && pair
          ? await trace(sample, {
              startedAt: report.startedAt,
              pair,
              state,
            })
          : await sample();
      if (variant) evidence.timing = result;
      if (!signal?.aborted && result.status !== "lost-focus") {
        await verify(enabled);
        if (variant) {
          evidence.after = await control("verify", {
            ...variant,
            activity: evidence.before.activity,
            pausedAt: variant.playing ? undefined : evidence.before.mediaTime,
            frameTimeoutMs,
          });
          if (evidence.after.contextChanged)
            throw new Error(evidence.after.error);
          if (!evidence.after.valid) {
            delete evidence.timing;
            return {
              ...result,
              status: "invalid-state",
              reason: evidence.after.error,
              verification: evidence,
            };
          }
        }
      }
      if (variant) {
        delete evidence.timing;
        return { ...result, verification: evidence };
      }
      return result;
    }

    async function collect(samples, state, measuringTimeout, pair) {
      const evidence = {};
      try {
        samples[state] = await measure(state, measuringTimeout, pair, evidence);
      } catch (error) {
        if (isolating) {
          const { timing, ...verification } = evidence;
          samples[state] = {
            ...timing,
            status: signal?.aborted ? "cancelled" : "invalid-state",
            reason: error.message,
            verification,
          };
        }
        throw error;
      }
      return samples[state];
    }

    if (mode === "manual" && native) {
      for (let i = 0; i < pairs; i++) {
        signal?.throwIfAborted();
        if (i > 0) await native.manualReset(onPrompt, signal);
        await verify(initial.enabled);
        const sample = await native.sample({
          timeoutMs,
          signal,
          manual: true,
          onArmed: () =>
            onPrompt?.(
              `壁纸${initial.enabled ? "启用" : "停用"}，请${nativeScenes[scenario].prompt}（${i + 1}/${pairs}）。`
            ),
        });
        report.samples.push(sample);
        if (sample.status === "lost-focus" || sample.status === "already-open")
          break;
      }
    } else if (mode === "manual") {
      for (let i = 0; i < pairs; i++) {
        signal?.throwIfAborted();
        await verify(initial.enabled);
        const active = await sampler.active();
        if (!sameThread(active, source)) {
          if (i === 0) throw new Error("请先进入起始项目的会话");
          // The user clicked the destination in the last sample. Wait for a
          // real click back to the source before arming the next sample.
          const reset = await sampler.sample(source, {
            timeoutMs,
            signal,
            manual: true,
            onArmed: () => onPrompt?.("请点回起始项目中的指定会话。"),
          });
          if (reset.status !== "completed") {
            report.samples.push({ ...reset, phase: "return-to-source" });
            break;
          }
        }
        const sample = await sampler.sample(target, {
          timeoutMs,
          signal,
          manual: true,
          onArmed: () =>
            onPrompt?.(
              `壁纸${initial.enabled ? "启用" : "停用"}，请点击目标会话（${i + 1}/${pairs}）。`
            ),
        });
        report.samples.push(sample);
      }
    } else {
      const otherState = firstState === "enabled" ? "disabled" : "enabled";
      const orderAt = (i) =>
        isolating
          ? isolationOrder(i, firstState, isolation.contrast)
          : i % 2 === 0
            ? [firstState, otherState]
            : [otherState, firstState];
      for (let i = 0; i < warmup; i++) {
        const order = orderAt(i);
        const samples = {};
        if (isolating) (report.warmup ??= []).push({ order, samples });
        for (const state of order) {
          const result = await collect(samples, state, setupTimeoutMs);
          if (result.status !== "completed")
            throw new Error(`预热未完成（${result.status}）`);
        }
      }
      for (let i = 0; i < pairs; i++) {
        signal?.throwIfAborted();
        const order = orderAt(i);
        const pair = { order, samples: {} };
        report.pairs.push(pair);
        for (const state of order) {
          await collect(pair.samples, state, timeoutMs, i + 1);
          signal?.throwIfAborted();
          if (pair.samples[state].status === "lost-focus")
            throw new Error("测试中窗口失去前台");
        }
      }
    }
    report.status = signal?.aborted ? "cancelled" : "completed";
  } catch (error) {
    report.status = signal?.aborted ? "cancelled" : "blocked";
    if (!signal?.aborted) report.error = error.message;
  } finally {
    if (isolationStarted) {
      try {
        const restored = await control("restore");
        report.restoration.temporaryStylesRemoved =
          restored.temporaryStylesRemoved === true;
        report.restoration.originalPlayback =
          restored.originalPlayback === true;
      } catch {
        report.restoration.temporaryStylesRemoved = false;
        report.restoration.originalPlayback = false;
      }
      if (
        !report.restoration.temporaryStylesRemoved ||
        !report.restoration.originalPlayback
      )
        report.restoration.error = "临时样式或播放状态恢复无法核验";
    }
    try {
      if (initial) {
        if (changedWallpaper) {
          const actual = await readWallpaper(page);
          if (actual?.enabled !== initial.enabled)
            await setWallpaper(page, initial.enabled);
        }
        report.restoration.verified = Boolean(
          await waitForWallpaper(page, initial, initial.enabled, setupTimeoutMs)
        );
        if (automatic && originalThread) {
          try {
            await moveTo(sampler, originalThread, setupTimeoutMs);
          } finally {
            if (scrollTop !== null)
              await evaluate(
                page,
                (top) => {
                  const region = document.querySelector(
                    "[data-app-action-sidebar-scroll]"
                  );
                  if (region) region.scrollTop = top;
                },
                scrollTop
              );
            report.restoration.originalConversation = await usableThread(
              sampler,
              originalThread
            );
          }
        }
        if (initialPaused !== null) {
          report.restoration.originalPlayback =
            (await readProjectPlayback(
              page,
              control ? undefined : initialPaused
            )) === initialPaused &&
            (!isolationStarted || report.restoration.originalPlayback === true);
          if (!report.restoration.originalPlayback)
            report.restoration.error ??= "原视频播放状态未恢复";
        }
      }
    } catch {
      report.restoration.error = "恢复或核验未完成";
    } finally {
      try {
        await native?.restore(report.conditions, report.restoration);
      } catch {
        report.restoration.error = "恢复原生界面或核验未完成";
      }
      try {
        const released = await evaluate(
          page,
          (key) => delete globalThis[key],
          sessionKey
        );
        report.restoration.cleanupVerified = released && (await sampler.idle());
      } catch {
        report.restoration.cleanupVerified = false;
      }
    }
  }
  summarizeDiagnosis(report);
  report.finishedAt = new Date().toISOString();
  return report;
}
