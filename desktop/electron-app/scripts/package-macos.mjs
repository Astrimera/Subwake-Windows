import { execFileSync } from "node:child_process";
import {
  closeSync, cpSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync,
  readFileSync, readSync, realpathSync, renameSync, symlinkSync, unlinkSync, writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const { isRepository, MAC_INSTALLERS, parseVersion } = require("../electron/updateReleases.cjs");
const { releasePublicKey } = require("../electron/updateSignature.cjs");
const appSource = fileURLToPath(new URL("..", import.meta.url));
const repo = resolve(appSource, "../..");
const assets = join(repo, "desktop", "assets");
const id = "com.astrimera.subwake";
const fsOutput = join(repo, "dist-macos");

function run(command, args, options = {}) {
  return execFileSync(command, args, { cwd: repo, stdio: "inherit", ...options });
}

function plist(file, key, value) {
  try {
    run("/usr/bin/plutil", ["-replace", key, "-string", value, file], { stdio: "pipe" });
  } catch {
    run("/usr/bin/plutil", ["-insert", key, "-string", value, file]);
  }
}

function bundleInfo(bundle, name, bundleId, executable) {
  const file = join(bundle, "Contents", "Info.plist");
  plist(file, "CFBundleDisplayName", name);
  plist(file, "CFBundleName", name);
  plist(file, "CFBundleIdentifier", bundleId);
  if (executable) plist(file, "CFBundleExecutable", executable);
  return file;
}

function makeIcon(output, stagingDir) {
  const iconset = join(stagingDir, "Subwake.iconset");
  mkdirSync(iconset);
  for (const size of [16, 32, 128, 256, 512]) {
    for (const scale of [1, 2]) {
      const side = String(size * scale);
      const filename = "icon_" + size + "x" + size + (scale === 2 ? "@2x" : "") + ".png";
      run("/usr/bin/sips", [
        "-z", side, side, join(assets, "subwake.png"), "--out", join(iconset, filename),
      ], { stdio: "ignore" });
    }
  }
  run("/usr/bin/iconutil", ["-c", "icns", iconset, "-o", output]);
}

function isMachO(file) {
  const fd = openSync(file, "r");
  const header = Buffer.alloc(4);
  try {
    return readSync(fd, header, 0, 4, 0) === 4 && new Set([
      0xfeedface, 0xfeedfacf, 0xcefaedfe, 0xcffaedfe,
      0xcafebabe, 0xcafebabf, 0xbebafeca, 0xbfbafeca,
    ]).has(header.readUInt32BE());
  } finally {
    closeSync(fd);
  }
}

function signApp(app, identity, entitlements) {
  const options = identity === "-" ? ["--timestamp=none"] : ["--timestamp", "--options", "runtime"];
  const sign = (file, isApplication = false, identifier) => run("/usr/bin/codesign", [
    "--force", "--sign", identity, ...options,
    ...(identifier ? ["--identifier", identifier] : []),
    ...(isApplication ? ["--entitlements", entitlements] : []), file,
  ]);
  const signChildren = (dir, frameworkExecutable) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const file = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name.endsWith(".framework")) {
          // Signing the main binary directly can seal the framework before its helpers.
          const executable = entry.name.slice(0, -".framework".length);
          signChildren(file, realpathSync(join(file, executable)));
          sign(file);
        } else {
          signChildren(file, frameworkExecutable);
          if (entry.name.endsWith(".app")) sign(file, true);
        }
      } else if (entry.isFile() && file !== frameworkExecutable && isMachO(file)) {
        sign(file);
      }
    }
  };
  signChildren(realpathSync(join(app, "Contents", "Frameworks")));
  sign(join(app, "Contents", "MacOS", "subwake-backend"), false, id + ".backend");
  sign(app, true);
  run("/usr/bin/codesign", ["--verify", "--deep", "--strict", "--verbose=2", app]);
}

function updateConfig(version, arch) {
  const repository = process.env.SUBWAKE_UPDATE_REPOSITORY;
  const keyFile = process.env.SUBWAKE_UPDATE_PUBLIC_KEY_FILE;
  if (!repository && !keyFile) return null;
  if (!isRepository(repository) || !keyFile) {
    throw new Error("Mac update checks require a release repository and a publisher public key.");
  }
  const publicKey = readFileSync(resolve(keyFile), "utf8").trim();
  releasePublicKey(publicKey);
  return {
    app: "Subwake", platform: "darwin", arch, version,
    update_repository: repository,
    update_public_key: publicKey,
  };
}

