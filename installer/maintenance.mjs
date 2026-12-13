import {
  access,
  readdir,
  unlink,
  lstat,
  copyFile,
  mkdir,
  cp,
} from "node:fs/promises";
import { join, dirname } from "node:path";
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

// Inno's rollback removes new files but does not recover overwritten bytes.
// Snapshot only files that the verified candidate is about to replace.
async function backup(destination) {
  const candidate = join(import.meta.dirname, "candidate");
  const previous = join(import.meta.dirname, "previous");
  await mkdir(previous, { recursive: true });
  for (const name of await readdir(candidate, { recursive: true })) {
    if (!(await lstat(join(candidate, name))).isFile()) continue;
    const source = join(destination, name);
    const info = await lstat(source, { throwIfNoEntry: false });
    if (!info) continue;
    if (!info.isFile() || info.isSymbolicLink())
      throw Error("Unexpected file type");
    const saved = join(previous, name);
    await mkdir(dirname(saved), { recursive: true });
    await copyFile(source, saved);
  }
}

switch (process.argv[2]) {
  case "backup":
    await backup(process.argv[3]);
    break;
  case "restore":
    await cp(join(import.meta.dirname, "previous"), process.argv[3], {
      recursive: true,
    });
    break;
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
    // Windows PowerShell may decode redirected UTF-8 paths using the system code page.
    if (
      process.execPath.toLowerCase() !==
      join(import.meta.dirname, "node.exe").toLowerCase()
    )
      throw Error("Unexpected Node runtime");
    console.log("runtime-verified");
    break;
  case "idle":
  case "clear-cache":
    if (!(await idle())) process.exitCode = 2;
    else if (process.argv[2] === "clear-cache") await clearCache();
    break;
  default:
    process.exitCode = 1;
}
