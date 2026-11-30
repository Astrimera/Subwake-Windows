import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(scriptDir, "..");
const electronPkgDir = path.join(appRoot, "node_modules", "electron");
const distDir = path.join(electronPkgDir, "dist");
const electronExe = path.join(distDir, "electron.exe");
const pathTxt = path.join(electronPkgDir, "path.txt");

function readTargetVersion() {
  try {
    const pkgPath = path.join(electronPkgDir, "package.json");
    const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
    if (pkg && typeof pkg.version === "string" && pkg.version.trim()) {
      return pkg.version.trim();
    }
  } catch {
    // fallback to expected default version
  }
  return "45.2.1";
}

function findCachedZip(cacheRoot, filenames) {
  if (!cacheRoot || !fs.existsSync(cacheRoot)) return null;

  for (const name of filenames) {
    const direct = path.join(cacheRoot, name);
    if (fs.existsSync(direct) && fs.statSync(direct).isFile()) {
      return direct;
    }
  }

  let entries;
  try {
    entries = fs.readdirSync(cacheRoot, { withFileTypes: true });
  } catch {
    return null;
  }

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const subDir = path.join(cacheRoot, entry.name);
    for (const name of filenames) {
      const candidate = path.join(subDir, name);
      try {
        if (fs.statSync(candidate).isFile()) {
          return candidate;
        }
      } catch {
        // continue scanning
      }
    }
  }
  return null;
}

function extractZip(zipPath, destination) {
  fs.mkdirSync(destination, { recursive: true });
  try {
    execFileSync("tar.exe", ["-xf", zipPath, "-C", destination], {
      stdio: "inherit",
      windowsHide: true,
    });
    return;
  } catch {
    // Fallback to PowerShell Expand-Archive if tar.exe is unavailable
  }

  execFileSync(
    "powershell.exe",
    [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      "Expand-Archive -LiteralPath $env:SUBWAKE_ELECTRON_ZIP -DestinationPath $env:SUBWAKE_ELECTRON_DEST -Force",
    ],
    {
      stdio: "inherit",
      windowsHide: true,
      env: {
        ...process.env,
        SUBWAKE_ELECTRON_ZIP: zipPath,
        SUBWAKE_ELECTRON_DEST: destination,
      },
    }
  );
}

function ensurePathTxt() {
  if (!fs.existsSync(pathTxt)) {
    fs.writeFileSync(pathTxt, "electron.exe", "utf8");
  }
}

function main() {
  if (!fs.existsSync(electronPkgDir)) {
    console.error(
      `[setup-electron] Missing ${electronPkgDir}. Run npm install first.`
    );
    process.exit(1);
  }

  if (fs.existsSync(electronExe)) {
    ensurePathTxt();
    console.log(`[setup-electron] Verified Electron binary: ${electronExe}`);
    return;
  }

  const version = readTargetVersion();
  const targetNames = Array.from(
    new Set([
      `electron-v${version}-win32-x64.zip`,
      "electron-v45.2.1-win32-x64.zip",
    ])
  );

  const localAppData =
    process.env.LOCALAPPDATA ||
    (process.env.USERPROFILE
      ? path.join(process.env.USERPROFILE, "AppData", "Local")
      : "");
  const cacheRoots = [
    process.env.ELECTRON_CACHE,
    localAppData ? path.join(localAppData, "electron", "Cache") : null,
  ].filter(Boolean);

  let zipPath = null;
  for (const root of cacheRoots) {
    zipPath = findCachedZip(root, targetNames);
    if (zipPath) break;
  }

  if (!zipPath) {
    console.error(
      `[setup-electron] Could not find ${targetNames.join(" or ")} in:\n  ${cacheRoots.join("\n  ")}`
    );
    process.exit(1);
  }

  console.log(`[setup-electron] Extracting ${zipPath} -> ${distDir}`);
  extractZip(zipPath, distDir);
  ensurePathTxt();

  if (!fs.existsSync(electronExe)) {
    console.error(
      `[setup-electron] Extraction completed but ${electronExe} is still missing.`
    );
    process.exit(1);
  }

  console.log(`[setup-electron] Electron binary ready: ${electronExe}`);
}

main();
