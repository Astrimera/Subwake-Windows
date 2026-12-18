"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { execFile } = require("node:child_process");
const { gitExecutable, gitEnvironment } = require("./gitProcess.cjs");

const GIT_TIMEOUT_MS = 8000;
const GIT_MAX_BUFFER_BYTES = 4 * 1024 * 1024;
const MAX_DIFF_BYTES = 256 * 1024;
const MAX_UNTRACKED_BYTES = 128 * 1024;
const MAX_COMMIT_MESSAGE_BYTES = 1024 * 1024;
const MAX_BRANCH_NAME_LEN = 255;

function normalizeFsPath(p) {
  const resolved = path.resolve(p);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function isPathInsideDir(targetPath, parentDir) {
  const normTarget = normalizeFsPath(targetPath);
  const normParent = normalizeFsPath(parentDir);
  const rel = path.relative(normParent, normTarget);
  return Boolean(rel) && rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel);
}

/**
 * Unquote a git C-style quoted path (including UTF-8 octal byte escapes like \344\270\255).
 *
 * @param {string} raw
 * @returns {string}
 */
function unquoteGitPath(raw) {
  if (typeof raw !== "string") return "";
  if (raw.length < 2 || raw[0] !== '"' || raw[raw.length - 1] !== '"') {
    return raw;
  }

  const inner = raw.slice(1, -1);
  /** @type {number[]} */
  const bytes = [];

  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i];
    if (ch !== "\\" || i + 1 >= inner.length) {
      const character = String.fromCodePoint(inner.codePointAt(i));
      i += character.length - 1;
      const encoded = Buffer.from(character, "utf8");
      for (const b of encoded) bytes.push(b);
      continue;
    }

    const next = inner[i + 1];
    // Octal escape sequence \NNN (3 octal digits)
    if (
      i + 3 < inner.length &&
      /^[0-7]{3}$/.test(inner.slice(i + 1, i + 4))
    ) {
      bytes.push(parseInt(inner.slice(i + 1, i + 4), 8) & 0xff);
      i += 3;
      continue;
    }

    i += 1;
    switch (next) {
      case "\\":
        bytes.push(0x5c);
        break;
      case '"':
        bytes.push(0x22);
        break;
      case "n":
        bytes.push(0x0a);
        break;
      case "r":
        bytes.push(0x0d);
        break;
      case "t":
        bytes.push(0x09);
        break;
      case "a":
        bytes.push(0x07);
        break;
      case "b":
        bytes.push(0x08);
        break;
      case "f":
        bytes.push(0x0c);
        break;
      case "v":
        bytes.push(0x0b);
        break;
      default: {
        const encoded = Buffer.from(next, "utf8");
        for (const b of encoded) bytes.push(b);
        break;
      }
    }
  }

  return Buffer.from(bytes).toString("utf8");
}

/**
 * Split a git porcelain rename/copy field (`old -> new`) supporting quoted paths.
 *
 * @param {string} rawField
 * @returns {{ path: string; originalPath: string | null }}
 */
function splitGitRenamePaths(rawField) {
  if (rawField.startsWith('"')) {
    let i = 1;
    while (i < rawField.length) {
      if (rawField[i] === "\\") {
        i += 2;
        continue;
      }
      if (rawField[i] === '"') {
        i += 1;
        break;
      }
      i += 1;
    }
    if (rawField.slice(i, i + 4) === " -> ") {
      const oldRaw = rawField.slice(0, i);
      const newRaw = rawField.slice(i + 4);
      return {
        path: unquoteGitPath(newRaw),
        originalPath: unquoteGitPath(oldRaw),
      };
    }
  }

  const arrowIdx = rawField.indexOf(" -> ");
  if (arrowIdx !== -1) {
    const oldRaw = rawField.slice(0, arrowIdx);
    const newRaw = rawField.slice(arrowIdx + 4);
    return {
      path: unquoteGitPath(newRaw),
      originalPath: unquoteGitPath(oldRaw),
    };
  }

  return {
    path: unquoteGitPath(rawField),
    originalPath: null,
  };
}

/**
 * Parse the `## ...` header line from `git status --porcelain=v1 -b`.
 *
 * @param {string} headerText
 */
function parseBranchHeader(headerText) {
  let branch = null;
  let upstream = null;
  let ahead = 0;
  let behind = 0;

  let rest = headerText.trim();
  if (!rest) {
    return { branch, upstream, ahead, behind };
  }

  if (/^HEAD\s*\(no branch\)$/i.test(rest)) {
    return { branch: "HEAD", upstream: null, ahead: 0, behind: 0 };
  }

  const noCommitsMatch = /^(?:No commits yet on|Initial commit on)\s+(.+)$/i.exec(rest);
  if (noCommitsMatch) {
    rest = noCommitsMatch[1].trim();
  }

  const bracketMatch = /\s+\[([^\]]+)\]$/.exec(rest);
  if (bracketMatch) {
    const meta = bracketMatch[1];
    const aheadMatch = /\bahead\s+(\d+)\b/i.exec(meta);
    const behindMatch = /\bbehind\s+(\d+)\b/i.exec(meta);
    if (aheadMatch) ahead = Number.parseInt(aheadMatch[1], 10) || 0;
    if (behindMatch) behind = Number.parseInt(behindMatch[1], 10) || 0;
    rest = rest.slice(0, bracketMatch.index).trim();
  }

  const dotsIdx = rest.indexOf("...");
  if (dotsIdx !== -1) {
    branch = rest.slice(0, dotsIdx).trim() || null;
    upstream = rest.slice(dotsIdx + 3).trim() || null;
  } else {
    branch = rest || null;
  }

  return { branch, upstream, ahead, behind };
}

