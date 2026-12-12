import { watch } from "node:fs";
import { readFile, realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import { enumerateProjects } from "./wallpaper-library.mjs";

const key = (file) => resolve(file).toLowerCase();
const numeric = [
  "alignment",
  "alignmentposition",
  "alignmentx",
  "alignmenty",
  "alignmentz",
  "rate",
  "volume",
  "wec_brs",
  "wec_con",
  "wec_hue",
  "wec_sa",
];

function mapProperties(raw) {
  const props = Object.fromEntries(
    numeric.filter((k) => Number.isFinite(raw[k])).map((k) => [k, raw[k]])
  );
  if (raw.wec_e === true) props.wec_e = true;
  const custom = Object.entries(raw).filter(
    ([k, v]) =>
      !numeric.includes(k) &&
      !k.startsWith("wec_") &&
      /^[a-z][\w-]{0,63}$/i.test(k) &&
      (typeof v === "boolean" || Number.isFinite(v))
  );
  if (custom.length) props.custom = Object.fromEntries(custom);
  return props;
}

function mapSettings(document, projects) {
  const profiles = Object.values(document).filter(
    (p) => p?.general?.wallpaperconfig?.selectedwallpapers
  );
  const profile =
    profiles.find((p) => p === document[process.env.USERNAME]) ??
    (profiles.length === 1 && profiles[0]);
  if (!profile) return null;
  const { general, wproperties = {} } = profile;
  const monitors = general.wallpaperconfig.selectedwallpapers;
  const monitor = monitors.Monitor0 ? "Monitor0" : Object.keys(monitors)[0];
  const selected = monitors[monitor];
  const index = new Map(projects.map((p) => [key(p.fileAbs), String(p.id)]));
  const lookup = (path) => typeof path === "string" && index.get(key(path));
  const active = lookup(selected?.file);
  if (!active) return null;
  const { items = [], settings = {} } = selected.playlist ?? {};
  const ids = items.map(lookup).filter(Boolean);
  const properties = {};
  for (const [path, perMonitor] of Object.entries(wproperties)) {
    const id = lookup(path);
    const raw = perMonitor?.[monitor];
    if (!id || !raw) continue;
    const props = mapProperties(raw);
    if (Object.keys(props).length) properties[id] = props;
  }
  const presets = [];
  for (const [path, entry] of Object.entries({
    ...profile.wpresets,
    ...general.wpresets,
  })) {
    const id = lookup(path);
    if (!id || !Array.isArray(entry?.presets)) continue;
    for (const preset of entry.presets) {
      const { name, properties: raw } = preset ?? {};
      if (
        typeof name !== "string" ||
        !name.trim() ||
        !raw ||
        typeof raw !== "object" ||
        Array.isArray(raw)
      )
        continue;
      presets.push({ id, name, properties: mapProperties(raw) });
    }
  }
  const delay =
    settings.mode === "timer" && Number.isFinite(settings.delay)
      ? settings.delay
      : 0;
  const volume = general.defaultproperties?.volume;
  return {
    active,
    presets,
    ids,
    skipped: items.length - ids.length,
    properties,
    volume: Number.isFinite(volume) ? volume : undefined,
    random: settings.order === "random",
    minutes: delay > 0 ? Math.min(120, delay / 60) : 0,
  };
}

export async function readEngineSettings() {
  const library = await enumerateProjects();
  if (!library) return null;
  const json = await readFile(join(library.installDir, "config.json"), "utf8");
  return mapSettings(JSON.parse(json.replace(/^\uFEFF/, "")), library.projects);
}

export function engineSync(send) {
  let controller;
  return async (mode, token) => {
    if (mode === "presets") {
      const data = await readEngineSettings().catch(() => null);
      return send(
        token,
        data?.presets.map(({ id, name }) => ({ id, name })) ?? null
      );
    }
    controller?.abort();
    controller = null;
    if (mode !== "once" && mode !== "auto") return;
    controller = new AbortController();
    const { signal } = controller;
    let timer,
      revision = 0;
    async function update() {
      const current = ++revision;
      const data = await readEngineSettings().catch(() => null);
      if (!signal.aborted && revision === current) await send(token, data);
    }
    if (mode === "auto") {
      const library = await enumerateProjects().catch(() => null);
      if (signal.aborted) return;
      if (!library) return send(token, null);
      const failed = () => {
        if (signal.aborted) return;
        controller.abort();
        void send(token, null);
      };
      try {
        // Windows reports long paths even when Steam was found via an 8.3 alias.
        const directory = await realpath(library.installDir);
        if (signal.aborted) return;
        watch(directory, { signal, persistent: false }, (_, name) => {
          if (name && name.toLowerCase() !== "config.json") return;
          clearTimeout(timer);
          timer = setTimeout(update, 250);
        }).on("error", failed);
        signal.addEventListener("abort", () => clearTimeout(timer));
      } catch {
        return failed();
      }
    }
    await update();
  };
}
