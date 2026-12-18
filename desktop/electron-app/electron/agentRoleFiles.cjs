"use strict";

const fs = require("node:fs/promises");
const crypto = require("node:crypto");
const path = require("node:path");

const MAX_AGENT_ROLE_BYTES = 512 * 1024;

// Bind the revision to its real destination too. Files with identical content
// in different workspaces must not be interchangeable.
function revision(target, content) {
  const resolved = path.resolve(target);
  return crypto.createHash("sha256")
    .update(process.platform === "win32" ? resolved.toLowerCase() : resolved)
    .update("\0").update(content).digest("hex");
}

let writes = Promise.resolve();
function serialize(action) {
  const next = writes.then(action);
  writes = next.catch(() => {});
  return next;
}

async function assertUnchanged(file, expected) {
  const stat = await fs.lstat(file).catch(error => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (!expected || !stat?.isFile() || stat.size > MAX_AGENT_ROLE_BYTES ||
      revision(file, await fs.readFile(file)) !== expected) {
    throw new Error("ROLE_FILE_CHANGED: Reload the role file before editing or deleting it");
  }
}

function writeRoleFile(file, content, expected) {
  return serialize(async () => {
    const temp = `${file}.${crypto.randomUUID()}.tmp`;
    await fs.writeFile(temp, content, { encoding: "utf8", mode: 0o600, flag: "wx" });
    try {
      if (expected == null) {
        try {
          await fs.link(temp, file);
        } catch (error) {
          if (error.code === "EEXIST") throw new Error("ROLE_FILE_EXISTS: Choose a different name");
          throw error;
        }
      } else {
        await assertUnchanged(file, expected);
        await fs.rename(temp, file);
      }
    } finally {
      await fs.unlink(temp).catch(() => {});
    }
    return revision(file, content);
  });
}

function removeRoleFile(file, expected) {
  return serialize(async () => {
    await assertUnchanged(file, expected);
    await fs.unlink(file);
  });
}

module.exports = { MAX_AGENT_ROLE_BYTES, revision, writeRoleFile, removeRoleFile };
