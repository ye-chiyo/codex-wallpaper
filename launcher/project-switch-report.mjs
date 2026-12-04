import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  isolationContrasts,
  isolationStates,
} from "./project-switch-isolation.mjs";

const metrics = { feedbackMs: "首次反馈", readyMs: "目标可操作" };
const openingNames = {
  first: "首次打开",
  repeat: "重复打开",
  unknown: "打开历史未知",
};
const sceneNames = {
  "project-switch": "切换项目",
  "right-panel": "展开原生右侧面板",
  "native-settings": "打开原生设置",
};
const wallStates = { enabled: "启用", disabled: "停用" };
const number = (value) =>
  Number.isFinite(value) ? String(Math.round(value * 10) / 10) : "—";
const screeningNames = {
  insufficient: "样本不足",
  "repeat-to-confirm": "达到初筛条件，待复测",
  below: "本轮未达到",
  confounded: "组合变化，待复核",
};

function stats(values) {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  const count = sorted.length;
  const median =
    count === 0
      ? null
      : (sorted[Math.floor((count - 1) / 2)] + sorted[Math.floor(count / 2)]) /
        2;
  return {
    count,
    median,
    slowest: sorted.at(-1) ?? null,
    p95: count >= 30 ? sorted[Math.ceil(count * 0.95) - 1] : null,
  };
}

function metricValue(sample, key) {
  return ["completed", "timeout"].includes(sample?.status) ? sample[key] : null;
}

function outcomes(samples) {
  const counts = {};
  for (const sample of samples.filter(Boolean)) {
    counts[sample.status] = (counts[sample.status] ?? 0) + 1;
  }
  return counts;
}

function sceneMetrics(scenario) {
  return scenario === "right-panel"
    ? { ...metrics, longestFrameMs: "最长帧间隔" }
    : metrics;
}

function deltaSummary(deltas, bothDirections = false) {
  const { count, median } = stats(deltas);
  const positive = deltas.filter((value) => value > 0).length;
  const negative = deltas.filter((value) => value < 0).length;
  const required = Math.ceil(count * 0.8);
  return {
    deltas,
    comparable: count,
    medianDifference: median,
    positive,
    negative,
    screening:
      count < 10
        ? "insufficient"
        : (median >= 50 && positive >= required) ||
            (bothDirections && median <= -50 && negative >= required)
          ? "repeat-to-confirm"
          : "below",
  };
}

function subtract(a, b) {
  return Number.isFinite(a) && Number.isFinite(b) ? a - b : null;
}

export function summarizePairs(pairs, scenario, opening) {
  const summary = {};
  const groups = Object.fromEntries(
    Object.keys(wallStates).map((state) => [
      state,
      pairs.map(({ samples }) => {
        const value = samples[state];
        return !opening || value?.opening === opening ? value : null;
      }),
    ])
  );
  for (const key of Object.keys(sceneMetrics(scenario))) {
    const enabled = groups.enabled.map((sample) => metricValue(sample, key));
    const disabled = groups.disabled.map((sample) => metricValue(sample, key));
    const { positive, negative, ...delta } = deltaSummary(
      enabled.map((value, index) => subtract(value, disabled[index]))
    );
    summary[key] = {
      enabled: stats(enabled),
      disabled: stats(disabled),
      ...delta,
      slowerWithWallpaper: positive,
    };
  }
  summary.outcomes = Object.fromEntries(
    Object.keys(wallStates).map((state) => [state, outcomes(groups[state])])
  );
  return summary;
}

