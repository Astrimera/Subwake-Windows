import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import restart from "../electron/agentRestart.cjs";

test("the desktop reserves only authenticated requests and closes only after commit",
  { skip: process.platform !== "win32", timeout: 8000 }, async (t) => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "subwake-restart-pipe-"));
    const connection = path.join(dataDir, "connection-v1.json");
    const token = randomBytes(32).toString("hex");
    await fs.writeFile(connection, JSON.stringify({ token, pid: process.pid }));
    let reservations = 0;
    let commits = 0;
    const server = restart.listenForAgentRestart({
      dataDir, reserve() { reservations++; return true; }, release() { reservations--; },
      commit() { commits++; reservations--; }, log() {},
    });
    t.after(async () => {
      await new Promise(resolve => server.close(resolve));
      await fs.unlink(connection);
      await fs.rmdir(dataDir);
    });
    await once(server, "listening");
    async function prepare(secret, pid) {
      const socket = net.connect(restart.agentRestartPipe(dataDir));
      const lines = createInterface({ input: socket, crlfDelay: Infinity });
      const [nonce] = await once(lines, "line");
      const id = randomBytes(16).toString("hex");
      const proof = createHmac("sha256", secret).update(nonce + "/" + pid + "/" + id).digest("hex");
      socket.write(pid + " " + id + " " + proof + "\n");
      return { socket, lines };
    }
    for (const [secret, pid] of [["invalid", process.pid], [token, process.pid + 1]]) {
      const { socket } = await prepare(secret, pid);
      await once(socket, "close");
      assert.equal(reservations, 0);
    }
    const first = await prepare(token, process.pid);
    assert.deepEqual(await once(first.lines, "line"), ["READY"]);
    first.socket.end();
    await once(first.socket, "close");
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(commits, 0);
    const second = await prepare(token, process.pid);
    assert.deepEqual(await once(second.lines, "line"), ["READY"]);
    second.socket.write("COMMIT\n");
    await once(second.socket, "close");
    assert.equal(commits, 1);
    assert.equal(reservations, 0);
  });