/**
 * Pure parser for `git status --porcelain=v1 -b -uall` output.
 *
 * @param {string} stdout
 */
function parseGitStatusPorcelain(stdout) {
  const input = typeof stdout === "string" ? stdout : "";
  const lines = input.split(/\r?\n/);

  let branch = null;
  let upstream = null;
  let ahead = 0;
  let behind = 0;
  /** @type {Array<{ path: string; originalPath: string | null; status: string; staged: boolean; unstaged: boolean; untracked: boolean }>} */
  const staged = [];
  /** @type {Array<{ path: string; originalPath: string | null; status: string; staged: boolean; unstaged: boolean; untracked: boolean }>} */
  const unstaged = [];
  /** @type {Array<{ path: string; originalPath: string | null; status: string; staged: boolean; unstaged: boolean; untracked: boolean }>} */
  const untracked = [];
  const uniquePaths = new Set();

  for (const line of lines) {
    if (!line) continue;

    if (line.startsWith("## ")) {
      const parsedHeader = parseBranchHeader(line.slice(3));
      branch = parsedHeader.branch;
      upstream = parsedHeader.upstream;
      ahead = parsedHeader.ahead;
      behind = parsedHeader.behind;
      continue;
    }

    if (line.length < 4 || line[2] !== " ") {
      continue;
    }

    const x = line[0];
    const y = line[1];
    const rawPathField = line.slice(3);

    // Skip ignored entries (`!!`)
    if (x === "!" && y === "!") {
      continue;
    }

    if (x === "?" && y === "?") {
      const filePath = unquoteGitPath(rawPathField);
      if (!filePath) continue;
      untracked.push({
        path: filePath,
        originalPath: null,
        status: "??",
        staged: false,
        unstaged: false,
        untracked: true,
      });
      uniquePaths.add(filePath);
      continue;
    }

    const isRenameOrCopy = x === "R" || x === "C" || y === "R" || y === "C";
    const { path: filePath, originalPath } = isRenameOrCopy
      ? splitGitRenamePaths(rawPathField)
      : { path: unquoteGitPath(rawPathField), originalPath: null };

    if (!filePath) continue;

    const isConflict =
      x === "U" ||
      y === "U" ||
      (x === "A" && y === "A") ||
      (x === "D" && y === "D");

    if (isConflict) {
      unstaged.push({
        path: filePath,
        originalPath,
        status: "U",
        staged: false,
        unstaged: true,
        untracked: false,
      });
      uniquePaths.add(filePath);
      continue;
    }

    const isStaged = x !== " " && x !== "?";
    const isUnstaged = y !== " " && y !== "?";

    if (isStaged) {
      staged.push({
        path: filePath,
        originalPath: x === "R" || x === "C" ? originalPath : null,
        status: x,
        staged: true,
        unstaged: isUnstaged,
        untracked: false,
      });
    }

    if (isUnstaged) {
      unstaged.push({
        path: filePath,
        originalPath: y === "R" || y === "C" ? originalPath : null,
        status: y,
        staged: isStaged,
        unstaged: true,
        untracked: false,
      });
    }

    if (isStaged || isUnstaged) {
      uniquePaths.add(filePath);
    }
  }

  return {
    branch,
    upstream,
    ahead,
    behind,
    staged,
    unstaged,
    untracked,
    totalCount: uniquePaths.size,
  };
}

/**
 * Validate a relative git file path against option injection, NUL bytes, and traversal.
 *
 * @param {string} filePath
 * @param {string} baseDir
 * @returns {string}
 */
function validateGitRelativePath(filePath, baseDir) {
  if (typeof filePath !== "string" || filePath.length === 0) {
    throw new Error("Invalid git file path");
  }
  if (filePath.includes("\0")) {
    throw new Error("Git file path cannot contain NUL bytes");
  }
  if (filePath.startsWith("-")) {
    throw new Error("Git file path cannot start with '-'");
  }
  if (
    path.isAbsolute(filePath) ||
    /^[A-Za-z]:/.test(filePath) ||
    /^[\\/]{2}/.test(filePath)
  ) {
    throw new Error("Git file path must be relative to workspace");
  }

  const segments = filePath.split(/[\\/]+/);
  for (const seg of segments) {
    if (seg === "..") {
      throw new Error("Git file path cannot escape workspace directory");
    }
  }

  const resolved = path.resolve(baseDir, filePath);
  if (!isPathInsideDir(resolved, baseDir)) {
    throw new Error("Git file path escapes workspace directory");
  }

  return filePath;
}

