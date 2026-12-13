import { chromium } from "playwright-core";
import { runtimeSource } from "./client-runtime.mjs";
import test from "node:test";
import assert from "node:assert/strict";
const shell =
  '<div data-app-shell-frame data-app-shell-feature-navigation="false"><header style="height:46px" data-app-shell-titlebar><button data-app-shell-workspace-layout-toggle="right-panel">Tabs</button></header><div data-app-shell-workspace-row><div data-app-shell-workspace style="display:flex;height:calc(100vh - 46px)"><div data-app-shell-surface-backing></div><aside data-app-shell-left-panel-appearance style="width:20%;position:relative;z-index:1"></aside><main data-app-shell-main-surface style="width:80%"><div class="pt-(--app-shell-header-height)" style="display:flex;height:100%"><div data-app-shell-main-pane style="width:60%"><div data-composer-surface-variant style="position:fixed;bottom:5px;height:60px"></div></div><aside data-app-shell-focus-area="right-panel" style="width:40%"><div data-app-shell-tabs style="height:100%"><div role="tabpanel" data-app-shell-tab-panel-controller><div data-new-tab-scroll-root></div></div></div></aside></div></main></div></div></div>';
const settings =
  '<div data-app-shell-frame data-app-shell-feature-navigation="false" style="display:flex;height:100vh"><nav data-settings-nav-scroll-container style="width:20%"></nav><main data-app-shell-main-surface style="width:80%"><div data-settings-panel style="height:100%"><div class="electron:bg-surface" style="height:100%;background:#181818"></div></div></main></div>';
test("dragging blur and settings sliders only changes the intended wallpaper pixels", async (t) => {
  const b = await chromium.launch({ channel: "msedge" });
  t.after(() => b.close());
  let p = await b.newPage({ viewport: { width: 1280, height: 940 } });
  p.setDefaultTimeout(2200);
  let errors = [];
  p.on("pageerror", (e) => errors.push(e.message));
  await p.route("http://localhost/**", (r) =>
    r.fulfill({
      contentType: "text/html",
      body:
        '<html data-theme="dark"><body style="margin:0">' +
        shell +
        "</body></html>",
    })
  );
  await p.goto("http://localhost/");
  const data = await p.evaluate(() => {
    const c = document.createElement("canvas");
    c.width = 1280;
    c.height = 940;
    const g = c.getContext("2d");
    for (let i = 0; i < 1280; i += 8) {
      g.fillStyle = i % 16 ? "#fff" : "#000";
      g.fillRect(i, 0, 8, 940);
    }
    return c.toDataURL();
  });
  const library = ["Alpha", "Beta", "Gamma"].map((title, i) => ({
    id: String(i + 1),
    title,
    type: "image",
    playable: true,
    assetDataUrl: data,
  }));
  const src = runtimeSource({ library }),
    key = () => p.keyboard.press("Alt+Shift+s"),
    q = (s) => p.locator(s).first(),
    click = (s) => q(s).click(),
    sleep = (ms) => p.waitForTimeout(ms),
    tab = (i) => click("[data-panel-page=" + i + "]");
  const set = async (sel, val) => {
    const e = q(sel);
    await e.scrollIntoViewIfNeeded();
    await sleep(250);
    const r = await e.boundingBox();
    let [cur, max] = await e.evaluate((i) => [+i.value, +i.max]);
    let x = (v) => r.x + 7 + ((r.width - 14) * v) / max;
    await p.mouse.move(x(cur), r.y + r.height / 2);
    await p.mouse.down();
    await p.mouse.move(x(val), r.y + r.height / 2, { steps: 9 });
    await p.mouse.up();
    await sleep(120);
    if ((await e.inputValue()) != String(val))
      errors.push("drag failed " + sel);
  };
  const shot = async () => {
    await sleep(280);
    const png = await p.screenshot();
    return p.evaluate(async (s) => {
      let img = new Image();
      img.src = "data:image/png;base64," + s;
      await img.decode();
      let c = document.createElement("canvas");
      c.width = 1280;
      c.height = 940;
      let g = c.getContext("2d");
      g.drawImage(img, 0, 0);
      return [
        [40, 400],
        [500, 400],
        [1040, 400],
        [1040, 25],
      ].map(([x, y]) => {
        let a = Array.from(g.getImageData(x, y, 140, 1).data).filter(
          (_, i) => i % 4 === 0
        );
        return Math.max(...a) - Math.min(...a);
      });
    }, png.toString("base64"));
  };
  await p.evaluate(src);
  await key();
  await sleep(300);
  await q(".card:visible").hover();
  await click(".card:visible [data-entry-action=use]");
  await key();
  const base = await shot();

  for (const k of ["rightBlur", "chatBlur", "projectSidebarBlur"]) {
    await key();
    await tab("appearance");
    await set("[data-setting=" + k + "]", 24);
    await key();
    const pixels = await shot();

    const zones = {
      rightBlur: [2, 3],
      chatBlur: [1],
      projectSidebarBlur: [0],
    }[k];
    pixels.forEach((x, i) => {
      if (
        zones.includes(i)
          ? base[i] < 30 || x > base[i] * 0.6
          : Math.abs(x - base[i]) > 5
      )
        errors.push(k + " zone " + i);
    });
    await key();
    await set("[data-setting=" + k + "]", 0);
    await key();
  }
  // Wide bands remain visible through the sticky header's local blur.
  await p.evaluate(() => {
    document.querySelector("#codex-wallpaper-p1 .media img").style.visibility =
      "hidden";
    document.querySelector("#codex-wallpaper-p1 .media").style.background =
      "linear-gradient(to right, black 570px, white 570px)";
    document.body.innerHTML =
      '<main data-app-shell-main-surface style="height:100vh"><div class="bg-surface" style="background:#181818;height:100%"><div data-profile-scroll></div></div></main>';
  });
  const profile = await shot();
  assert.ok(
    profile[1] > 45 && profile[1] < 240,
    "profile must reveal the wallpaper"
  );
  await p.evaluate((html) => {
    document.body.innerHTML = html;
    const header = document.createElement("div");
    header.className = "sticky z-30 bg-surface after:from-surface";
    header.style.cssText =
      "background:#181818;position:absolute;inset:360px 0 auto;height:80px";
    document.querySelector("[data-settings-panel]").append(header);
  }, settings);
  const header = await shot();
  assert.ok(
    header[1] > 35 && header[1] < 200,
    "sticky filters should remain translucent"
  );
  await p.evaluate((html) => {
    document.querySelector("#codex-wallpaper-p1 .media img").style.visibility =
      "";
    document.querySelector("#codex-wallpaper-p1 .media").style.background = "";
    document.body.innerHTML = html;
  }, settings);
  const native = await shot();

  if (native[2] < 20) errors.push("opaque settings");
  await key();
  await tab("appearance");
  for (const val of [0, 100]) {
    await set("[data-surface-override-value=settings]", val);
    await key();
    const pixels = await shot();
    assert.ok(val === 0 ? pixels[2] > native[2] + 25 : pixels[2] < 5);
    await key();
  }
  assert.deepEqual(errors, []);
});
