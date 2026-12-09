"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs/promises");
const net = require("node:net");
const path = require("node:path");

function agentRestartPipe(dataDir) {
  const key = path.win32.resolve(dataDir).replace(/\\+$/, "").toLowerCase();
  return "\\\\.\\pipe\\Subwake.AgentRestart.v1." + crypto.createHash("sha256").update(key).digest("hex");
}

function listenForAgentRestart({ dataDir, reserve, release, commit, log }) {
  const server = net.createServer({ pauseOnConnect: true }, (socket) => {
    let prepared = false;
    let closed = false;
    const nonce = crypto.randomBytes(32).toString("hex");
    let buffer = "";
    socket.setEncoding("utf8");
    socket.setTimeout(8000, () => socket.destroy());
    socket.on("error", () => {});
    socket.once("close", () => {
      closed = true;
      if (prepared) release();
    });
    socket.on("data", async (chunk) => {
      buffer += chunk;
      if (buffer.length > 256) return socket.destroy();
      if (!buffer.endsWith("\n")) return;
      const line = buffer.slice(0, -1);
      buffer = "";
      socket.pause();
      if (prepared) {
        if (line === "COMMIT") {
          prepared = false;
          commit();
        }
        return socket.destroy();
      }
      try {
        const match = /^(\d{1,10}) ([0-9a-f]{32}) ([0-9a-f]{64})$/.exec(line);
        if (!match) return socket.destroy();
        const { pid, token } = JSON.parse(await fs.readFile(path.join(dataDir, "connection-v1.json"), "utf8"));
        if (String(pid) !== match[1] || !token) return socket.destroy();
        const proof = crypto.createHmac("sha256", token).update(nonce + "/" + pid + "/" + match[2]).digest();
        if (closed || !crypto.timingSafeEqual(proof, Buffer.from(match[3], "hex")) || !reserve()) {
          return socket.destroy();
        }
        prepared = true;
        socket.setTimeout(90000);
        socket.write("READY\n");
        socket.resume();
      } catch {
        socket.destroy();
      }
    });
    socket.write(nonce + "\n");
    socket.resume();
  });
  server.on("error", (e) => log("Agent restart listener unavailable: " + e.code));
  server.listen(agentRestartPipe(dataDir));
  server.unref();
  return server;
}

module.exports = { agentRestartPipe, listenForAgentRestart };