/**
 * Validate and resolve an existing local directory.
 *
 * @param {string} cwd
 * @param {(p: string) => string} [validatePathFn]
 * @returns {Promise<string>}
 */
async function resolveValidDirectory(cwd, validatePathFn) {
  let safeInput;
  if (typeof validatePathFn === "function") {
    safeInput = validatePathFn(cwd);
  } else {
    if (typeof cwd !== "string" || cwd.trim().length === 0 || cwd.includes("\0")) {
      throw new Error("Invalid workspace directory");
    }
    safeInput = cwd.trim();
    if (!path.isAbsolute(safeInput)) {
      throw new Error("Workspace directory must be absolute");
    }
  }

  const resolved = path.resolve(safeInput);
  let realDir;
  try {
    realDir = await fs.promises.realpath(resolved);
  } catch {
    throw new Error("Workspace directory does not exist");
  }

  if (typeof validatePathFn === "function") {
    validatePathFn(realDir);
  }

  const stat = await fs.promises.stat(realDir);
  if (!stat.isDirectory()) {
    throw new Error("Workspace path must be a directory");
  }

  return realDir;
}

/**
 * Run git via execFile without shell interpolation.
 *
 * @param {string[]} args
 * @param {string} cwd
 * @param {typeof execFile} [execFileFn]
 * @param {string} [stdinText]
 * @returns {Promise<{ stdout: string; stderr: string }>}
 */
function runGit(args, cwd, execFileFn = execFile, stdinText = undefined, indexFile = undefined) {
  return new Promise((resolve, reject) => {
    const executable = gitExecutable();
    const pathspecStart = args.indexOf("--");
    if (stdinText === undefined && ["add", "restore", "reset", "rm"].includes(args[0]) &&
        pathspecStart !== -1 && args.reduce((sum, arg) => sum + arg.length + 3, 0) > 16000) {
      // Group operations can exceed the Windows command-line length limit.
      stdinText = args.slice(pathspecStart + 1).join("\0") + "\0";
      args = [...args.slice(0, pathspecStart), "--pathspec-from-file=-", "--pathspec-file-nul"];
    }
    const child = execFileFn(
      executable,
      args,
      {
        cwd,
        timeout: GIT_TIMEOUT_MS,
        maxBuffer: GIT_MAX_BUFFER_BYTES,
        windowsHide: true,
        encoding: "utf8",
        env: indexFile ? { ...gitEnvironment(executable), GIT_INDEX_FILE: indexFile } : gitEnvironment(executable),
      },
      (error, stdout, stderr) => {
        if (error) {
          error.stdout = typeof stdout === "string" ? stdout : "";
          error.stderr = typeof stderr === "string" ? stderr : "";
          reject(error);
          return;
        }
        resolve({
          stdout: typeof stdout === "string" ? stdout : String(stdout || ""),
          stderr: typeof stderr === "string" ? stderr : String(stderr || ""),
        });
      }
    );

    if (stdinText !== undefined && child && child.stdin) {
      child.stdin.on("error", () => {
        // Error surfaced through execFile callback
      });
      child.stdin.end(stdinText, "utf8");
    }
  });
}

function formatGitError(error) {
  if (error && typeof error.stderr === "string" && error.stderr.trim().length > 0) {
    return error.stderr.trim();
  }
  if (error && typeof error.stdout === "string" && error.stdout.trim().length > 0) {
    return error.stdout.trim();
  }
  return error instanceof Error ? error.message : String(error);
}

function isUnbornHeadError(error) {
  const combined = `${error?.stderr || ""}\n${error?.message || ""}`.toLowerCase();
  return (
    combined.includes("could not resolve head") ||
    combined.includes("not a valid object name") ||
    combined.includes("ambiguous argument 'head'") ||
    combined.includes("unborn")
  );
}

function isUnknownRestoreCommandError(error) {
  const combined = `${error?.stderr || ""}\n${error?.message || ""}`.toLowerCase();
  return (
    combined.includes("'restore' is not a git command") ||
    combined.includes("unknown option")
  );
}

function isNotGitRepoOrMissingGit(error) {
  if (!error) return false;
  if (error.code === "ENOENT") return true;
  const combined = `${error.stderr || ""}\n${error.message || ""}`.toLowerCase();
  return (
    combined.includes("not a git repository") ||
    combined.includes("git: not found") ||
    combined.includes("enoent")
  );
}

/**
 * Safely truncate UTF-8 diff text to MAX_DIFF_BYTES.
 *
 * @param {string} text
 * @param {number} maxBytes
 * @returns {{ text: string; truncated: boolean }}
 */
