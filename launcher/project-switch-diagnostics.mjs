import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs, promisify } from "node:util";
import { fileURLToPath, pathToFileURL } from "node:url";

import { candidateIdentity } from "./client-runtime.mjs";
import { openMainPageSession, verifyMainFrame } from "./read-only-probe.mjs";
import {
  createProjectSampler,
  sendWithDeadline,
} from "./project-switch-sampler.mjs";
import {
  readWallpaper,
  runProjectDiagnosis,
} from "./project-switch-comparison.mjs";
import { saveReport, summarizeDiagnosis } from "./project-switch-report.mjs";
import { makeProjectSwitchTracer } from "./project-switch-trace.mjs";
import { nativeScenes } from "./native-interaction-diagnosis.mjs";
import {
  isolationContrasts,
  isolationGroups,
  isolationStates,
} from "./project-switch-isolation.mjs";

const exec = promisify(execFile);
const mainPage = "app://-/index.html";
class DiagnosticInputError extends Error {
  constructor(message, candidate) {
    super(message);
    this.candidate = candidate;
  }
}

const defaultOutput = fileURLToPath(
  new URL(
    "../.scratch/codex-wallpaper-interaction-performance/evidence/",
    import.meta.url
  )
);
const isolationOutput =
  ".scratch/codex-wallpaper-project-switch-isolation/evidence";

function fingerprint(...values) {
  return createHash("sha256")
    .update(JSON.stringify(values))
    .digest("hex")
    .slice(0, 16);
}

function int(value, name, min, max) {
  const result = Number(value);
  if (
    !/^\d+$/.test(value) ||
    !Number.isInteger(result) ||
    result < min ||
    result > max
  )
    throw new DiagnosticInputError(`无效参数 --${name}`);
  return result;
}

function dateMillis(value) {
  const serialized = /^\/Date\((\d+)\)\/$/.exec(value);
  return serialized ? Number(serialized[1]) : Date.parse(value);
}

async function existingWindow() {
  const launcher = fileURLToPath(
    new URL("./Start-CodexWallpaper.ps1", import.meta.url)
  );
  const status = JSON.parse(
    (
      await exec(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-File", launcher],
        { windowsHide: true, timeout: 20_000 }
      )
    ).stdout
  );
  const candidate = {
    package: status.Package,
    compatibilityMode: status.CompatibilityMode,
    runningRoots: status.Running?.length ?? 0,
  };
  const reject = (check, reason) =>
    new DiagnosticInputError(`没有可验证的现有 Codex 调试连接（${reason}）`, {
      ...candidate,
      connectionCheck: check,
    });
  const root = status.Running?.[0];
  if (
    status.Mode !== "status-only" ||
    candidate.runningRoots !== 1 ||
    !root.ExpectedExecutable ||
    root.NativeProfile !== "matches-daily-path"
  )
    throw reject("main-process", "未确认唯一的日常主进程");
  if (!root.DebugFlag) throw reject("debug-flag", "当前主进程没有调试启动参数");
  let receipt;
  try {
    receipt = JSON.parse(
      await readFile(
        join(
          process.env.LOCALAPPDATA,
          "CodexWallpaper",
          "P0b",
          "dedicated-session.json"
        ),
        "utf8"
      )
    );
  } catch {
    throw reject("receipt-missing", "专用启动回执缺失或无法读取");
  }
  if (
    !receipt?.Passed ||
    root.Pid !== receipt.MainPid ||
    dateMillis(root.CreationTime) !== dateMillis(receipt.MainCreated)
  )
    throw reject("receipt-identity", "专用启动回执与当前主进程不符");
  if (
    !Number.isInteger(receipt.Port) ||
    !root.ListeningPorts?.includes(receipt.Port)
  )
    throw reject("listener-owner", "主进程未监听回执记录的调试端口");
  return {
    package: status.Package,
    windowFingerprint: fingerprint(
      status.Package,
      receipt.MainPid,
      receipt.MainCreated,
      receipt.Port
    ),
    port: receipt.Port,
  };
}

