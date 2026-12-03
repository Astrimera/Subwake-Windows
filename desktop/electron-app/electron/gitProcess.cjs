"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

let installedGit;

function regularFile(file) {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

function windowsSystemDirectory() {
  const root = process.env.SystemRoot;
  return path.join(root && path.isAbsolute(root) ? root : "C:\\Windows", "System32");
}

function* windowsCandidates() {
  for (const dir of [process.env.ProgramFiles, process.env["ProgramFiles(x86)"]]) {
    if (dir && path.isAbsolute(dir)) yield path.join(dir, "Git", "cmd", "git.exe");
  }
  if (process.env.LOCALAPPDATA && path.isAbsolute(process.env.LOCALAPPDATA)) {
    yield path.join(process.env.LOCALAPPDATA, "Programs", "Git", "cmd", "git.exe");
  }
  const systemDir = windowsSystemDirectory();
  for (const hive of ["HKLM", "HKCU"]) {
    try {
      const output = execFileSync(path.join(systemDir, "reg.exe"), [
        "query", hive + "\\SOFTWARE\\GitForWindows", "/v", "InstallPath",
      ], {
        cwd: systemDir, encoding: "utf8", windowsHide: true, timeout: 1500,
        env: { SystemRoot: path.dirname(systemDir), PATH: systemDir },
        stdio: ["ignore", "pipe", "ignore"],
      });
      const value = /^\s*InstallPath\s+REG_SZ\s+(.+?)\s*$/mi.exec(output)?.[1];
      if (value && path.isAbsolute(value)) yield path.join(value, "cmd", "git.exe");
    } catch {
      // Nonstandard installations are optional, and either hive may be absent.
    }
  }
}

function gitExecutable() {
  if (installedGit) return installedGit;
  const candidates = process.platform === "win32"
    ? windowsCandidates()
    : ["/usr/bin/git", "/opt/homebrew/bin/git", "/usr/local/bin/git", "/bin/git"];
  for (const candidate of candidates) {
    if (regularFile(candidate)) {
      installedGit = fs.realpathSync(candidate);
      return installedGit;
    }
  }
  // execFile reports ENOENT for a missing installation. Never fall back to PATH.
  installedGit = process.platform === "win32" ? "C:\\Program Files\\Git\\cmd\\git.exe" : "/usr/bin/git";
  return installedGit;
}

function gitEnvironment(executable) {
  const env = {};
  for (const name of ["HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "SystemRoot",
    "WINDIR", "TEMP", "TMP", "TMPDIR", "XDG_CONFIG_HOME", "USER", "USERNAME"]) {
    if (process.env[name]) env[name] = process.env[name];
  }
  env.PATH = [...new Set([path.dirname(executable), ...(process.platform === "win32"
    ? [windowsSystemDirectory(), path.dirname(windowsSystemDirectory())]
    : ["/usr/bin", "/bin"])])].join(path.delimiter);
  env.NoDefaultCurrentDirectoryInExePath = "1";
  env.GIT_TERMINAL_PROMPT = "0";
  env.GIT_LITERAL_PATHSPECS = "1";
  env.LC_ALL = "C";
  return env;
}

module.exports = { gitExecutable, gitEnvironment };