function truncateUtf8Diff(text, maxBytes = MAX_DIFF_BYTES) {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) {
    return { text, truncated: false };
  }
  const buf = Buffer.from(text, "utf8");
  let end = maxBytes;
  // Back up past incomplete multi-byte UTF-8 continuation bytes (10xxxxxx)
  while (end > 0 && (buf[end] & 0xc0) === 0x80) {
    end -= 1;
  }
  let sliced = buf.subarray(0, end).toString("utf8");
  const lastNewline = sliced.lastIndexOf("\n");
  if (lastNewline > sliced.length * 0.75) {
    sliced = sliced.slice(0, lastNewline + 1);
  }
  return { text: sliced, truncated: true };
}

/**
 * Read up to MAX_UNTRACKED_BYTES from a file inside realDir and format as a synthetic unified diff.
 *
 * @param {string} realDir
 * @param {string} filePath
 * @returns {Promise<{ diff: string; truncated: boolean; isUntracked: true } | null>}
 */
async function readUntrackedFileSyntheticDiff(realDir, filePath) {
  const candidate = path.resolve(realDir, filePath);
  if (!isPathInsideDir(candidate, realDir)) {
    return null;
  }

  let realFile;
  try {
    realFile = await fs.promises.realpath(candidate);
  } catch {
    return null;
  }
  if (!isPathInsideDir(realFile, realDir)) {
    return null;
  }

  let stat;
  try {
    stat = await fs.promises.stat(realFile);
  } catch {
    return null;
  }
  if (!stat.isFile()) {
    return null;
  }

  const readLen = Math.min(stat.size, MAX_UNTRACKED_BYTES + 1);
  const buffer = Buffer.alloc(readLen);
  let bytesRead = 0;

  if (readLen > 0) {
    const handle = await fs.promises.open(realFile, "r");
    try {
      const res = await handle.read(buffer, 0, readLen, 0);
      bytesRead = res.bytesRead;
    } finally {
      await handle.close();
    }
  }

  const truncated = bytesRead > MAX_UNTRACKED_BYTES || stat.size > MAX_UNTRACKED_BYTES;
  let sliceEnd = Math.min(bytesRead, MAX_UNTRACKED_BYTES);
  const contentBuf = buffer.subarray(0, sliceEnd);

  const displayPath = filePath.replace(/\\/g, "/");

  // Skip binary files containing NUL bytes
  if (contentBuf.includes(0)) {
    return {
      diff: `--- /dev/null\n+++ b/${displayPath}\nBinary file (${stat.size} bytes) not shown\n`,
      truncated: false,
      isUntracked: true,
    };
  }

  // Avoid splitting a multi-byte UTF-8 sequence at truncation boundary
  if (truncated && sliceEnd > 0) {
    while (sliceEnd > 0 && (buffer[sliceEnd] & 0xc0) === 0x80) {
      sliceEnd -= 1;
    }
  }

  const text = buffer.subarray(0, sliceEnd).toString("utf8");
  if (text.length === 0) {
    return {
      diff: `--- /dev/null\n+++ b/${displayPath}\n`,
      truncated: false,
      isUntracked: true,
    };
  }

  const normalized = text.replace(/\r\n/g, "\n");
  const lines = normalized.endsWith("\n")
    ? normalized.slice(0, -1).split("\n")
    : normalized.split("\n");

  const header = `--- /dev/null\n+++ b/${displayPath}\n@@ -0,0 +1,${lines.length} @@\n`;
  const body = lines.map((line) => `+${line}`).join("\n") + "\n";

  return {
    diff: header + body,
    truncated,
    isUntracked: true,
  };
}

/**
 * Inspect git status in `cwd`.
 *
 * @param {string} cwd
 * @param {(p: string) => string} [validatePathFn]
 * @param {{ execFileFn?: typeof execFile }} [options]
 */
async function getGitStatus(cwd, validatePathFn, options = {}) {
  const execFileFn = options.execFileFn || execFile;
  const realDir = await resolveValidDirectory(cwd, validatePathFn);

  try {
    const { stdout } = await runGit(
      ["-c", "core.quotepath=false", "-c", "status.relativePaths=true", "-c", "color.ui=false",
        "-c", "color.status=false", "-c", "core.fsmonitor=false",
        "status", "--short", "--no-column", "-b", "-uall", "--", "."],
      realDir,
      execFileFn
    );
    const parsed = parseGitStatusPorcelain(stdout);
    return {
      isRepo: true,
      cwd: realDir,
      branch: parsed.branch,
      upstream: parsed.upstream,
      ahead: parsed.ahead,
      behind: parsed.behind,
      staged: parsed.staged,
      unstaged: parsed.unstaged,
      untracked: parsed.untracked,
      totalCount: parsed.totalCount,
    };
  } catch (err) {
    if (isNotGitRepoOrMissingGit(err)) {
      return {
        isRepo: false,
        cwd: realDir,
        branch: null,
        upstream: null,
        ahead: 0,
        behind: 0,
        staged: [],
        unstaged: [],
        untracked: [],
        totalCount: 0,
      };
    }
    const message =
      (err && typeof err.stderr === "string" && err.stderr.trim()) ||
      (err instanceof Error ? err.message : String(err));
    return {
      isRepo: false,
      cwd: realDir,
      branch: null,
      upstream: null,
      ahead: 0,
      behind: 0,
      staged: [],
      unstaged: [],
      untracked: [],
      totalCount: 0,
      error: message,
    };
  }
}

