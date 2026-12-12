import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { openMainPageSession } from "./read-only-probe.mjs";
import { createProjectSampler, evaluate } from "./project-switch-sampler.mjs";

const edge =
  process.env.CODEX_WALLPAPER_EDGE_PATH ??
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";
const fixture = `<!doctype html>
<div data-slate-sidebar-content>
  <section data-sidebar-project-container-id="project:source">
    <div data-app-action-sidebar-project-row data-app-action-sidebar-project-id="source"></div>
    <div data-app-action-sidebar-project-list-id="source">
      <div data-app-action-sidebar-thread-row data-app-action-sidebar-thread-id="a"
           data-app-action-sidebar-thread-selected="true">
        <button data-interactive-row-button aria-current="page">Source chat</button>
      </div>
    </div>
  </section>
  <section data-sidebar-project-container-id="project:target">
    <div data-app-action-sidebar-project-row data-app-action-sidebar-project-id="target"></div>
    <div data-app-action-sidebar-project-list-id="target">
      <div data-app-action-sidebar-thread-row data-app-action-sidebar-thread-id="b"
           data-app-action-sidebar-thread-selected="false">
        <button data-interactive-row-button>Target chat</button>
      </div>
    </div>
  </section>
</div>
<div data-app-shell-workspace>
<div data-app-shell-active-page="true"><main data-app-shell-main-surface>
  <div data-above-composer-conversation-id="a"></div>
  <textarea data-composer-input></textarea>
</main></div>
<div data-app-shell-active-page="false" hidden><main data-app-shell-main-surface>
  <div data-above-composer-conversation-id="b"></div>
  <textarea data-composer-input></textarea>
</main></div>
<div data-app-shell-active-page="false" hidden><main data-app-shell-main-surface>
  <div data-above-composer-conversation-id="unrelated"></div>
  <textarea data-composer-input></textarea>
</main></div>
</div>
<script>
const rows = [...document.querySelectorAll("[data-app-action-sidebar-thread-row]")];
const surfaces = [...document.querySelectorAll("main")];
function show(id) {
  surfaces.forEach(surface => {
    const active = surface.firstElementChild.getAttribute("data-above-composer-conversation-id") === id;
    surface.parentElement.hidden = !active;
    surface.parentElement.setAttribute("data-app-shell-active-page", String(active));
  });
}
rows.forEach((row, index) => row.addEventListener("click", () => {
  rows.forEach(r => r.dataset.appActionSidebarThreadSelected = String(r === row));
  if (index === 0) {
    if (!globalThis.fixtureDelaySource) { show("a"); return; }
    show("unrelated");
    globalThis.fixtureSourceResetPending = true;
    setTimeout(() => {
      show("a");
      globalThis.fixtureSourceResetPending = false;
    }, 750);
    return;
  }
  show("unrelated");
  if (globalThis.fixtureHold) return;
  setTimeout(() => show("b"), 220);
}));
</script>`;

