import { access, readdir, unlink, lstat } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { inspectHostLock } from "./host-lock.mjs";

async function idle() {
  for (const file of await readdir(tmpdir())) {
    const match = /^codex-wallpaper-host-(\d+)\.lock$/.exec(file);
    if (match && (await inspectHostLock(Number(match[1]))).valid) return false;
  }
  return true;
}

async function clearCache() {
  let folder = process.env.LOCALAPPDATA;
  for (const part of ["CodexWallpaper", "P0b"]) {
    folder = join(folder, part);
    const info = await lstat(folder, { throwIfNoEntry: false });
    if (!info) return;
    if (!info.isDirectory() || info.isSymbolicLink())
      throw Error("Unsafe cache path");
  }
  for (const file of await readdir(folder, { withFileTypes: true })) {
    if (
      file.isFile() &&
      /^(?:dedicated-session\.json|startup-preview\.json|startup-motion-[\da-f-]{36}\.webm|startup-clock-[\da-f]{32}\.txt|\d{8}-\d{6}-[\da-f]{32}\.json)$/.test(
        file.name
      )
    )
      await unlink(join(folder, file.name));
  }
}

switch (process.argv[2]) {
  case "verify":
    await import("./wallpaper-host.mjs");
    await import("./startup-preview.mjs");
    for (const path of [
      "./Start-CodexWallpaper.ps1",
      "./startup-supervisor.mjs",
      "./vendor/dsh-wallpaper-engine/LICENSE",
      "../node_modules/webwallgl/webwallgl.global.min.js",
      "../node_modules/webwallgl/LICENSE",
      "./node-LICENSE",
    ])
      await access(new URL(path, import.meta.url));
    console.log(process.execPath);
    break;
  case "idle":
  case "clear-cache":
    if (!(await idle())) process.exitCode = 2;
    else if (process.argv[2] === "clear-cache") await clearCache();
    break;
  default:
    process.exitCode = 1;
}