function summarizeIsolation(report) {
  const states = Object.keys(isolationStates);
  const { pairs } = report;
  const values = (key, state) =>
    pairs.map(({ samples }) => metricValue(samples[state], key));
  const comparisons = Object.fromEntries(
    isolationContrasts.map((contrast) => {
      const [left, right] = contrast.split("-");
      return [
        contrast,
        Object.fromEntries(
          Object.keys(metrics).map((key) => {
            const a = values(key, left),
              b = values(key, right);
            return [
              key,
              deltaSummary(a.map((value, i) => subtract(value, b[i]))),
            ];
          })
        ),
      ];
    })
  );
  const interaction = Object.fromEntries(
    Object.keys(metrics).map((key) => [
      key,
      deltaSummary(
        comparisons["A-B"][key].deltas.map((value, i) =>
          subtract(value, comparisons["C-D"][key].deltas[i])
        ),
        true
      ),
    ])
  );
  const conditionsCompared = Object.fromEntries(
    ["A-C", "B-D"].map((contrast) => {
      const [full, changed] = contrast.split("-");
      const differences = new Set();
      const intended = new Set();
      let checked = 0;
      for (const { samples } of pairs) {
        const a = samples[full],
          b = samples[changed];
        if (
          !a?.verification?.after?.valid ||
          !b?.verification?.after?.valid ||
          a.status !== "completed" ||
          b.status !== "completed"
        )
          continue;
        checked++;
        if (
          JSON.stringify(a.verification.targetPoint) !==
          JSON.stringify(b.verification.targetPoint)
        )
          differences.add("targetPoint");
        if (
          contrast === "B-D" &&
          Math.abs(
            a.verification.before.mediaTime - b.verification.before.mediaTime
          ) >= 0.001
        )
          differences.add("pausedFrameTime");
        for (const phase of ["before", "after"]) {
          const left = a.verification[phase].appearance;
          const right = b.verification[phase].appearance;
          for (const name of new Set([
            ...Object.keys(left),
            ...Object.keys(right),
          ])) {
            const original = left[name],
              variant = right[name];
            if (
              JSON.stringify(original?.bounds) !==
              JSON.stringify(variant?.bounds)
            )
              differences.add(`${phase}.${name}.bounds`);
            for (const property of new Set([
              ...Object.keys(original?.styles ?? {}),
              ...Object.keys(variant?.styles ?? {}),
            ])) {
              if (original?.styles[property] === variant?.styles[property])
                continue;
              const expectedBlur =
                report.conditions?.isolation?.group === "project-sidebar" &&
                ["sidebar", "navigation"].includes(name) &&
                property === "backdrop-filter";
              (expectedBlur ? intended : differences).add(
                `${phase}.${name}.${property}`
              );
            }
          }
          if (
            b.verification[phase].matches.some(
              ({ equivalent }) => equivalent === false
            )
          )
            differences.add(`${phase}.selectorMatches`);
        }
      }
      if (differences.size) {
        for (const key of Object.keys(metrics)) {
          comparisons[contrast][key].screening = "confounded";
          interaction[key].screening = "confounded";
        }
      }
      return [
        contrast,
        {
          checked,
          differences: [...differences],
          ...(intended.size ? { intended: [...intended] } : {}),
        },
      ];
    })
  );
  return {
    comparisons,
    interaction,
    conditionsCompared,
    states: Object.fromEntries(
      states.map((state) => [
        state,
        {
          ...Object.fromEntries(
            Object.keys(metrics).map((key) => [key, stats(values(key, state))])
          ),
          outcomes: outcomes(pairs.map(({ samples }) => samples[state])),
        },
      ])
    ),
  };
}

export function summarizeDiagnosis(report) {
  const compare = report.mode === "compare";
  if (report.mode === "isolate") {
    report.summary = summarizeIsolation(report);
  } else if (compare && report.scenario !== "native-settings") {
    report.summary = summarizePairs(report.pairs, report.scenario);
  } else if (report.scenario === "native-settings") {
    report.summary = {
      openings: Object.fromEntries(
        Object.keys(openingNames).map((opening) => {
          if (compare)
            return [
              opening,
              summarizePairs(report.pairs, report.scenario, opening),
            ];
          const samples = report.samples.filter(
            (sample) => sample.opening === opening
          );
          return [
            opening,
            {
              ...Object.fromEntries(
                Object.keys(metrics).map((key) => [
                  key,
                  stats(samples.map((sample) => metricValue(sample, key))),
                ])
              ),
              outcomes: outcomes(samples),
            },
          ];
        })
      ),
      ...(compare ? { outcomes: summarizePairs(report.pairs).outcomes } : {}),
    };
  }
}