function build() {
  if (process.platform !== "darwin" || !["arm64", "x64"].includes(process.arch)) {
    throw new Error("Run package:mac with native arm64 or x64 Node.js on macOS.");
  }
  const [requestedVersion, ...extra] = process.argv.slice(2);
  const cargoManifest = join(repo, "backend", "Cargo.toml");
  const backendVersion = readFileSync(cargoManifest, "utf8").match(/^version = "([^"]+)"/m)?.[1];
  const version = requestedVersion ?? backendVersion;
  if (extra.length || !parseVersion(version) || version.startsWith("v") || version.includes("+")) {
    throw new Error("Usage: npm run package:mac -- [version]");
  }
  const arch = process.arch;
  const machoArch = arch === "x64" ? "x86_64" : "arm64";
  const identity = process.env.SUBWAKE_MAC_SIGN_IDENTITY || "-";
  const notaryProfile = process.env.SUBWAKE_MAC_NOTARY_PROFILE;
  if (notaryProfile && identity === "-") throw new Error("Notarization requires a Developer ID identity.");
  const installConfig = updateConfig(version, arch);
  const electron = join(appSource, "node_modules", "electron", "dist", "Electron.app");
  const electronExecutable = join(electron, "Contents", "MacOS", "Electron");
  if (!existsSync(electronExecutable)) {
    const electronInstaller = join(appSource, "node_modules", "electron", "install.js");
    if (!existsSync(electronInstaller)) throw new Error("Run npm ci in desktop/electron-app first.");
    run(process.execPath, [electronInstaller], { cwd: appSource });
  }
  run("/usr/bin/lipo", [electronExecutable, "-verify_arch", machoArch]);

  run("npm", ["run", "build"], { cwd: appSource });
  const rustTargetDir = join(repo, "backend", "target");
  run("cargo", ["build", "--locked", "--release", "--manifest-path", cargoManifest, "--target-dir", rustTargetDir]);
  const backend = join(rustTargetDir, "release", "subwake-backend");
  run("/usr/bin/lipo", [backend, "-verify_arch", machoArch]);

  mkdirSync(fsOutput, { recursive: true });
  const outputDir = mkdtempSync(join(fsOutput, version + "-" + arch + "-"));
  const stagingDir = mkdirSync(join(outputDir, "dmg-content"), { recursive: true });
  const app = join(stagingDir, "Subwake.app");
  run("/usr/bin/ditto", [electron, app]);
  const info = bundleInfo(app, "Subwake", id, "Subwake");
  plist(info, "CFBundleShortVersionString", version.split("-")[0]);
  plist(info, "CFBundleVersion", version.split("-")[0]);
  plist(info, "CFBundleIconFile", "Subwake.icns");
  const contents = join(app, "Contents");
  const mainExecutable = join(contents, "MacOS", "Subwake");
  renameSync(join(contents, "MacOS", "Electron"), mainExecutable);
  cpSync(backend, join(contents, "MacOS", "subwake-backend"));

  const frameworks = join(contents, "Frameworks");
  for (const entry of readdirSync(frameworks, { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^Electron Helper(?: \([A-Za-z ]+\))?\.app$/.test(entry.name)) continue;
    const oldName = entry.name.slice(0, -4);
    const name = oldName.replace(/^Electron/, "Subwake");
    const suffix = oldName.match(/\(([^)]+)\)$/)?.[1].toLowerCase();
    const helperId = id + ".helper" + (suffix ? "." + suffix.replaceAll(" ", "-") : "");
    const helper = join(frameworks, name + ".app");
    renameSync(join(frameworks, entry.name), helper);
    renameSync(join(helper, "Contents", "MacOS", oldName), join(helper, "Contents", "MacOS", name));
    bundleInfo(helper, name, helperId, name);
  }

  const resources = join(contents, "Resources");
  unlinkSync(join(resources, "default_app.asar"));
  makeIcon(join(resources, "Subwake.icns"), outputDir);
  const desktopApp = join(resources, "app");
  mkdirSync(desktopApp);
  for (const dir of ["dist", "electron"]) {
    cpSync(join(appSource, dir), join(desktopApp, dir), { recursive: true });
  }
  cpSync(assets, join(desktopApp, "assets"), { recursive: true });
  writeFileSync(join(desktopApp, "package.json"), JSON.stringify({
    name: "subwake", productName: "Subwake", version, main: "electron/main.cjs",
  }, null, 2) + "\n");
  if (installConfig) {
    writeFileSync(join(resources, "subwake-macos-release.json"), JSON.stringify(installConfig, null, 2) + "\n");
  }
  signApp(app, identity, fileURLToPath(new URL("macos-entitlements.plist", import.meta.url)));

  symlinkSync("/Applications", join(stagingDir, "Applications"));
  const dmg = join(outputDir, MAC_INSTALLERS[arch]);
  run("/usr/bin/hdiutil", ["create", "-volname", "Subwake", "-srcfolder", stagingDir, "-format", "UDZO", dmg]);
  if (identity !== "-") run("/usr/bin/codesign", ["--sign", identity, "--timestamp", dmg]);
  if (notaryProfile) {
    run("/usr/bin/xcrun", ["notarytool", "submit", dmg, "--keychain-profile", notaryProfile, "--wait"]);
    run("/usr/bin/xcrun", ["stapler", "staple", dmg]);
    run("/usr/bin/xcrun", ["stapler", "validate", dmg]);
  }
  console.log("App: " + app + "\nDisk image: " + dmg);
}

try {
  build();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
