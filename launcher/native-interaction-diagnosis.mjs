import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { createNativeSampler } from "./native-interaction-sampler.mjs";
import { evaluate } from "./project-switch-sampler.mjs";

export const nativeScenes = {
  "right-panel": {
    title: "展开 Codex 原生右侧面板",
    prompt: "点击右上方的原生右侧面板开关",
    clock:
      "click.eventTimeStamp 到面板可见、原选标签首屏可操作且展开稳定；最长帧间隔取点击后到展开稳定期间相邻 requestAnimationFrame 时间戳之差",
  },
  "native-settings": {
    title: "打开 Codex 原生设置",
    prompt: "打开个人资料菜单，再点击「设置」",
    clock:
      "点击个人资料菜单中「设置」的 click.eventTimeStamp 到设置导航可见、当前设置页首屏控件可操作",
  },
};

export function createNativeDiagnosis(
  page,
  { scenario, mode, setupTimeoutMs, signal }
) {
  const sampler = createNativeSampler(page, scenario);
  const settings = scenario === "native-settings";
  const target = {};
  let original, conversation, destinationFingerprint, settingsOpened, touched;

  const currentConversation = () =>
    evaluate(
      page,
      () =>
        document
          .querySelector(
            '[data-app-shell-active-page="true"] [data-above-composer-conversation-id]'
          )
          ?.getAttribute("data-above-composer-conversation-id") ?? null
    );
  const state = () => sampler.read("state");
  async function waitFor(predicate, activeSignal) {
    const deadline = Date.now() + setupTimeoutMs;
    do {
      activeSignal?.throwIfAborted();
      const current = await state();
      if (predicate(current)) return current;
      await delay(50, undefined, { signal: activeSignal });
    } while (Date.now() < deadline);
    throw new Error("原生界面未在准备期限内达到预期状态");
  }

  async function click(operation) {
    touched = true;
    if (!(await sampler.click(operation)))
      throw new Error("原生界面复位控件不可见、被遮挡或无法唯一识别");
  }

  function pin(destination) {
    if (!destination || target.destination === destination) return;
    if (target.destination) throw new Error("原选标签或设置页已改变");
    target.destination = destination;
    destinationFingerprint = createHash("sha256")
      .update(destination)
      .digest("hex")
      .slice(0, 16);
  }

  async function reset() {
    const current = await state();
    if (current.open) {
      if (settings) settingsOpened = true;
      await click("close");
    }
    await waitFor(
      settings ? (current) => !current.open : (current) => current.closed,
      signal
    );
    if ((await currentConversation()) !== conversation)
      throw new Error("原生界面返回后原会话已改变");
  }

  return {
    sampler,
    async start(conditions) {
      original = await state();
      conversation = await currentConversation();
      if (!settings) pin(original.destination);
      Object.assign(conditions, {
        measuredPath: nativeScenes[scenario].title,
        sampleClock: nativeScenes[scenario].clock,
        ...(settings
          ? { firstOpenEvidence: "unavailable-existing-window" }
          : {}),
      });
      if (mode === "compare") {
        if (!original.available) throw new Error("当前原生界面入口不可用");
        if (settings && original.open)
          throw new Error("请从 Codex 主界面开始对照，当前原生设置已打开");
        if (!settings && !original.closed)
          throw new Error("请先收起原生右侧面板，再开始对照");
      }
      // If Codex unmounts the selected tab when collapsed, identify it once
      // in the original wallpaper state, before either comparison warmup.
      if (!settings && mode === "compare" && !target.destination) {
        conditions.panelSelectionProbe = true;
        if (!(await state()).open) await click("open");
        const panel = await waitFor(
          (current) => current.open && current.destination,
          signal
        );
        pin(panel.destination);
        await reset();
      }
    },
    async prepare() {
      await reset();
      if (settings && !(await state()).menuOpen) {
        await click("menu");
        await waitFor((current) => current.menuOpen && !current.open, signal);
      }
    },
    async sample(options) {
      if (mode === "compare") touched = true;
      const { destination, ...sample } = await sampler.sample(target, options);
      if (sample.status === "completed") pin(destination);
      if (settings) {
        sample.opening = settingsOpened ? "repeat" : "unknown";
        if (sample.feedbackMs !== null) settingsOpened = true;
      }
      return sample;
    },
    async manualReset(onPrompt, activeSignal) {
      const current = await state();
      if (current.open) {
        onPrompt?.(
          settings
            ? "请返回 Codex 主界面，再进行下一次采样。"
            : "请收起原生右侧面板，再进行下一次采样。"
        );
        await waitFor(
          settings ? (current) => !current.open : (current) => current.closed,
          activeSignal
        );
      }
    },
    async restore(conditions, restoration) {
      if (destinationFingerprint)
        conditions.destinationFingerprint = destinationFingerprint;
      if (mode !== "compare" || !touched || !original) return;
      const current = await state();
      if (settings) {
        if (current.open) await click("close");
        const closed = await waitFor(
          (current) => !current.open && current.available
        );
        if (Boolean(closed.menuOpen) !== Boolean(original.menuOpen))
          await click(original.menuOpen ? "menu" : "dismiss-menu");
        await waitFor(
          (current) =>
            !current.open &&
            Boolean(current.menuOpen) === Boolean(original.menuOpen)
        );
      } else {
        if (current.open !== original.open)
          await click(original.open ? "open" : "close");
        await waitFor((current) =>
          original.open
            ? current.opened && current.destination === target.destination
            : current.closed
        );
      }
      restoration.originalView = (await currentConversation()) === conversation;
    },
  };
}
