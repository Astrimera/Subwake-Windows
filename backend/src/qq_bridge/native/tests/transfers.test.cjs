"use strict";
const assert = require("node:assert/strict");
const test = require("node:test");
const fsp = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { Transfers } = require("../transfers.cjs");

test("native attachments ignore legacy byte limits and verify completed downloads", async (t) => {
  const temp = await fsp.mkdtemp(path.join(os.tmpdir(), "subwake-transfer-"));
  t.after(() => fsp.rm(temp, { recursive: true, force: true }));
  const profile = await fsp.realpath(temp);
  const downloads = path.join(profile, "downloads");
  await fsp.mkdir(downloads);
  const source = path.join(profile, "fixture.bin");
  const size = 74_088_627;
  const header = Buffer.from("89504e470d0a1a0a0000000d494844520000000100000001", "hex");
  await fsp.writeFile(source, header);
  await fsp.truncate(source, size);
  let listener, sent;
  const service = {
    addKernelMsgListener(cb) { listener = cb; },
    generateMsgUniqueId() { return "101"; },
    getRichMediaFilePathForGuild({ fileName }) { return path.join(profile, "cache-" + fileName); },
    async sendMsg(msgId, peer, elements) {
      sent = elements[0];
      listener.onAddSendMsg({ msgId, sendStatus: 2 });
      return { result: 0 };
    },
    async downloadRichMedia({ msgId, elementId, filePath }) {
      await fsp.copyFile(source, filePath);
      listener.onRichMediaDownloadComplete({ msgId, msgElementId: elementId, filePath });
    },
    async getRichMediaElement({ msgId, elementId }) {
      listener.onRichMediaDownloadComplete({ msgId, msgElementId: elementId, filePath: source });
    },
  };
  const transfers = new Transfers({
    profile, listeners: [], resolveUin: async () => "u_test",
    session: { getMsgService: () => service, getMSFService: () => ({ getServerTime: () => 1 }) },
  });
  const params = { uin: "100000001", path: source, max_bytes: 1 };
  await transfers.sendFile(params);
  assert.equal(sent.fileElement.fileSize, String(size));
  assert.equal((await fsp.stat(sent.fileElement.filePath)).size, size);
  await transfers.sendImage(params);
  assert.equal(sent.picElement.fileSize, String(size));
  assert.equal((await fsp.stat(sent.picElement.sourcePath)).size, size);

  const request = {
    msg_id: "11", element_id: "2", peer_uid: "u_test", path: path.join(downloads, "got.bin"),
    expected_bytes: size, max_bytes: 1,
  };
  const file = await transfers.download(request);
  assert.equal(file.bytes, size);
  const online = await transfers.download({ ...request, online: true });
  assert.equal(online.bytes, size);
  assert.equal(online.sha256, file.sha256);
  await assert.rejects(transfers.download({ ...request, expected_bytes: size + 1 }), /download_incomplete/);
  await assert.rejects(transfers.download({ ...request, path: source }), /invalid_download_path/);
});