export function markdownReport(report) {
  const title = sceneNames[report.scenario] ?? sceneNames["project-switch"];
  const panel = report.scenario === "right-panel";
  const settings = report.scenario === "native-settings";
  const lines = [
    `# Codex ${title}诊断`,
    "",
    `- 运行状态：${report.status ?? "—"}`,
    `- 测试入口：${{ manual: "手动点击", isolate: "样式与视频隔离", compare: "自动启停对照" }[report.mode]}`,
    `- 时间口径：真实点击事件时间戳至界面状态变化，单位 ms`,
    `- 原壁纸设置恢复：${report.restoration?.verified ? "已核验" : report.restoration?.unchanged ? "采样未开始，未改动" : "待核验"}`,
  ];
  if (typeof report.restoration?.cleanupVerified === "boolean") {
    lines.push(
      `- 采样清理：${report.restoration.cleanupVerified ? "已核验" : "待核验"}`
    );
  }
  if (report.restoration?.error)
    lines.push(`- 恢复问题：${report.restoration.error}`);
  if (typeof report.restoration?.originalView === "boolean")
    lines.push(
      `- 原界面复位：${report.restoration.originalView ? "已核验" : "待核验"}`
    );
  for (const [key, label] of Object.entries({
    originalConversation: "原会话",
    temporaryStylesRemoved: "临时样式撤销",
    originalPlayback: "原播放状态",
  })) {
    if (typeof report.restoration?.[key] === "boolean")
      lines.push(
        `- ${label}：${report.restoration[key] ? "已核验" : "待核验"}`
      );
  }
  if (report.error) lines.push(`- 中断原因：${report.error}`);
  if (report.conditions.traced)
    lines.push("- 本报告为独立轨迹复跑，统计用于定位。");
  lines.push(
    "",
    "## 测试条件",
    "",
    "```json",
    JSON.stringify(report.conditions, null, 2),
    "```"
  );
  if (report.mode === "isolate") return isolationMarkdown(lines, report);
  if (settings) {
    lines.push(
      "",
      "当前 Codex 会话的首次打开历史无法核验。只有已确认出现过设置界面且关闭后再打开的样本才计为重复打开。打开历史未知的样本单列。"
    );
  }
  if (report.mode === "manual") {
    lines.push(
      "",
      `| 样本 | 首次反馈 | 目标可操作 |${panel ? " 最长帧间隔 |" : ""}${settings ? " 打开条件 |" : ""} 结果 |`,
      `| --- | --- | --- |${panel || settings ? " --- |" : ""} --- |`
    );
    for (const [i, sample] of report.samples.entries()) {
      lines.push(
        `| ${i + 1} | ${number(sample.feedbackMs)} | ${number(sample.readyMs)} |${panel ? ` ${number(sample.longestFrameMs)} |` : ""}${settings ? ` ${openingNames[sample.opening] ?? "—"} |` : ""} ${sample.status} |`
      );
    }
    if (settings) {
      lines.push(
        "",
        "| 打开条件 | 可操作样本数 | 可操作中位数 |",
        "| --- | --- | --- |"
      );
      for (const [opening, summary] of Object.entries(report.summary.openings))
        lines.push(
          `| ${openingNames[opening]} | ${summary.readyMs.count} | ${number(summary.readyMs.median)} |`
        );
    }
    return lines.join("\n") + "\n";
  }

  lines.push(
    "",
    "## 启停对照",
    "",
    "| 指标 | 启用中位数 / 最慢 / p95 | 停用中位数 / 最慢 / p95 | 可比较对数 | 启用较慢对数 | 配对中位差 | 排查线 |",
    "| --- | --- | --- | --- | --- | --- | --- |"
  );
  const show = (group) =>
    [group.median, group.slowest, group.p95].map(number).join(" / ");
  for (const [label, group] of settings
    ? Object.entries(report.summary.openings)
    : [["", report.summary]]) {
    for (const [key, metric] of Object.entries(sceneMetrics(report.scenario))) {
      const entry = group[key];
      lines.push(
        `| ${label ? `${openingNames[label]} · ` : ""}${metric} | ${show(entry.enabled)} | ${show(entry.disabled)} | ${entry.comparable} | ${entry.slowerWithWallpaper} | ${number(entry.medianDifference)} | ${screeningNames[entry.screening]} |`
      );
    }
  }
  const header = panel
    ? " 启用最长帧间隔 | 停用最长帧间隔 | 帧间隔差值 |"
    : settings
      ? " 启用 / 停用打开条件 |"
      : "";
  const summary = settings ? report.summary.openings.repeat : report.summary;
  lines.push(
    "",
    "50 ms 是排查线。超时发生前已取得的首次反馈可计入该指标，超时样本按状态单列。每组有效样本达到 30 个时显示 p95。",
    "",
    `| 配对 | 顺序 | 启用反馈 | 启用可操作 | 停用反馈 | 停用可操作 | 反馈差值 | 可操作差值 |${header} 启用 / 停用结果 |`,
    `| --- | --- | --- | --- | --- | --- | --- | --- |${panel ? " --- | --- | --- |" : settings ? " --- |" : ""} --- |`
  );
  for (const [i, pair] of report.pairs.entries()) {
    const { enabled, disabled } = pair.samples;
    const group =
      settings && enabled?.opening === disabled?.opening
        ? report.summary.openings[enabled?.opening]
        : summary;
    const extra = panel
      ? ` ${number(enabled?.longestFrameMs)} | ${number(disabled?.longestFrameMs)} | ${number(group.longestFrameMs.deltas[i])} |`
      : settings
        ? ` ${openingNames[enabled?.opening] ?? "—"} / ${openingNames[disabled?.opening] ?? "—"} |`
        : "";
    lines.push(
      `| ${i + 1} | ${pair.order.map((state) => wallStates[state]).join(" → ")} | ${number(enabled?.feedbackMs)} | ${number(enabled?.readyMs)} | ${number(disabled?.feedbackMs)} | ${number(disabled?.readyMs)} | ${number(group?.feedbackMs.deltas[i])} | ${number(group?.readyMs.deltas[i])} |${extra} ${enabled?.status ?? "—"} / ${disabled?.status ?? "—"} |`
    );
  }
  lines.push(
    "",
    "## 样本结果计数",
    "",
    "```json",
    JSON.stringify(report.summary.outcomes, null, 2),
    "```"
  );
  for (const [i, pair] of report.pairs.entries()) {
    for (const state of pair.order) {
      const trace = pair.samples[state]?.trace;
      if (trace)
        lines.push(
          "",
          `- 第 ${i + 1} 对${wallStates[state]}轨迹 [${trace}](./${trace})`
        );
    }
  }
  if (report.conditions.replay)
    lines.push(
      "",
      "## 复跑命令",
      "",
      "```powershell",
      report.conditions.replay,
      "```"
    );
  return lines.join("\n") + "\n";
}