/**
 * Inspect git diff for a workspace or specific relative file path.
 *
 * @param {string} cwd
 * @param {string | null | undefined} filePath
 * @param {boolean} [staged]
 * @param {(p: string) => string} [validatePathFn]
 * @param {{ execFileFn?: typeof execFile }} [options]
 */
async function getGitDiff(cwd, filePath, staged = false, validatePathFn, options = {}) {
  const execFileFn = options.execFileFn || execFile;
  const realDir = await resolveValidDirectory(cwd, validatePathFn);

  const hasFile = typeof filePath === "string" && filePath.length > 0;
  let safeFilePath = null;
  if (hasFile) {
    safeFilePath = validateGitRelativePath(filePath, realDir);
  }

  const baseArgs = ["-c", "core.quotepath=false", "diff", "--no-ext-diff", "--no-textconv"];
  if (staged) {
    baseArgs.push("--cached");
  }
  baseArgs.push("--", safeFilePath || ".");

  let diffStdout = "";
  try {
    const res = await runGit(baseArgs, realDir, execFileFn);
    diffStdout = res.stdout;
  } catch (err) {
    if (isNotGitRepoOrMissingGit(err)) {
      return { diff: "", truncated: false };
    }
    throw err;
  }

  if (diffStdout.length > 0) {
    const { text, truncated } = truncateUtf8Diff(diffStdout, MAX_DIFF_BYTES);
    return { diff: text, truncated };
  }

  // Handle untracked file synthetic unified diff when not viewing staged diff
  if (safeFilePath && !staged) {
    let isTracked = false;
    try {
      const lsRes = await runGit(
        ["ls-files", "--", safeFilePath],
        realDir,
        execFileFn
      );
      isTracked = lsRes.stdout.trim().length > 0;
    } catch {
      isTracked = false;
    }

    if (!isTracked) {
      const synthetic = await readUntrackedFileSyntheticDiff(realDir, safeFilePath);
      if (synthetic) {
        return synthetic;
      }
    }
  }

  return { diff: "", truncated: false };
}

/**
 * Pure validator for Git branch names (blocks empty, whitespace, NUL, leading '-', and invalid ref tokens).
 *
 * @param {string} branch
 * @returns {string}
 */