async function browserFixture(t, html = fixture) {
  const server = createServer((_, response) => {
    response.setHeader("Content-Type", "text/html; charset=utf-8");
    response.end(html);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}/`;
  const profile = await mkdtemp(join(tmpdir(), "codex-project-switch-edge-"));
  const browser = spawn(
    edge,
    [
      "--headless=new",
      "--disable-background-networking",
      "--disable-component-update",
      "--no-first-run",
      "--no-proxy-server",
      "--remote-debugging-port=0",
      `--user-data-dir=${profile}`,
      url,
    ],
    { stdio: "ignore", windowsHide: true }
  );
  let browserError;
  browser.on("error", (error) => {
    browserError = error;
  });
  t.after(async () => {
    if (
      browser.pid &&
      browser.exitCode === null &&
      browser.signalCode === null
    ) {
      const exited = once(browser, "exit");
      browser.kill();
      await exited;
    }
    await rm(profile, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 100,
    });
  });
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    if (browserError) throw browserError;
    const port = Number(
      (
        await readFile(join(profile, "DevToolsActivePort"), "utf8").catch(
          () => ""
        )
      ).split(/\r?\n/)[0]
    );
    if (port) {
      const page = await openMainPageSession(port, url, true, {
        allowMissing: true,
      });
      if (page) {
        t.after(() => page.close());
        await page.send("Emulation.setFocusEmulationEnabled", {
          enabled: true,
        });
        while (Date.now() < deadline) {
          const { result } = await page.send("Runtime.evaluate", {
            expression:
              "Boolean(document.querySelector('main[data-app-shell-main-surface]'))",
            returnByValue: true,
          });
          if (result.value) return page;
          await sleep(40);
        }
        throw new Error("Edge fixture did not load");
      }
    }
    await sleep(100);
  }
  throw new Error("Edge fixture did not start");
}

test(
  "native click measures target selection and the later usable conversation",
  {
    timeout: 25_000,
    skip: !existsSync(edge) && "Edge is required for project switch timing",
  },
  async (t) => {
    const page = await browserFixture(t);
    const sampler = createProjectSampler(page);
    const source = { project: "source", thread: "a" };
    const target = { project: "target", thread: "b" };
    const value = await sampler.sample(target, { timeoutMs: 2_000 });
    assert.equal(value.status, "completed");
    assert.equal(value.clock, "click.eventTimeStamp");
    assert.ok(value.feedbackMs >= 0);
    assert.ok(value.readyMs >= value.feedbackMs + 120, JSON.stringify(value));

    assert.equal(
      (await sampler.sample(source, { timeoutMs: 2_000 })).status,
      "completed"
    );
    await page.send("Runtime.evaluate", {
      expression: "globalThis.fixtureHold = true",
    });
    const timedOut = await sampler.sample(target, { timeoutMs: 400 });
    assert.equal(timedOut.status, "timeout");
    assert.ok(timedOut.feedbackMs >= 0);
    assert.equal(timedOut.readyMs, null);
  }
);

test("the report pairs states by metric and preserves partial timeout evidence", async () => {
  const { summarizePairs, markdownReport } =
    await import("./project-switch-report.mjs");
  const report = {
    mode: "compare",
    conditions: {},
    restoration: { verified: true },
    pairs: [
      {
        order: ["enabled", "disabled"],
        samples: {
          enabled: { status: "completed", feedbackMs: 80, readyMs: 180 },
          disabled: { status: "completed", feedbackMs: 20, readyMs: 80 },
        },
      },
      {
        order: ["disabled", "enabled"],
        samples: {
          enabled: { status: "timeout", feedbackMs: 90, readyMs: null },
          disabled: { status: "completed", feedbackMs: 10, readyMs: 40 },
        },
      },
    ],
  };
  report.summary = summarizePairs(report.pairs);
  assert.deepEqual(report.summary.feedbackMs.deltas, [60, 80]);
  assert.equal(report.summary.feedbackMs.medianDifference, 70);
  assert.equal(report.summary.feedbackMs.screening, "insufficient");
  assert.deepEqual(report.summary.readyMs.deltas, [100, null]);
  assert.equal(report.summary.readyMs.comparable, 1);
  assert.equal(report.summary.readyMs.enabled.p95, null);
  assert.equal(report.summary.outcomes.enabled.timeout, 1);
  assert.match(
    markdownReport(report),
    /\| 2 \| 停用 → 启用 \| 90 \| — \| 10 \| 40 \| 80 \| — \| timeout \/ completed \|/u
  );
});

test("isolation uses complete rounds for the interaction and requires eight positive pairs", async () => {
  const { summarizeDiagnosis } = await import("./project-switch-report.mjs");
  const sample = (readyMs) => ({
    status: "completed",
    feedbackMs: 30,
    readyMs,
  });
  const report = {
    mode: "isolate",
    pairs: Array.from({ length: 10 }, (_, i) => ({
      samples: {
        A: sample(i < 8 ? 260 : 80),
        B: sample(180),
        C: sample(130),
        D: sample(110),
      },
    })),
  };
  summarizeDiagnosis(report);
  const median = ({ medianDifference }) => medianDifference;
  assert.deepEqual(
    Object.values(report.summary.comparisons).map(({ readyMs }) =>
      median(readyMs)
    ),
    [80, 20, 130, 70]
  );
  assert.deepEqual(report.summary.interaction.readyMs, {
    deltas: [60, 60, 60, 60, 60, 60, 60, 60, -120, -120],
    comparable: 10,
    medianDifference: 60,
    positive: 8,
    negative: 2,
    screening: "repeat-to-confirm",
  });
  report.pairs[0].samples.A.status = "invalid-state";
  report.pairs[1].samples.D = {
    status: "timeout",
    feedbackMs: 25,
    readyMs: null,
  };
  summarizeDiagnosis(report);
  assert.equal(report.summary.comparisons["A-B"].readyMs.comparable, 9);
  assert.equal(report.summary.comparisons["B-D"].feedbackMs.comparable, 10);
  assert.equal(report.summary.interaction.readyMs.comparable, 8);
  assert.equal(report.summary.interaction.readyMs.screening, "insufficient");

  const phase = { valid: true, appearance: {}, matches: [], mediaTime: 5 };
  const pair = report.pairs[2].samples;
  pair.A.verification = {
    before: phase,
    after: phase,
    targetPoint: { x: 20, y: 30 },
  };
  pair.C.verification = {
    before: phase,
    after: phase,
    targetPoint: { x: 20, y: 40 },
  };
  summarizeDiagnosis(report);
  assert.deepEqual(report.summary.conditionsCompared["A-C"], {
    checked: 1,
    differences: ["targetPoint"],
  });
  assert.equal(
    report.summary.comparisons["A-C"].readyMs.screening,
    "confounded"
  );
  assert.equal(report.summary.interaction.readyMs.screening, "confounded");
});

const panelFixture = `<!doctype html>
<main data-app-shell-main-surface>
  <button data-app-shell-workspace-layout-toggle="right-panel" aria-pressed="false">Panel</button>
  <button id="other">Other</button>
  <aside data-app-shell-focus-area="right-panel" aria-hidden="true" inert
    style="overflow:hidden;width:0;transition:width 170ms linear">
    <div data-app-shell-pane-content-viewport style="width:180px">
      <div role="tabpanel" data-app-shell-tab-panel-controller="right" data-tab-id="other" hidden>
        <button>Cached control</button>
      </div>
      <div role="tabpanel" data-app-shell-tab-panel-controller="right" data-tab-id="files" aria-busy="true">
        <button id="file" disabled>File</button>
      </div>
    </div>
  </aside>
</main>
<script>
const toggle = document.querySelector('[aria-pressed]');
const panel = document.querySelector('aside');
toggle.addEventListener('click', () => {
  const opening = toggle.getAttribute('aria-pressed') === 'false';
  toggle.setAttribute('aria-pressed', String(opening));
  panel.setAttribute('aria-hidden', String(!opening));
  panel.inert = !opening;
  panel.style.width = opening ? '180px' : '0px';
  const file = document.querySelector('#file');
  file.disabled = true;
  file.parentElement.setAttribute('aria-busy', 'true');
  if (opening && !globalThis.fixtureHold) {
    const showControl = () => {
      if (panel.getBoundingClientRect().width <= 1) {
        requestAnimationFrame(showControl);
        return;
      }
      setTimeout(() => {
        file.disabled = false;
        file.parentElement.setAttribute('aria-busy', 'false');
      }, 200);
    };
    requestAnimationFrame(showControl);
  }
});
</script>`;

const settingsFixture = `<!doctype html>
<main data-app-shell-main-surface>
  <button aria-label="Open profile menu" aria-haspopup="menu" aria-expanded="false">Profile</button>
  <div role="menu" hidden><button role="menuitem">Settings<kbd>Ctrl+,</kbd></button><button role="menuitem">Usage</button></div>
  <section id="settings" hidden data-app-shell-feature-navigation="true">
    <button role="link">Back to app</button>
    <nav data-settings-nav-scroll-container>
      <button data-settings-panel-slug="account" aria-current="page">Account</button>
    </nav>
    <div data-settings-panel>
      <div data-settings-search-entry="general-language"><button>Cached settings</button></div>
      <div data-settings-search-entry="account-plan" aria-busy="true"><button disabled>Manage plan</button></div>
    </div>
  </section>
</main>
<script>
const trigger = document.querySelector('[aria-haspopup]');
const menu = document.querySelector('[role="menu"]');
const settings = document.querySelector('#settings');
trigger.onclick = () => {
  menu.hidden = !menu.hidden;
  trigger.setAttribute('aria-expanded', String(!menu.hidden));
};
menu.firstElementChild.onclick = () => {
  trigger.click();
  const row = settings.querySelector('[data-settings-search-entry="account-plan"]');
  const control = row.querySelector('button');
  row.setAttribute('aria-busy', 'true');
  control.disabled = true;
  settings.hidden = false;
  requestAnimationFrame(() => {
    setTimeout(() => {
      row.removeAttribute('aria-busy');
      control.disabled = false;
    }, 160);
  });
};
settings.firstElementChild.onclick = () => { settings.hidden = true; };
</script>`;

test(
  "settings click waits for the current page controls and rejects an already open page",
  {
    timeout: 25_000,
    skip: !existsSync(edge) && "Edge is required for settings timing",
  },
  async (t) => {
    const { createNativeSampler } =
      await import("./native-interaction-sampler.mjs");
    const page = await browserFixture(t, settingsFixture);
    const sampler = createNativeSampler(page, "native-settings");
    const target = { destination: "account" };
    assert.equal((await sampler.sample(target)).status, "unhit");
    const armed = Promise.withResolvers();
    const manual = sampler.sample(target, {
      manual: true,
      timeoutMs: 2_000,
      onArmed: armed.resolve,
    });
    await armed.promise;
    assert.ok(await sampler.click("menu"));
    assert.ok(await sampler.click("start"));
    const sample = await manual;
    assert.equal(sample.status, "completed", JSON.stringify(sample));
    assert.ok(sample.feedbackMs >= 0);
    assert.ok(sample.readyMs >= sample.feedbackMs + 80, JSON.stringify(sample));
    assert.equal(sample.destination, "account");
    assert.equal((await sampler.sample(target)).status, "already-open");
    assert.ok(await sampler.click("close"));
    assert.ok(await sampler.click("menu"));
    const different = await sampler.sample({ destination: "appearance" });
    assert.equal(different.status, "destination-changed");
    assert.equal(different.readyMs, null);
    await evaluate(page, () => {
      const settings = document.querySelector("#settings");
      settings.setAttribute("data-sidebar-navigation-root", "");
      settings.firstElementChild.inert = true;
      const home = document.createElement("button");
      home.dataset.sidebarDestination = "builtin:home";
      home.textContent = "Home";
      home.onclick = () => {
        settings.hidden = true;
      };
      settings.before(home);
    });
    assert.ok(await sampler.click("close"));
    assert.equal((await sampler.read("state")).open, false);
    assert.ok(await sampler.idle());
  }
);

test(
  "right panel measures visible expansion, waits for the original tab and reports frame gaps",
  {
    timeout: 25_000,
    skip: !existsSync(edge) && "Edge is required for right panel timing",
  },
  async (t) => {
    const { createNativeSampler } =
      await import("./native-interaction-sampler.mjs");
    const page = await browserFixture(t, panelFixture);
    const sampler = createNativeSampler(page, "right-panel");
    const target = { destination: "files" };
    const sample = await sampler.sample(target, { timeoutMs: 1_500 });
    assert.equal(sample.status, "completed", JSON.stringify(sample));
    assert.ok(sample.feedbackMs >= 0);
    assert.ok(
      sample.readyMs >= sample.feedbackMs + 100,
      JSON.stringify(sample)
    );
    assert.ok(sample.longestFrameMs > 0);
    assert.equal((await sampler.sample(target)).status, "already-open");
    await sampler.click("close");
    await evaluate(page, async () => {
      await Promise.all(
        document
          .querySelector("aside")
          .getAnimations()
          .map((animation) => animation.finished)
      );
    });
    await evaluate(page, () => {
      globalThis.fixtureHold = true;
    });
    const timeout = await sampler.sample(target, { timeoutMs: 420 });
    assert.equal(timeout.status, "timeout");
    assert.ok(timeout.feedbackMs >= 0);
    assert.ok(timeout.longestFrameMs > 0);
    assert.equal(timeout.readyMs, null);
    assert.ok(await sampler.idle());

    await sampler.click("close");
    await evaluate(page, async () => {
      await Promise.all(
        document
          .querySelector("aside")
          .getAnimations()
          .map((animation) => animation.finished)
      );
      const panel = document.querySelector('[data-tab-id="files"]');
      const empty = document.createElement("p");
      empty.textContent = "No files in this folder";
      panel.append(empty);
      document
        .querySelector("[data-app-shell-workspace-layout-toggle]")
        .addEventListener(
          "click",
          () => {
            panel.removeAttribute("aria-busy");
          },
          { once: true }
        );
    });
    const empty = await sampler.sample(target, { timeoutMs: 1_500 });
    assert.equal(empty.status, "completed", JSON.stringify(empty));
  }
);

test(
  "cancelled, missed, repeated and unfocused attempts release the sampling entry",
  {
    timeout: 25_000,
    skip: !existsSync(edge) && "Edge is required for project switch timing",
  },
  async (t) => {
    const page = await browserFixture(t);
    const sampler = createProjectSampler(page);
    const source = { project: "source", thread: "a" };
    const target = { project: "target", thread: "b" };
    const missing = await sampler.sample({
      project: "target",
      thread: "missing",
    });
    assert.equal(missing.status, "unhit");

    async function input(selector) {
      const point = await evaluate(
        page,
        (selector) => {
          const bounds = document
            .querySelector(selector)
            .getBoundingClientRect();
          return {
            x: bounds.x + bounds.width / 2,
            y: bounds.y + bounds.height / 2,
          };
        },
        selector
      );
      for (const type of ["mousePressed", "mouseReleased"])
        await page.send("Input.dispatchMouseEvent", {
          type,
          ...point,
          button: "left",
          clickCount: 1,
        });
    }
    const controller = new AbortController();
    assert.equal(
      (
        await sampler.sample(target, {
          manual: true,
          signal: controller.signal,
          onArmed: () => controller.abort(),
        })
      ).status,
      "cancelled"
    );

    await evaluate(page, () => {
      globalThis.fixtureHold = true;
    });
    const arm = Promise.withResolvers();
    const repeated = sampler.sample(target, {
      manual: true,
      onArmed: arm.resolve,
    });
    await arm.promise;
    await input('[data-app-action-sidebar-thread-id="b"] button');
    await input('[data-app-action-sidebar-thread-id="b"] button');
    assert.equal((await repeated).status, "repeated-input");
    assert.equal((await sampler.sample(source)).status, "completed");

    const missedArm = Promise.withResolvers();
    const missed = sampler.sample(target, {
      manual: true,
      onArmed: missedArm.resolve,
    });
    await missedArm.promise;
    await input('[data-app-action-sidebar-thread-id="a"] button');
    assert.equal((await missed).status, "unhit");

    const focusArm = Promise.withResolvers();
    const unfocused = sampler.sample(target, {
      manual: true,
      onArmed: focusArm.resolve,
    });
    await focusArm.promise;
    await evaluate(page, () => window.dispatchEvent(new Event("blur")));
    assert.equal((await unfocused).status, "lost-focus");
    await evaluate(page, () => {
      globalThis.fixtureHold = false;
    });
    assert.equal((await sampler.sample(target)).status, "completed");
  }
);

async function installFixtureWallpaper(page) {
  await evaluate(page, () => {
    localStorage.setItem(
      "codex-wallpaper-p1-config",
      JSON.stringify({ enabled: true, settings: { fps: 30 } })
    );
    let enabled = true;
    let restoring = false;
    globalThis.__codexWallpaperApi = {
      identity: () => ({ runtimeHash: "fixture", styleHash: "fixture" }),
      startupPresentation: () =>
        !enabled ? "disabled" : restoring ? "waiting" : "visible",
      state: () => ({
        state: enabled ? "enabled" : "disabled",
        backgroundLayers: Number(enabled && !restoring),
        styles: Number(enabled),
        controls: Number(enabled),
        playerCount: 0,
        activeKind: "fixture",
        activeId: "same",
      }),
      enable(persist) {
        if (persist) throw Error("fixture must keep stored settings");
        enabled = true;
        restoring = true;
        setTimeout(() => {
          restoring = false;
        }, 200);
      },
      disable(persist) {
        if (persist) throw Error("fixture must keep stored settings");
        enabled = false;
      },
    };
  });
}

test(
  "project isolation measures four states with one video and restores after completion, timeout and cancellation",
  {
    timeout: 40_000,
    skip: !existsSync(edge) && "Edge is required for the isolation fixture",
  },
  async (t) => {
    const { runProjectDiagnosis } =
      await import("./project-switch-comparison.mjs");
    const { markdownReport } = await import("./project-switch-report.mjs");
    const page = await browserFixture(t);
    await installFixtureWallpaper(page);
    await evaluate(page, async () => {
      const config = JSON.parse(
        localStorage.getItem("codex-wallpaper-p1-config")
      );
      config.settings.projectSidebarBlur = 6;
      localStorage.setItem("codex-wallpaper-p1-config", JSON.stringify(config));
      const style = document.createElement("style");
      style.id = "codex-wallpaper-p1-style";
      style.textContent = `body [data-slate-sidebar-content] { background-color: rgb(10, 20, 30); backdrop-filter: var(--codex-wallpaper-project-sidebar-blur); }
      :root { --codex-wallpaper-project-sidebar-blur: blur(6px); }
      body [data-app-shell-main-surface]:has([data-composer-surface-variant]) { background-color: rgb(40, 50, 60); }`;
      for (const composer of document.querySelectorAll(
        "[data-composer-input]"
      )) {
        composer.setAttribute("data-composer-surface-variant", "");
        composer
          .closest("[data-app-shell-main-surface]")
          .setAttribute("data-fixture-composer", "");
      }
      const root = document.createElement("div");
      root.id = "codex-wallpaper-p1";
      root.innerHTML = `<div data-codex-wallpaper-layer><div class="media"><video muted autoplay style="width:64px;height:48px"></video></div></div>`;
      document.body.append(style, root);
      // The runtime binds appearance settings into the live declarations.
      style.sheet.cssRules[0].style.setProperty("backdrop-filter", "blur(6px)");
      const canvas = document.createElement("canvas");
      const ctx = canvas.getContext("2d");
      let frame = 0;
      let tick = 0;
      setInterval(() => {
        if (globalThis.fixtureSlowVideo && ++tick % 20 !== 0) return;
        ctx.fillStyle = `rgb(${frame++ % 255} 10 30)`;
        ctx.fillRect(0, 0, canvas.width, canvas.height);
      }, 33);
      const video = root.querySelector("video");
      video.srcObject = canvas.captureStream(30);
      await video.play();
      await new Promise((resolve) => video.requestVideoFrameCallback(resolve));
      const api = globalThis.__codexWallpaperApi;
      const state = api.state;
      api.state = () => ({ ...state(), playerCount: 1 });
      const sidebar = document.querySelector("[data-slate-sidebar-content]");
      globalThis.wallFixture = { video, style, sidebar, clicks: [] };
      document
        .querySelector('[data-app-action-sidebar-thread-id="b"] button')
        .addEventListener("click", () => {
          const { backdropFilter, backgroundColor } = getComputedStyle(sidebar);
          wallFixture.clicks.push([
            video.paused,
            backdropFilter,
            backgroundColor,
          ]);
        });
    });
    const options = {
      mode: "isolate",
      isolation: { group: "project-sidebar" },
      source: { project: "source", thread: "a" },
      target: { project: "target", thread: "b" },
      pairs: 2,
      settleMs: 80,
      warmup: 0,
    };
    const inspect = () =>
      evaluate(page, () => {
        const { video, style, sidebar, clicks } = wallFixture;
        return {
          clicks,
          sameVideo:
            video === document.querySelector("#codex-wallpaper-p1 video"),
          paused: video.paused,
          backdrop: style.sheet.cssRules[0].style.backdropFilter,
          chatSelector: style.sheet.cssRules[2].selectorText,
          source: document.querySelector(
            '[data-app-action-sidebar-thread-id="a"]'
          ).dataset.appActionSidebarThreadSelected,
          settings: localStorage.getItem("codex-wallpaper-p1-config"),
        };
      });
    const complete = await runProjectDiagnosis(page, options);
    assert.equal(complete.status, "completed", JSON.stringify(complete));
    assert.deepEqual(
      complete.pairs.map(({ order }) => order),
      [
        ["A", "C", "B", "D"],
        ["D", "B", "C", "A"],
      ]
    );
    assert.equal(complete.summary.comparisons["A-C"].readyMs.comparable, 2);
    assert.equal(complete.summary.interaction.readyMs.comparable, 2);
    assert.deepEqual(
      complete.summary.conditionsCompared["A-C"].differences,
      []
    );
    assert.ok(
      complete.summary.conditionsCompared["A-C"].intended.includes(
        "before.sidebar.backdrop-filter"
      )
    );
    assert.match(markdownReport(complete), /A − C/);
    for (const { samples } of complete.pairs) {
      assert.equal(
        samples.B.verification.before.mediaTime,
        samples.D.verification.before.mediaTime
      );
      for (const [state, sample] of Object.entries(samples)) {
        assert.ok(
          sample.verification.before.frames.callbacks === 0 ||
            ["A", "C"].includes(state)
        );
        assert.equal(
          sample.verification.after.frames.callbacks > 0,
          ["A", "C"].includes(state)
        );
        if (["B", "D"].includes(state)) {
          assert.equal(
            sample.verification.before.mediaTime,
            sample.verification.after.mediaTime
          );
        }
      }
    }
    const first = await inspect();
    assert.deepEqual(first.clicks.slice(0, 4), [
      [false, "blur(6px)", "rgb(10, 20, 30)"],
      [false, "none", "rgb(10, 20, 30)"],
      [true, "blur(6px)", "rgb(10, 20, 30)"],
      [true, "none", "rgb(10, 20, 30)"],
    ]);
    const assertRestored = async (report, paused) => {
      for (const key of [
        "verified",
        "cleanupVerified",
        "originalConversation",
        "temporaryStylesRemoved",
        "originalPlayback",
      ]) {
        assert.equal(
          report.restoration[key],
          true,
          JSON.stringify(report.restoration)
        );
      }
      const actual = await inspect();
      assert.equal(actual.sameVideo, true);
      assert.equal(actual.paused, paused);
      assert.equal(actual.backdrop, "blur(6px)");
      assert.equal(actual.source, "true");
      assert.equal(actual.settings, first.settings);
      assert.equal(actual.chatSelector, first.chatSelector);
    };
    await assertRestored(complete, false);

    const timeout = await runProjectDiagnosis(page, {
      ...options,
      pairs: 1,
      timeoutMs: 20,
    });
    assert.equal(
      timeout.pairs[0].samples.A.status,
      "timeout",
      JSON.stringify(timeout)
    );
    assert.equal(timeout.summary.interaction.readyMs.comparable, 0);
    await assertRestored(timeout, false);

    const { makeProjectSwitchTracer } =
      await import("./project-switch-trace.mjs");
    const directory = await mkdtemp(join(tmpdir(), "codex-isolation-trace-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const traced = await runProjectDiagnosis(page, {
      ...options,
      isolation: {
        group: "chat",
        rules: [2],
        replacement:
          "body [data-app-shell-main-surface][data-fixture-composer]",
        contrast: "B-D",
      },
      pairs: 1,
      trace: makeProjectSwitchTracer(page, directory),
    });
    assert.deepEqual(traced.pairs[0].order, ["B", "D"]);
    assert.deepEqual(traced.summary.conditionsCompared["B-D"], {
      checked: 1,
      differences: [],
    });
    assert.equal(
      traced.pairs[0].samples.D.verification.after.matches[0].equivalent,
      true
    );
    for (const sample of Object.values(traced.pairs[0].samples)) {
      assert.equal(
        sample.traceSummary.boundary,
        "user-timing-marks",
        JSON.stringify(sample)
      );
      assert.ok(
        Math.abs(sample.traceSummary.intervalMs - sample.readyMs) < 2,
        JSON.stringify(sample)
      );
      assert.ok(
        sample.traceSummary.clickDispatchMs > 0,
        JSON.stringify(sample)
      );
      assert.ok("UpdateLayoutTree" in sample.traceSummary.renderer);
      const file = JSON.parse(
        await readFile(join(directory, sample.trace), "utf8")
      );
      assert.ok(
        file.traceEvents.some(
          ({ name }) => name === "codex-wallpaper-project-switch-ready"
        )
      );
    }
    await assertRestored(traced, false);

    await evaluate(page, () => {
      globalThis.fixtureSlowVideo = true;
    });
    const slowVideo = await runProjectDiagnosis(page, {
      ...options,
      isolation: { ...options.isolation, contrast: "A-B" },
      pairs: 1,
    });
    await evaluate(page, () => {
      globalThis.fixtureSlowVideo = false;
    });
    assert.equal(
      slowVideo.pairs[0].samples.A.status,
      "completed",
      JSON.stringify(slowVideo)
    );
    await assertRestored(slowVideo, false);

    const duringReset = new AbortController();
    await evaluate(page, () => {
      globalThis.fixtureDelaySource = true;
    });
    const resetting = runProjectDiagnosis(page, {
      ...options,
      isolation: { ...options.isolation, contrast: "A-B" },
      pairs: 1,
      signal: duringReset.signal,
    });
    try {
      const deadline = Date.now() + 5_000;
      let observed = false;
      while (!observed && Date.now() < deadline) {
        observed = await evaluate(page, () =>
          Boolean(globalThis.fixtureSourceResetPending)
        );
        if (!observed) await sleep(15);
      }
      assert.equal(observed, true);
    } finally {
      duringReset.abort();
    }
    const interruptedReset = await resetting;
    assert.equal(interruptedReset.status, "cancelled");
    assert.equal(interruptedReset.pairs[0].samples.B.status, "cancelled");
    await assertRestored(interruptedReset, false);
    await evaluate(page, () => {
      globalThis.fixtureDelaySource = false;
    });

    await evaluate(page, () => wallFixture.video.pause());
    const controller = new AbortController();
    const pending = runProjectDiagnosis(page, {
      ...options,
      firstState: "C",
      settleMs: 300,
      signal: controller.signal,
    });
    try {
      const deadline = Date.now() + 3_000;
      while ((await inspect()).backdrop && Date.now() < deadline)
        await sleep(20);
      const running = await inspect();
      assert.equal(running.backdrop, "");
      assert.equal(running.paused, false);
    } finally {
      controller.abort();
    }
    const cancelled = await pending;
    assert.equal(cancelled.status, "cancelled");
    await assertRestored(cancelled, true);

    await evaluate(page, () => {
      wallFixture.style.sheet.cssRules[0].style.backdropFilter = "blur(18px)";
    });
    const wrongBinding = await runProjectDiagnosis(page, options);
    assert.equal(wrongBinding.status, "blocked");
    assert.match(wrongBinding.error, /当前壁纸样式已有临时改动/);
    assert.equal(wrongBinding.pairs.length, 0);
    assert.equal((await inspect()).backdrop, "blur(18px)");

    await evaluate(page, () => {
      wallFixture.style.sheet.cssRules[0].style.backdropFilter = "blur(6px)";
      wallFixture.style.sheet.cssRules[2].style.backgroundColor = "red";
    });
    const foreignChange = await runProjectDiagnosis(page, options);
    assert.equal(foreignChange.status, "blocked");
    assert.match(foreignChange.error, /当前壁纸样式已有临时改动/);
    assert.equal(foreignChange.pairs.length, 0);
    assert.equal(foreignChange.restoration.cleanupVerified, true);
    assert.equal(
      await evaluate(
        page,
        () => wallFixture.style.sheet.cssRules[2].style.backgroundColor
      ),
      "red"
    );
  }
);

test(
  "comparison uses alternating runs and restores wallpaper after ending or cancellation",
  {
    timeout: 25_000,
    skip: !existsSync(edge) && "Edge is required for the comparison fixture",
  },
  async (t) => {
    const { readWallpaper, runProjectDiagnosis } =
      await import("./project-switch-comparison.mjs");
    const page = await browserFixture(t);
    await installFixtureWallpaper(page);
    const source = { project: "source", thread: "a" };
    const target = { project: "target", thread: "b" };
    const options = {
      mode: "compare",
      source,
      target,
      pairs: 2,
      timeoutMs: 1500,
      settleMs: 0,
      warmup: 0,
    };
    const complete = await runProjectDiagnosis(page, options);
    assert.equal(complete.status, "completed", JSON.stringify(complete));
    assert.deepEqual(
      complete.pairs.map((pair) => pair.order),
      [
        ["enabled", "disabled"],
        ["disabled", "enabled"],
      ]
    );
    assert.equal(complete.summary.readyMs.comparable, 2);
    assert.deepEqual(complete.restoration, {
      verified: true,
      originalConversation: true,
      cleanupVerified: true,
    });

    const controller = new AbortController();
    const cancelled = runProjectDiagnosis(page, {
      ...options,
      firstState: "disabled",
      settleMs: 300,
      signal: controller.signal,
    });
    try {
      const deadline = Date.now() + 2_000;
      while ((await readWallpaper(page)).enabled && Date.now() < deadline)
        await sleep(25);
      assert.equal((await readWallpaper(page)).enabled, false);
    } finally {
      controller.abort();
    }
    const interrupted = await cancelled;
    assert.equal(interrupted.status, "cancelled");
    assert.equal(interrupted.restoration.verified, true);
    assert.equal((await readWallpaper(page)).enabled, true);

    await evaluate(page, () => globalThis.__codexWallpaperApi.disable(false));
    const initiallyDisabled = await runProjectDiagnosis(page, {
      ...options,
      pairs: 1,
      firstState: "disabled",
    });
    assert.equal(initiallyDisabled.status, "completed");
    assert.equal(initiallyDisabled.summary.readyMs.comparable, 1);
    assert.equal(initiallyDisabled.restoration.cleanupVerified, true);
    assert.equal((await readWallpaper(page)).enabled, false);
  }
);

test(
  "right panel comparison requires a collapsed start and restores it after both groups",
  {
    timeout: 25_000,
    skip: !existsSync(edge) && "Edge is required for panel comparison",
  },
  async (t) => {
    const { runProjectDiagnosis } =
      await import("./project-switch-comparison.mjs");
    const { createNativeSampler } =
      await import("./native-interaction-sampler.mjs");
    const { markdownReport } = await import("./project-switch-report.mjs");
    const page = await browserFixture(t, panelFixture);
    await installFixtureWallpaper(page);
    const sampler = createNativeSampler(page, "right-panel");
    assert.equal(
      (await sampler.sample({ destination: "files" })).status,
      "completed"
    );
    const options = {
      mode: "compare",
      scenario: "right-panel",
      pairs: 2,
      timeoutMs: 1_500,
      settleMs: 0,
      warmup: 0,
    };
    const blocked = await runProjectDiagnosis(page, options);
    assert.equal(blocked.status, "blocked");
    assert.equal(blocked.pairs.length, 0);
    assert.equal((await sampler.read("state")).open, true);
    assert.ok(await sampler.click("close"));
    await evaluate(page, async () => {
      await Promise.all(
        document
          .querySelector("aside")
          .getAnimations()
          .map((animation) => animation.finished)
      );
    });
    const report = await runProjectDiagnosis(page, options);
    assert.equal(report.status, "completed", JSON.stringify(report));
    assert.equal(report.summary.longestFrameMs.comparable, 2);
    assert.match(markdownReport(report), /最长帧间隔/);
    assert.equal((await sampler.read("state")).destination, "files");
    assert.equal((await sampler.read("state")).closed, true);
    assert.deepEqual(report.restoration, {
      verified: true,
      originalView: true,
      cleanupVerified: true,
    });

    const budget = await runProjectDiagnosis(page, {
      ...options,
      pairs: 1,
      timeoutMs: 80,
    });
    assert.equal(budget.pairs[0].samples.enabled.status, "timeout");
    assert.equal(budget.pairs[0].samples.disabled.status, "timeout");
    assert.deepEqual(budget.restoration, report.restoration);
  }
);

test(
  "settings comparison preserves unknown history, pairs repeat opens and restores after cancellation",
  {
    timeout: 25_000,
    skip: !existsSync(edge) && "Edge is required for settings comparison",
  },
  async (t) => {
    const { readWallpaper, runProjectDiagnosis } =
      await import("./project-switch-comparison.mjs");
    const { createNativeSampler } =
      await import("./native-interaction-sampler.mjs");
    const { markdownReport } = await import("./project-switch-report.mjs");
    const page = await browserFixture(t, settingsFixture);
    await installFixtureWallpaper(page);
    const sampler = createNativeSampler(page, "native-settings");
    const options = {
      mode: "compare",
      scenario: "native-settings",
      pairs: 2,
      timeoutMs: 1_500,
      settleMs: 0,
      warmup: 0,
    };
    const report = await runProjectDiagnosis(page, options);
    assert.equal(report.status, "completed", JSON.stringify(report));
    assert.equal(report.pairs[0].samples.enabled.opening, "unknown");
    assert.equal(report.pairs[0].samples.disabled.opening, "repeat");
    assert.equal(report.summary.openings.first.readyMs.comparable, 0);
    assert.equal(report.summary.openings.repeat.readyMs.comparable, 1);
    assert.deepEqual(report.restoration, {
      verified: true,
      originalView: true,
      cleanupVerified: true,
    });
    assert.match(markdownReport(report), /首次打开.*样本不足/);
    assert.equal((await sampler.read("state")).open, false);

    await sampler.click("menu");
    const controller = new AbortController();
    const running = runProjectDiagnosis(page, {
      ...options,
      firstState: "disabled",
      settleMs: 250,
      signal: controller.signal,
    });
    try {
      const deadline = Date.now() + 4_000;
      while (
        Date.now() < deadline &&
        (!(await sampler.read("state")).open ||
          (await readWallpaper(page)).enabled)
      ) {
        await sleep(25);
      }
      assert.equal((await sampler.read("state")).open, true);
      assert.equal((await readWallpaper(page)).enabled, false);
    } finally {
      controller.abort();
    }
    const cancelled = await running;
    assert.equal(cancelled.status, "cancelled");
    assert.deepEqual(cancelled.restoration, report.restoration);
    assert.equal((await readWallpaper(page)).enabled, true);
    assert.equal((await sampler.read("state")).open, false);
    assert.equal((await sampler.read("state")).menuOpen, true);
  }
);