function isolationMarkdown(lines, { summary, pairs, conditions }) {
  const names = {
    "A-B": "A − B · 完整样式下持续播放",
    "C-D": "C − D · 变体下持续播放",
    "A-C": "A − C · 播放时样式组影响",
    "B-D": "B − D · 暂停时样式组影响",
    interaction: "(A − B) − (C − D) · 叠加",
  };
  lines.push(
    "",
    "## 配对结果",
    "",
    "| 比较 | 指标 | 有效对数 | 正 / 负差对数 | 配对中位差 | 排查线 |",
    "| --- | --- | --- | --- | --- | --- |"
  );
  for (const [id, comparison] of Object.entries({
    ...summary.comparisons,
    interaction: summary.interaction,
  })) {
    for (const [key, label] of Object.entries(metrics)) {
      const { comparable, positive, negative, medianDifference, screening } =
        comparison[key];
      lines.push(
        `| ${names[id]} | ${label} | ${comparable} | ${positive} / ${negative} | ${number(medianDifference)} | ${screeningNames[screening]} |`
      );
    }
  }
  lines.push(
    "",
    "排查线为 50 ms、至少 10 个有效对且至少 80% 同方向。归因需要单独反转首状态复测。叠加只采用同轮同时有四个有效读数的数据。超时前的有效反馈仍可计入首反馈。",
    "",
    "## 各状态耗时与结果",
    "",
    "| 状态 | 首反馈中位数 / 最慢 | 可操作中位数 / 最慢 | 结果计数 |",
    "| --- | --- | --- | --- |"
  );
  for (const [state, { feedbackMs, readyMs, outcomes }] of Object.entries(
    summary.states
  )) {
    lines.push(
      `| ${state} | ${number(feedbackMs.median)} / ${number(feedbackMs.slowest)} | ${number(readyMs.median)} / ${number(readyMs.slowest)} | ${
        Object.entries(outcomes)
          .map(([status, count]) => `${status} × ${count}`)
          .join("，") || "—"
      } |`
    );
  }
  lines.push("", "## 状态核验和原始样本", "");
  for (const [id, { checked, differences, intended }] of Object.entries(
    summary.conditionsCompared
  )) {
    lines.push(
      `- ${names[id]}的命中点、区域几何及计算样式比较覆盖 ${checked} 对。${differences.length ? `观测到变化 ${differences.join("、")}。结果包含这些变化。` : ""}`
    );
    if (intended?.length)
      lines.push(`  观测到预期的项目栏雾化变化 ${intended.join("、")}。`);
  }
  lines.push(
    "- 暂停状态保留同一视频元素和壁纸层。帧数来自计时前后各一段的呈现回调。连续出帧的差值涵盖解码、绘制及合成路径。",
    "- 涉及具体关系选择器的归因需要对照片段、等效命中与材料核验，以及短轨迹中的同渲染线程样式重算证据。"
  );
  if (conditions.traced)
    lines.push(
      "- JSON 汇总同一渲染进程内的绘制、光栅化和合成线程。其他进程的 GPU 事件保留在原始轨迹中，归属需独立核对。"
    );
  lines.push(
    "",
    "| 轮次 / 顺序 | 状态 | 首次反馈 | 目标可操作 | 计时前 / 后呈现回调 | 结果及轨迹 |",
    "| --- | --- | --- | --- | --- | --- |"
  );
  for (const [i, { order, samples }] of pairs.entries()) {
    for (const state of order) {
      const sample = samples[state];
      const count = (phase) =>
        number(sample?.verification?.[phase]?.frames?.callbacks);
      const trace = sample?.traceSummary;
      const traceDetail = trace?.renderer
        ? ` · UpdateLayoutTree ${number(trace.renderer.UpdateLayoutTree.totalMs)} ms`
        : trace
          ? ` · 边界 ${trace.boundary}`
          : "";
      const detail = sample?.trace
        ? ` · [轨迹](./${sample.trace})${traceDetail}`
        : "";
      lines.push(
        `| ${i + 1} / ${order.join(" → ")} | ${state} | ${number(sample?.feedbackMs)} | ${number(sample?.readyMs)} | ${count("before")} / ${count("after")} | ${sample?.status ?? "—"}${sample?.reason ? ` · ${sample.reason}` : ""}${detail} |`
      );
    }
    const ready = [
      ...isolationContrasts.map(
        (id) => summary.comparisons[id].readyMs.deltas[i]
      ),
      summary.interaction.readyMs.deltas[i],
    ];
    lines.push(
      `| ${i + 1} | 可操作配对差 A−B / C−D / A−C / B−D / 叠加 | | ${ready.map(number).join(" / ")} | | |`
    );
  }
  if (conditions.replay)
    lines.push(
      "",
      "## 复跑命令",
      "",
      "```powershell",
      conditions.replay,
      "```"
    );
  return lines.join("\n") + "\n";
}

export async function saveReport(report, folder) {
  await mkdir(folder, { recursive: true });
  const prefix = `${report.scenario ?? "project-switch"}-${report.mode}-${report.startedAt.replace(/[:.]/g, "-")}`;
  const json = resolve(folder, `${prefix}.json`);
  const markdown = resolve(folder, `${prefix}.md`);
  await writeFile(json, JSON.stringify(report, null, 2) + "\n", "utf8");
  await writeFile(markdown, markdownReport(report), "utf8");
  return { markdown, json };
}