function validateBranchName(branch) {
  if (typeof branch !== "string" || branch.length === 0) {
    throw new Error("Git branch name cannot be empty");
  }
  if (branch.includes("\0")) {
    throw new Error("Git branch name cannot contain NUL bytes");
  }
  if (branch.length > MAX_BRANCH_NAME_LEN) {
    throw new Error("Git branch name is too long");
  }
  if (branch !== branch.trim() || /[\s\x00-\x1f\x7f]/.test(branch)) {
    throw new Error("Git branch name cannot contain whitespace or control characters");
  }
  if (branch.startsWith("-")) {
    throw new Error("Git branch name cannot start with '-'");
  }
  if (
    branch === "@" ||
    branch.startsWith("/") ||
    branch.endsWith("/") ||
    branch.endsWith(".") ||
    branch.includes("//") ||
    branch.includes("\\") ||
    branch.includes("..") ||
    branch.includes("@{") ||
    /[~^:?*\[]/.test(branch)
  ) {
    throw new Error("Invalid Git branch name");
  }

  const segments = branch.split("/");
  for (const seg of segments) {
    if (!seg || seg.startsWith(".") || seg.endsWith(".lock")) {
      throw new Error("Invalid Git branch name");
    }
  }

  return branch;
}

/**
 * Pure parser for `git branch --sort=-committerdate --format=%(HEAD)%09%(refname:short)%09%(upstream:short)`.
 *
 * @param {string} stdout
 * @returns {Array<{ name: string; current: boolean; upstream: string | null }>}
 */
function parseGitBranchesOutput(stdout) {
  const input = typeof stdout === "string" ? stdout : "";
  const lines = input.split(/\r?\n/);
  /** @type {Array<{ name: string; current: boolean; upstream: string | null }>} */
  const branches = [];

  for (const line of lines) {
    if (!line || !line.trim()) continue;
    const parts = line.split("\t");
    if (parts.length < 2) continue;

    const headMarker = parts[0].trim();
    const name = parts[1].trim();
    const rawUpstream = parts.length >= 3 ? parts[2].trim() : "";

    if (!name) continue;
    if (/^\((?:HEAD detached|no branch)/i.test(name)) {
      continue;
    }

    branches.push({
      name,
      current: headMarker === "*",
      upstream: rawUpstream.length > 0 ? rawUpstream : null,
    });
  }

  return branches;
}

/**
 * Stage specific files or all changes in a Git repository.
 *
 * @param {string} cwd
 * @param {string[]} [paths]
 * @param {boolean} [all]
 * @param {(p: string) => string} [validatePathFn]
 * @param {{ execFileFn?: typeof execFile }} [options]
 * @returns {Promise<{ ok: boolean; output?: string; error?: string }>}
 */
async function gitStage(cwd, paths = [], all = false, validatePathFn, options = {}) {
  const execFileFn = options.execFileFn || execFile;
  const realDir = await resolveValidDirectory(cwd, validatePathFn);

  /** @type {string[]} */
  let args;
  if (all) {
    args = ["add", "-A", "--", "."];
  } else {
    if (!Array.isArray(paths) || paths.length === 0) {
      throw new Error("At least one relative path is required to stage");
    }
    const validatedPaths = paths.map((p) => validateGitRelativePath(p, realDir));
    args = ["add", "--", ...validatedPaths];
  }

  try {
    const { stdout, stderr } = await runGit(args, realDir, execFileFn);
    const output = (stdout || stderr || "").trim();
    return output ? { ok: true, output } : { ok: true };
  } catch (err) {
    return { ok: false, error: formatGitError(err) };
  }
}

/**
 * Unstage specific files or all staged changes (including unborn HEAD fallback).
 *
 * @param {string} cwd
 * @param {string[]} [paths]
 * @param {boolean} [all]
 * @param {(p: string) => string} [validatePathFn]
 * @param {{ execFileFn?: typeof execFile }} [options]
 * @returns {Promise<{ ok: boolean; output?: string; error?: string }>}
 */
async function gitUnstage(cwd, paths = [], all = false, validatePathFn, options = {}) {
  const execFileFn = options.execFileFn || execFile;
  const realDir = await resolveValidDirectory(cwd, validatePathFn);

  /** @type {string[]} */
  let validatedPaths = [];
  if (!all) {
    if (!Array.isArray(paths) || paths.length === 0) {
      throw new Error("At least one relative path is required to unstage");
    }
    validatedPaths = paths.map((p) => validateGitRelativePath(p, realDir));
  }

  const primaryArgs = all
    ? ["restore", "--staged", "--", "."]
    : ["restore", "--staged", "--", ...validatedPaths];

  try {
    const { stdout, stderr } = await runGit(primaryArgs, realDir, execFileFn);
    const output = (stdout || stderr || "").trim();
    return output ? { ok: true, output } : { ok: true };
  } catch (err) {
    if (isUnbornHeadError(err)) {
      const unbornArgs = all
        ? ["rm", "--cached", "-r", "--ignore-unmatch", "--", "."]
        : ["rm", "--cached", "--", ...validatedPaths];
      try {
        const { stdout, stderr } = await runGit(unbornArgs, realDir, execFileFn);
        const output = (stdout || stderr || "").trim();
        return output ? { ok: true, output } : { ok: true };
      } catch (unbornErr) {
        return { ok: false, error: formatGitError(unbornErr) };
      }
    }

    if (isUnknownRestoreCommandError(err)) {
      const resetArgs = all
        ? ["reset", "HEAD", "--", "."]
        : ["reset", "HEAD", "--", ...validatedPaths];
      try {
        const { stdout, stderr } = await runGit(resetArgs, realDir, execFileFn);
        const output = (stdout || stderr || "").trim();
        return output ? { ok: true, output } : { ok: true };
      } catch (resetErr) {
        if (isUnbornHeadError(resetErr)) {
          const unbornArgs = all
            ? ["rm", "--cached", "-r", "--ignore-unmatch", "--", "."]
            : ["rm", "--cached", "--", ...validatedPaths];
          try {
            const { stdout, stderr } = await runGit(unbornArgs, realDir, execFileFn);
            const output = (stdout || stderr || "").trim();
            return output ? { ok: true, output } : { ok: true };
          } catch (unbornErr) {
            return { ok: false, error: formatGitError(unbornErr) };
          }
        }
        return { ok: false, error: formatGitError(resetErr) };
      }
    }

    return { ok: false, error: formatGitError(err) };
  }
}

/**
 * Discard working-tree modifications for a tracked file or safely remove an untracked regular file.
 *
 * @param {string} cwd
 * @param {string} filePath
 * @param {boolean} [untracked]
 * @param {(p: string) => string} [validatePathFn]
 * @param {{ execFileFn?: typeof execFile }} [options]
 * @returns {Promise<{ ok: boolean; output?: string; error?: string }>}
 */
async function gitDiscard(
  cwd,
  filePath,
  untracked = false,
  validatePathFn,
  options = {}
) {
  const execFileFn = options.execFileFn || execFile;
  const realDir = await resolveValidDirectory(cwd, validatePathFn);
  const safeFilePath = validateGitRelativePath(filePath, realDir);

  if (untracked) {
    const candidate = path.resolve(realDir, safeFilePath);
    if (!isPathInsideDir(candidate, realDir)) {
      throw new Error("Git file path escapes workspace directory");
    }

    let lstat;
    try {
      lstat = await fs.promises.lstat(candidate);
    } catch {
      return { ok: false, error: "Untracked file does not exist" };
    }
    if (lstat.isSymbolicLink() || !lstat.isFile()) {
      throw new Error("Refused to discard symlink or non-regular file");
    }

    const realFile = await fs.promises.realpath(candidate);
    if (!isPathInsideDir(realFile, realDir)) {
      throw new Error("Resolved file path escapes workspace directory");
    }

    const gitMetaDir = path.join(realDir, ".git");
    if (
      normalizeFsPath(realFile) === normalizeFsPath(gitMetaDir) ||
      isPathInsideDir(realFile, gitMetaDir)
    ) {
      throw new Error("Refused to remove files inside .git metadata directory");
    }

    const stat = await fs.promises.stat(realFile);
    if (!stat.isFile()) {
      throw new Error("Target path is not a regular file");
    }

    const listed = await runGit(
      ["ls-files", "-z", "--others", "--exclude-standard", "--", safeFilePath], realDir, execFileFn
    );
    const expectedPath = path.relative(realDir, candidate).split(path.sep).join("/");
    if (listed.stdout !== expectedPath + "\0") {
      return { ok: false, error: "File is no longer an untracked workspace file" };
    }
    await fs.promises.unlink(realFile);
    return { ok: true };
  }

  try {
    const { stdout, stderr } = await runGit(
      ["restore", "--worktree", "--", safeFilePath],
      realDir,
      execFileFn
    );
    const output = (stdout || stderr || "").trim();
    return output ? { ok: true, output } : { ok: true };
  } catch (err) {
    if (isUnknownRestoreCommandError(err)) {
      try {
        const { stdout, stderr } = await runGit(
          ["checkout", "--", safeFilePath],
          realDir,
          execFileFn
        );
        const output = (stdout || stderr || "").trim();
        return output ? { ok: true, output } : { ok: true };
      } catch (checkoutErr) {
        return { ok: false, error: formatGitError(checkoutErr) };
      }
    }
    return { ok: false, error: formatGitError(err) };
  }
}

/**
 * List local Git branches sorted by most recent committer date.
 *
 * @param {string} cwd
 * @param {(p: string) => string} [validatePathFn]
 * @param {{ execFileFn?: typeof execFile }} [options]
 * @returns {Promise<{ branches: Array<{ name: string; current: boolean; upstream: string | null }> }>}
 */
async function gitBranches(cwd, validatePathFn, options = {}) {
  const execFileFn = options.execFileFn || execFile;
  const realDir = await resolveValidDirectory(cwd, validatePathFn);

  try {
    const { stdout } = await runGit(
      [
        "branch",
        "--sort=-committerdate",
        "--format=%(HEAD)%09%(refname:short)%09%(upstream:short)",
      ],
      realDir,
      execFileFn
    );
    return { branches: parseGitBranchesOutput(stdout) };
  } catch (err) {
    if (isNotGitRepoOrMissingGit(err)) {
      return { branches: [] };
    }
    throw err;
  }
}

/**
 * Switch to an existing branch or create and switch to a new branch.
 *
 * @param {string} cwd
 * @param {string} branch
 * @param {boolean} [create]
 * @param {(p: string) => string} [validatePathFn]
 * @param {{ execFileFn?: typeof execFile }} [options]
 * @returns {Promise<{ ok: boolean; output?: string; error?: string }>}
 */
async function gitSwitchBranch(
  cwd,
  branch,
  create = false,
  validatePathFn,
  options = {}
) {
  const execFileFn = options.execFileFn || execFile;
  const safeBranch = validateBranchName(branch);
  const realDir = await resolveValidDirectory(cwd, validatePathFn);

  try {
    await runGit(
      ["check-ref-format", "--branch", safeBranch],
      realDir,
      execFileFn
    );
  } catch (err) {
    if (err && err.code === "ENOENT") {
      return { ok: false, error: formatGitError(err) };
    }
    throw new Error(`Invalid Git branch name: ${formatGitError(err)}`);
  }

  const switchArgs = create
    ? ["switch", "-c", safeBranch]
    : ["switch", "--", safeBranch];

  try {
    const { stdout, stderr } = await runGit(switchArgs, realDir, execFileFn);
    const output = (stdout || stderr || "").trim();
    return output ? { ok: true, output } : { ok: true };
  } catch (err) {
    return { ok: false, error: formatGitError(err) };
  }
}

// Build an index from HEAD and replace only this worktree subdirectory with
// its exact *staged* blobs. A path-limited commit directly against the working
// tree would include unstaged hunks. The real index remains untouched.
async function commitWorkspaceTree(realDir, execFileFn, message, tree, visible) {
  const git = (args) => runGit(args, realDir, execFileFn);
  for (const name of ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-merge", "rebase-apply"]) {
    const file = (await git(["rev-parse", "--git-path", name])).stdout.trim();
    if (fs.existsSync(path.resolve(realDir, file))) return { ok: false, error: "staged_outside_workspace" };
  }
  const temp = await fs.promises.mkdtemp(path.join(require("node:os").tmpdir(), "subwake-commit-"));
  const index = path.join(temp, "index");
  const stagedGit = (args, stdin) => runGit(args, realDir, execFileFn, stdin, index);
  const scope = ["diff", "--cached", "--no-renames", "--no-relative", "--raw", "--no-abbrev", "-z", "--"];
  try {
    let head;
    try {
      head = (await git(["rev-parse", "--quiet", "--verify", "HEAD"])).stdout.trim();
    } catch (error) {
      if (error.code !== 1) throw error;
      // A new repository can have staged files before the first commit.
      await git(["symbolic-ref", "HEAD"]);
    }
    await stagedGit(["read-tree", head || "--empty"]);
    await stagedGit(["restore", "--staged", "--source=" + tree, "--", "."]);
    const selected = (await stagedGit(scope)).stdout;
    const names = (await stagedGit(["diff", "--cached", "--no-renames", "--name-only", "--no-relative", "-z", "--"])).stdout;
    if (!selected || names !== visible || selected !== (await git([...scope, "."])).stdout ||
        (await git(["write-tree"])).stdout.trim() !== tree) {
      return { ok: false, error: "staged_list_changed" };
    }
    const { stdout, stderr } = await stagedGit(["commit", "-F", "-"], message + "\n");
    return { ok: true, output: (stdout || stderr || "").trim() };
  } finally {
    for (const file of [index, index + ".lock"]) await fs.promises.unlink(file).catch(() => {});
    await fs.promises.rmdir(temp).catch(() => {});
  }
}

/**
 * Commit staged changes passing the UTF-8 message over stdin (`git commit -F -`).
 *
 * @param {string} cwd
 * @param {string} message
 * @param {(p: string) => string} [validatePathFn]
 * @param {{ execFileFn?: typeof execFile }} [options]
 * @returns {Promise<{ ok: boolean; output?: string; error?: string }>}
 */
async function gitCommit(cwd, message, validatePathFn, options = {}) {
  const execFileFn = options.execFileFn || execFile;
  if (typeof message !== "string") {
    throw new Error("Commit message must be a string");
  }
  if (message.includes("\0")) {
    throw new Error("Commit message cannot contain NUL bytes");
  }
  const trimmed = message.trim();
  if (trimmed.length === 0) {
    throw new Error("Commit message cannot be empty");
  }
  if (Buffer.byteLength(trimmed, "utf8") > MAX_COMMIT_MESSAGE_BYTES) {
    throw new Error("Commit message exceeds maximum allowed size");
  }

  const realDir = await resolveValidDirectory(cwd, validatePathFn);

  try {
    // A bare commit consumes the whole index, including entries outside cwd.
    // Using "commit -- <paths>" instead would also stage unstaged edits.
    const diffArgs = ["diff", "--cached", "--no-renames", "--name-only", "--no-relative", "-z", "--"];
    const [all, visible] = await Promise.all([
      runGit(diffArgs, realDir, execFileFn),
      runGit([...diffArgs, "."], realDir, execFileFn),
    ]);
    if (Array.isArray(options.expectedStaged)) {
      const current = await getGitStatus(realDir, undefined, { execFileFn });
      const entries = (files) => files.map((item) => [item.path, item.originalPath || "", item.status]);
      if (!current.isRepo || !current.staged.length ||
          JSON.stringify(entries(current.staged)) !== JSON.stringify(entries(options.expectedStaged))) {
        return { ok: false, error: "staged_list_changed" };
      }
    }
    if (all.stdout !== visible.stdout || options.confirmedTree) {
      if (!Array.isArray(options.expectedStaged) || !visible.stdout) {
        return { ok: false, error: "staged_outside_workspace" };
      }
      const tree = (await runGit(["write-tree"], realDir, execFileFn)).stdout.trim();
      if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(tree)) {
        return { ok: false, error: "staged_list_changed" };
      }
      if (!options.confirmedTree) {
        const selected = new Set(visible.stdout.split("\0"));
        const outside = all.stdout.split("\0").filter((file) => file && !selected.has(file));
        return { ok: false, error: "staged_outside_workspace", stagedTree: tree, outside };
      }
      if (options.confirmedTree !== tree) return { ok: false, error: "staged_list_changed" };
      return await commitWorkspaceTree(realDir, execFileFn, trimmed, tree, visible.stdout);
    }
    const { stdout, stderr } = await runGit(
      ["commit", "-F", "-"],
      realDir,
      execFileFn,
      `${trimmed}\n`
    );
    const output = (stdout || stderr || "").trim();
    return output ? { ok: true, output } : { ok: true };
  } catch (err) {
    return { ok: false, error: formatGitError(err) };
  }
}

module.exports = {
  GIT_TIMEOUT_MS,
  GIT_MAX_BUFFER_BYTES,
  MAX_DIFF_BYTES,
  MAX_UNTRACKED_BYTES,
  MAX_COMMIT_MESSAGE_BYTES,
  unquoteGitPath,
  parseGitStatusPorcelain,
  parseGitBranchesOutput,
  validateGitRelativePath,
  validateBranchName,
  getGitStatus,
  getGitDiff,
  gitStage,
  gitUnstage,
  gitDiscard,
  gitBranches,
  gitSwitchBranch,
  gitCommit,
};
