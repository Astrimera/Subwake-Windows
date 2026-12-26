"use strict";
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const path = require("node:path");
const crypto = require("node:crypto");
function failure(code) { const error = new Error(code); error.code = code; return error; }
function inside(root, target) {
  const relative = path.relative(path.resolve(root), path.resolve(target));
  return relative !== "" && relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative);
}
class Transfers {
  constructor(kernel) {
    this.kernel = kernel; this.service = kernel.session.getMsgService(); this.sends = new Map(); this.downloads = new Map();
    const observe = (record) => {
      const pending = this.sends.get(String(record?.msgId));
      if (!pending) return;
      if (Number(record.sendStatus) === 2) pending.resolve(record);
      else if (Number(record.sendStatus) === 0) pending.reject(failure("native_send_failed"));
    };
    const methods = {
      onAddSendMsg: observe,
      onMsgInfoListUpdate: (records) => { if (Array.isArray(records)) records.forEach(observe); },
      onRecvMsg: (records) => {
        for (const record of Array.isArray(records) ? records : [records]) {
          if (!Array.isArray(record?.elements)) continue;
          if (Number(record.chatType) === 2) {
            const group = String(record.peerUin && String(record.peerUin) !== "0" ? record.peerUin : record.peerUid);
            if (!kernel.groups?.has(group)) continue;
            const elements = record.elements.filter((e) => e?.textElement).map(({ textElement }) => ({ textElement }));
            if (elements.length) kernel.emit({ type: "message", self_uin: kernel.self.uin, self_uid: kernel.self.uid,
              record: { chatType: 2, peerUin: group, peerUid: record.peerUid, senderUin: record.senderUin,
                msgId: record.msgId, sendNickName: record.sendNickName, sendMemberName: record.sendMemberName, elements } });
            continue;
          }
          if (/^\d{5,16}$/.test(String(record.senderUin)) && /^u_[A-Za-z0-9_-]+$/.test(record.senderUid)) {
            kernel.contacts.set(String(record.senderUin), record.senderUid);
          }
          const packet = { type: "message", self_uin: kernel.self.uin, record };
          if (kernel.sessionReady) kernel.emit(packet);
          else if (kernel.pendingInbound.length < 512) kernel.pendingInbound.push(packet);
          else { kernel.state("error", { error: "initial_inbox_overflow" }); process.exit(78); }
        }
      },
      onKickedOffLine: () => kernel.state("offline", { error: "account_kicked_offline" }),
      onRichMediaDownloadComplete: (value) => {
        this.downloads.get(String(value?.msgId) + ":" + String(value?.msgElementId))?.resolve(value);
      },
    };
    methods.onRecvOnlineFileMsg = methods.onRecvMsg;
    const listener = new Proxy(methods, { get(target, name, receiver) {
      return name in target ? Reflect.get(target, name, receiver) : () => {};
    } });
    kernel.listeners.push(listener);
    this.service.addKernelMsgListener(listener);
  }
  wait(map, key, timeoutMs = 120000) {
    if (map.has(key)) throw failure("native_operation_already_pending");
    let timer;
    const promise = new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(failure("native_transfer_timeout")), timeoutMs);
      map.set(key, { resolve, reject });
    });
    // Requests can fail before the native event arrives. Cleanup still observes
    // the event promise so a timeout cannot become an unhandled rejection.
    promise.catch(() => {});
    return { promise, close() { clearTimeout(timer); map.delete(key); } };
  }
  async send(uin, element, group = false, timeoutMs) {
    if (group && !/^[1-9]\d{4,15}$/.test(uin)) throw failure("invalid_group");
    const peerUid = group ? uin : await this.kernel.resolveUin(uin);
    const peer = { chatType: group ? 2 : 1, peerUid, guildId: "" };
    const msgId = String(await this.service.generateMsgUniqueId(peer.chatType, this.kernel.session.getMSFService().getServerTime()));
    if (!/^\d+$/.test(msgId) || msgId === "0") throw failure("native_message_id_unavailable");
    const pending = this.wait(this.sends, msgId, timeoutMs);
    try {
      const result = await this.service.sendMsg(msgId, peer, [element], new Map());
      if (String(result?.result) !== "0") throw failure("native_send_rejected");
      await pending.promise;
      return { message_id: msgId };
    } finally { pending.close(); }
  }
  sendText(params, group = false) {
    if (typeof params.text !== "string" || !params.text.length || params.text.length > 16000) throw failure("invalid_text");
    return this.send(group ? params.group_id : params.uin, { elementType: 1, elementId: "", textElement: {
      content: params.text, atType: 0, atUid: "", atTinyId: "", atNtUid: "", atChannelId: "", atRoleId: "",
    } }, group);
  }
  async sendFile(params) {
    if (typeof params.path !== "string" || !path.isAbsolute(params.path)) throw failure("invalid_file_path");
    const source = await fsp.realpath(params.path);
    const stat = await fsp.stat(source);
    if (!stat.isFile() || stat.size < 1) throw failure("file_size_not_allowed");
    const fileName = path.basename(String(params.name || path.basename(source))).replace(/[\x00-\x1f<>:"/\\|?*]/g, "_");
    const digest = crypto.createHash("md5");
    for await (const chunk of fs.createReadStream(source)) digest.update(chunk);
    const cache = this.service.getRichMediaFilePathForGuild({
      md5HexStr: digest.digest("hex"), fileName, elementType: 3, elementSubType: 0,
      thumbSize: 0, needCreate: true, downloadType: 1, file_uuid: "",
    });
    if (!inside(this.kernel.profile, cache)) throw failure("invalid_native_cache_path");
    await fsp.copyFile(source, cache);
    return this.send(params.uin, { elementType: 3, elementId: "", fileElement: {
      fileName, folderId: "", filePath: cache, fileSize: String(stat.size),
    } }, false, params.timeout_ms);
  }
  async sendImage(params) {
    if (typeof params.path !== "string" || !path.isAbsolute(params.path)) throw failure("invalid_image_path");
    const source = await fsp.realpath(params.path);
    const stat = await fsp.stat(source);
    if (!stat.isFile() || stat.size < 10) throw failure("image_size_not_allowed");
    const handle = await fsp.open(source, "r");
    let header;
    try { header = Buffer.alloc(Math.min(stat.size, 256 * 1024)); await handle.read(header, 0, header.length, 0); }
    finally { await handle.close(); }
    let width = 0, height = 0, type = 1000;
    if (header.length >= 24 && header.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) {
      width = header.readUInt32BE(16); height = header.readUInt32BE(20); type = 1001;
    } else if (header.subarray(0, 3).toString("ascii") === "GIF") {
      width = header.readUInt16LE(6); height = header.readUInt16LE(8); type = 2000;
    } else if (header.readUInt16BE(0) === 0xffd8) {
      for (let at = 2; at + 9 < header.length;) {
        if (header[at] !== 255) break;
        const marker = header[at + 1];
        if (marker === 255) { at++; continue; }
        if (marker === 0xd9 || marker === 0xda) break;
        const length = header.readUInt16BE(at + 2);
        if (length < 2) break;
        if ([0xc0,0xc1,0xc2,0xc3,0xc5,0xc6,0xc7,0xc9,0xca,0xcb,0xcd,0xce,0xcf].includes(marker)) {
          height = header.readUInt16BE(at + 5); width = header.readUInt16BE(at + 7); break;
        }
        at += 2 + length;
      }
    }
    if (width < 1 || height < 1 || width > 65535 || height > 65535) throw failure("unsupported_image_format");
    const digest = crypto.createHash("md5");
    for await (const chunk of fs.createReadStream(source)) digest.update(chunk);
    const md5HexStr = digest.digest("hex");
    const fileName = path.basename(source);
    const cache = this.service.getRichMediaFilePathForGuild({
      md5HexStr, fileName, elementType: 2, elementSubType: 0, thumbSize: 0, needCreate: true, downloadType: 1, file_uuid: "",
    });
    if (!inside(this.kernel.profile, cache)) throw failure("invalid_native_cache_path");
    await fsp.copyFile(source, cache);
    return this.send(params.uin, { elementType: 2, elementId: "", picElement: {
      md5HexStr, fileSize: String(stat.size), picWidth: width, picHeight: height,
      fileName, sourcePath: cache, original: true, picType: type, picSubType: 0,
      fileUuid: "", fileSubId: "", thumbFileSize: 0, summary: "",
    } }, false, params.timeout_ms);
  }
  async download(params) {
    const destination = path.resolve(params.path || "");
    if (!inside(path.join(this.kernel.profile, "downloads"), destination)) throw failure("invalid_download_path");
    if (!/^\d+$/.test(String(params.msg_id)) || !/^\d+$/.test(String(params.element_id)) || !/^u_[A-Za-z0-9_-]+$/.test(params.peer_uid)) throw failure("invalid_download_reference");
    const pending = this.wait(this.downloads, String(params.msg_id) + ":" + String(params.element_id), params.timeout_ms);
    try {
      if (params.online === true) {
        await this.service.getRichMediaElement({ msgId: String(params.msg_id), chatType: 1,
          peerUid: params.peer_uid, elementId: String(params.element_id), downSourceType: 1, downloadType: 1 });
      } else {
        await this.service.downloadRichMedia({
          fileModelId: "0", downSourceType: 0, downloadSourceType: 0, triggerType: 1,
          msgId: String(params.msg_id), chatType: 1, peerUid: params.peer_uid,
          elementId: String(params.element_id), thumbSize: 0, downloadType: 1, filePath: destination,
        });
      }
      const value = await pending.promise;
      if (params.online === true) {
        const downloaded = await fsp.realpath(value?.filePath || "");
        if (!inside(this.kernel.profile, downloaded)) throw failure("download_path_mismatch");
        const downloadedStat = await fsp.stat(downloaded);
        if (!downloadedStat.isFile()) throw failure("download_not_a_file");
        if (downloaded !== destination) await fsp.copyFile(downloaded, destination);
      } else if (path.resolve(value?.filePath || "") !== destination) throw failure("download_path_mismatch");
      const stat = await fsp.stat(destination);
      if (!stat.isFile()) throw failure("download_not_a_file");
      const expected = Number(params.expected_bytes);
      if (Number.isSafeInteger(expected) && expected > 0 && stat.size !== expected) throw failure("download_incomplete");
      const digest = crypto.createHash("sha256");
      for await (const chunk of fs.createReadStream(destination)) digest.update(chunk);
      return { file: destination, bytes: stat.size, sha256: digest.digest("hex") };
    } finally { pending.close(); }
  }
  async history(params) {
    const cursor = params.cursor ?? "0";
    if (typeof cursor !== "string" || !/^\d{1,20}$/.test(cursor)) throw failure("invalid_history_cursor");
    const uid = await this.kernel.resolveUin(params.uin);
    const value = await this.service.getMsgsIncludeSelf({ chatType: 1, peerUid: uid, guildId: "" }, cursor, Math.max(1, Math.min(Number(params.count) || 20, 100)), false);
    if (!Array.isArray(value?.msgList) || (value.result != null && String(value.result) !== "0")) {
      throw failure("native_history_unavailable");
    }
    return { messages: value.msgList };
  }
}
module.exports = { Transfers };