export async function connectExistingCodex() {
  const app = await existingWindow();
  let page;
  try {
    page = await openMainPageSession(app.port, mainPage, true);
  } catch {
    throw new DiagnosticInputError("无法连接到唯一明确的现有 Codex 主界面", {
      package: app.package,
    });
  }
  try {
    try {
      verifyMainFrame(await sendWithDeadline(page, "Page.getFrameTree", {}));
    } catch {
      throw new DiagnosticInputError("Codex 主界面身份核验失败", {
        package: app.package,
      });
    }
    const expected = candidateIdentity();
    const wall = await readWallpaper(page);
    if (
      wall?.identity.runtimeHash !== expected.runtimeHash ||
      wall.identity.styleHash !== expected.styleHash
    )
      throw new DiagnosticInputError(
        "窗口当前的壁纸运行时或样式与当次工作树不匹配",
        { package: app.package }
      );
    return {
      page,
      candidate: {
        package: app.package,
        identity: expected,
        windowFingerprint: app.windowFingerprint,
      },
    };
  } catch (error) {
    page.close();
    throw error;
  }
}

function select(choices, index, threadIndex) {
  return choices[index - 1]?.threads[threadIndex - 1];
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      ...Object.fromEntries(
        [
          "source",
          "target",
          "source-thread",
          "target-thread",
          "pairs",
          "timeout-ms",
          "settle-ms",
          "warmup",
          "first-state",
          "scene",
          "out",
          "group",
          "rules",
          "contrast",
          "replacement",
        ].map((key) => [key, { type: "string" }])
      ),
      trace: { type: "boolean" },
    },
  });
  const mode = positionals.length === 1 ? positionals[0] : null;
  if (!["list", "manual", "compare", "isolate"].includes(mode))
    throw new DiagnosticInputError(
      "用法: node launcher/project-switch-diagnostics.mjs list|manual|compare|isolate --scene project-switch|right-panel|native-settings"
    );
  const scenario = values.scene ?? "project-switch";
  const project = scenario === "project-switch";
  const isolating = mode === "isolate";
  if (!project && !Object.hasOwn(nativeScenes, scenario))
    throw new DiagnosticInputError("无效参数 --scene");
  if (
    !project &&
    (mode === "list" ||
      ["source", "target", "source-thread", "target-thread"].some(
        (key) => values[key] !== undefined
      ))
  )
    throw new DiagnosticInputError(
      "list 和项目会话参数适用于 project-switch 场景"
    );
  const { group, contrast, replacement } = values;
  let isolation;
  if (isolating) {
    if (!project || !isolationGroups.includes(group))
      throw new DiagnosticInputError(
        `isolate 需要 project-switch 场景和 --group ${isolationGroups.join("|")}`
      );
    if (contrast && !isolationContrasts.includes(contrast))
      throw new DiagnosticInputError("无效参数 --contrast");
    const rules = values.rules
      ?.split(",")
      .map((rule) => int(rule, "rules", 0, 1000));
    if (rules && new Set(rules).size !== rules.length)
      throw new DiagnosticInputError("--rules 含重复编号");
    if (
      replacement !== undefined &&
      (!replacement.trim() ||
        rules?.length !== 1 ||
        group === "project-sidebar")
    )
      throw new DiagnosticInputError("--replacement 需要指定一条关系规则");
    isolation = { group, contrast, rules, replacement };
  } else if (
    [group, contrast, replacement, values.rules].some(
      (value) => value !== undefined
    )
  ) {
    throw new DiagnosticInputError(
      "--group、--rules、--contrast 和 --replacement 适用于 isolate"
    );
  }

  const settings = {
    pairs: int(
      values.pairs ?? (mode === "manual" || values.trace ? "1" : "10"),
      "pairs",
      1,
      100
    ),
    timeoutMs: int(
      values["timeout-ms"] ?? (mode === "manual" ? "30000" : "5000"),
      "timeout-ms",
      1,
      120_000
    ),
    settleMs: int(values["settle-ms"] ?? "300", "settle-ms", 0, 10_000),
    warmup: int(values.warmup ?? "1", "warmup", 0, 10),
    firstState:
      values["first-state"] ?? (isolating ? (contrast?.[0] ?? "A") : "enabled"),
  };
  const allowedStates = isolating
    ? (contrast?.split("-") ?? Object.keys(isolationStates))
    : ["enabled", "disabled"];
  if (!allowedStates.includes(settings.firstState))
    throw new DiagnosticInputError("无效参数 --first-state");
  if (
    values.trace &&
    (settings.pairs !== 1 || !(mode === "compare" || (isolating && contrast)))
  )
    throw new DiagnosticInputError(
      "--trace 需要单独运行 compare --pairs 1 或 isolate --contrast A-C --pairs 1"
    );
  const output = values.out ?? (isolating ? isolationOutput : defaultOutput);
  const replayOptions = Object.entries(values)
    .filter(([key, value]) => key !== "out" && value !== false)
    .map(([key, value]) =>
      value === true ? `--${key}` : `--${key} '${value.replace(/'/g, "''")}'`
    );
  const replay = [
    "node launcher/project-switch-diagnostics.mjs",
    mode,
    ...replayOptions,
  ].join(" ");
  let connection;
  try {
    connection = await connectExistingCodex();
  } catch (error) {
    if (mode === "list" || !(error instanceof DiagnosticInputError))
      throw error;
    const now = new Date().toISOString();
    const report = {
      mode,
      scenario,
      startedAt: now,
      finishedAt: now,
      status: "blocked",
      error: error.message,
      candidate: error.candidate,
      conditions: {
        mode,
        ...settings,
        isolation,
        codex: error.candidate,
        traced: Boolean(values.trace),
        ...(project ? { replay } : {}),
      },
      pairs: [],
      samples: [],
      restoration: { verified: false, unchanged: true },
    };
    summarizeDiagnosis(report);
    console.log(
      JSON.stringify(
        {
          status: report.status,
          error: report.error,
          ...(await saveReport(report, output)),
        },
        null,
        2
      )
    );
    process.exitCode = 2;
    return;
  }
  const { page, candidate } = connection;
  try {
    let source, target, selection;
    if (mode === "list") {
      const choices = await createProjectSampler(page).choices();
      console.log(
        JSON.stringify(
          choices.map(({ threads }, index) => ({
            project: index + 1,
            conversations: threads.length,
            selectedConversation:
              threads.findIndex((thread) => thread.selected) + 1 || null,
            conversationCodes: threads.map(({ project, thread }) =>
              fingerprint(project, thread)
            ),
          })),
          null,
          2
        )
      );
      return;
    }

    if (project) {
      const choices = await createProjectSampler(page).choices();
      const sourceIndex = int(values.source, "source", 1, choices.length);
      const targetIndex = int(values.target, "target", 1, choices.length);
      const sourceThread = int(
        values["source-thread"] ?? "1",
        "source-thread",
        1,
        1000
      );
      const targetThread = int(
        values["target-thread"] ?? "1",
        "target-thread",
        1,
        1000
      );
      source = select(choices, sourceIndex, sourceThread);
      target = select(choices, targetIndex, targetThread);
      if (!source || !target || sourceIndex === targetIndex)
        throw new DiagnosticInputError(
          "请选择两个不同的项目及已显示的会话。可先运行 list 查看序号"
        );
      selection = {
        source: sourceIndex,
        sourceThread,
        target: targetIndex,
        targetThread,
        sourceCode: fingerprint(source.project, source.thread),
        targetCode: fingerprint(target.project, target.thread),
      };
    }

    const controller = new AbortController();
    const stop = () => controller.abort();
    process.on("SIGINT", stop);
    try {
      console.log(
        mode === "manual"
          ? "请等待 Codex 点击提示。Ctrl+C 可结束采样。"
          : `正在对照${nativeScenes[scenario]?.title ?? "切换项目"}。请保持 Codex 前台和窗口尺寸，避免在测试中操作。`
      );
      const report = await runProjectDiagnosis(page, {
        mode,
        scenario,
        source,
        target,
        signal: controller.signal,
        ...settings,
        onPrompt: console.log,
        trace: values.trace
          ? makeProjectSwitchTracer(page, output, scenario)
          : undefined,
        candidate,
        selection,
        isolation,
      });
      if (project) report.conditions.replay = replay;
      const files = await saveReport(report, output);
      console.log(
        JSON.stringify(
          {
            status: report.status,
            error: report.error,
            restoration: report.restoration,
            ...files,
          },
          null,
          2
        )
      );
      if (
        report.status === "blocked" ||
        !report.restoration.verified ||
        !report.restoration.cleanupVerified ||
        report.restoration.error ||
        report.restoration.originalConversation === false ||
        report.restoration.originalView === false
      )
        process.exitCode = 2;
    } finally {
      process.off("SIGINT", stop);
    }
  } finally {
    page.close();
  }
}

if (
  process.argv[1] &&
  pathToFileURL(process.argv[1]).href === import.meta.url
) {
  try {
    await main();
  } catch (error) {
    // Do not pass raw protocol or executable diagnostics (which can include paths) through.
    console.error(
      error instanceof DiagnosticInputError
        ? error.message
        : "交互诊断未启动或未写入报告。请核对参数、现有 Codex 连接和候选版本。"
    );
    process.exitCode = 2;
  }
}
