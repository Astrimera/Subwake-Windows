"use strict";
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const crypto = require("node:crypto");
const { initializeSession } = require("./session.cjs");
const { Transfers } = require("./transfers.cjs");
const listener = (methods) => new Proxy(methods, {
  get(target, name, receiver) { return name in target ? Reflect.get(target, name, receiver) : () => {}; },
});
function fail(code) { const error = new Error(code); error.code = code; throw error; }
class Kernel {
  constructor(api, profile, emit) {
    this.api = api; this.profile = path.resolve(profile); this.emit = emit;
    this.phase = "idle"; this.contacts = new Map(); this.listeners = [];
    this.pendingInbound = [];
    this.sessionReady = false;
    this.loginAttempt = null;
    this.connected = new Promise((resolve) => { this.resolveConnected = resolve; });
  }
  state(phase, extra = {}) {
    this.phase = phase;
    this.emit({ type: "state", phase, uin: this.self?.uin, ...extra });
  }
  async initialize() {
    if (this.initializing) return this.initializing;
    this.initializing = (async () => {
      const globalPath = path.join(this.profile, "nt_qq", "global");
      fs.mkdirSync(globalPath, { recursive: true });
      this.engine = this.api.NodeIQQNTWrapperEngine.get();
      this.login = this.api.NodeIKernelLoginService.get();
      this.session = this.api.NodeIQQNTWrapperSession.create();
      const engineListener = listener({});
      this.listeners.push(engineListener);
      if (!this.engine.initWithDeskTopConfig({
        base_path_prefix: "", platform_type: 3, app_type: 4,
        app_version: "9.9.19-35469", os_version: os.release(), use_xlog: false,
        qua: "V1_WIN_NQ_9.9.19_35469_GW_B",
        global_path_config: { desktopGlobalPath: globalPath },
        thumb_config: { maxSide: 324, minSide: 48, longLimit: 6, density: 2 },
      }, engineListener)) fail("engine_initialization_failed");
      this.login.initConfig({ machineId: "", appid: 537291398, platVer: os.release(),
        commonPath: globalPath, clientVer: "9.9.19-35469", hostName: os.hostname(), externalVersion: false });
      // This awaited call is required before connecting. Without it, callbacks can
      // remain absent and subsequent QR calls can fail with Invalid argument.
      this.savedLogins = (await this.login.getLoginList())?.LocalLoginInfoList || [];
      const loginListener = listener({
        onLoginConnected: () => this.resolveConnected(),
        onLoginDisConnected: () => this.state("offline"),
        onQRCodeGetPicture: (value) => {
          const encoded = value?.pngBase64QrcodeData;
          if (typeof encoded !== "string" || encoded.length > 1024 * 1024) return this.state("error", { error: "invalid_qr_payload" });
          const bytes = Buffer.from(encoded.replace(/^data:image\/png;base64,/, ""), "base64");
          if (!bytes.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) return;
          this.state("waiting_qrcode", { qr_data_url: "data:image/png;base64," + bytes.toString("base64") });
        },
        onQRCodeSessionUserScaned: () => this.state("qrcode_scanned"),
        onQRCodeSessionFailed: () => this.state("error", { error: "qr_session_expired_or_rejected" }),
        onUserLoggedIn: () => this.state("error", { error: "account_already_logged_in" }),
        onLoginFailed: () => this.state("error", { error: "login_failed" }),
        onPasswordLoginFailed: () => this.state("error", { error: "password_login_failed" }),
        onQRCodeLoginSucceed: (self) => {
          if (this.self) return;
          if (!/^\d{5,16}$/.test(String(self?.uin)) || !/^u_[A-Za-z0-9_-]+$/.test(self?.uid)) return this.state("error", { error: "invalid_self_identity" });
          if (this.expectedUin && String(self.uin) !== this.expectedUin) {
            this.state("error", { error: "login_account_mismatch" });
            return;
          }
          this.self = { uin: String(self.uin), uid: self.uid };
          this.contacts.set(this.self.uin, this.self.uid);
          this.state("initializing");
          setImmediate(() => initializeSession(this).then(() => {
            this.transfers = new Transfers(this);
            const profileListener = listener({ onSelfStatusChanged: (value) => {
              if (Number(value?.status) === 20) this.state("offline");
              else if (Number.isFinite(Number(value?.status))) this.state("logged_in");
            } });
            this.listeners.push(profileListener);
            this.session.getProfileService().addKernelProfileListener(profileListener);
            this.state("logged_in");
            this.sessionReady = true;
            for (const packet of this.pendingInbound.splice(0)) this.emit(packet);
          }).catch((error) => this.state("error", {
            error: error?.code === "session_initialization_timeout"
              ? "session_initialization_timeout" : "session_initialization_failed",
          })));
        },
      });
      this.listeners.push(loginListener);
      this.login.addKernelLoginListener(loginListener);
      this.state("connecting");
      if (!this.login.connect()) fail("connection_request_failed");
      await this.connected;
      return { connected: true };
    })();
    return this.initializing;
  }
  async resolveUin(uin) {
    if (!/^\d{5,16}$/.test(String(uin))) fail("invalid_recipient");
    uin = String(uin);
    if (this.contacts.has(uin)) return this.contacts.get(uin);
    let uid;
    try { uid = (await this.session.getUixConvertService().getUid([uin]))?.uidInfo?.get(uin); } catch {}
    if (!/^u_[A-Za-z0-9_-]+$/.test(uid)) {
      try { uid = this.session.getProfileService().getUidByUin("FriendsServiceImpl", [uin]).get(uin); } catch {}
    }
    if (!/^u_[A-Za-z0-9_-]+$/.test(uid)) fail("recipient_uid_unavailable");
    this.contacts.set(uin, uid);
    return uid;
  }
  async savedLogin(uin) {
    if (this.loginAttempt) {
      if (this.loginAttempt.uin !== uin) fail("login_already_pending");
      return this.loginAttempt.promise;
    }
    const attempt = { uin, promise: null };
    attempt.promise = Promise.resolve().then(async () => {
      let result;
      if (typeof this.login.quickLoginWithUin === "function") result = await this.login.quickLoginWithUin(uin);
      else if (typeof this.login.quickLogin === "function") result = await this.login.quickLogin({ uin });
      else fail("quick_login_not_supported");
      return { available: true, accepted: String(result?.result) === "0" && !result?.loginErrorInfo?.errMsg };
    });
    this.loginAttempt = attempt;
    try { return await attempt.promise; }
    finally { if (this.loginAttempt === attempt) this.loginAttempt = null; }
  }
  async call(method, params) {
    if (method === "initialize") return this.initialize();
    if (method === "status") return { phase: this.phase, user_id: this.self?.uin, online: this.phase === "logged_in" };
    if (method === "login_qr") {
      await this.initialize();
      if (this.self) fail("account_already_online");
      this.expectedUin = null;
      this.state("generating_qrcode");
      if (!this.login.getQRCodePicture()) fail("qr_request_rejected");
      return { requested: true };
    }
    if (method === "login_quick") {
      await this.initialize();
      const uin = String(params.uin || "");
      if (!this.savedLogins.some((record) => String(record.uin) === uin)) return { available: false };
      this.expectedUin = uin;
      return this.savedLogin(uin);
    }
    if (method === "login_password") {
      await this.initialize();
      const uin = String(params.uin || "");
      if (!/^\d{5,16}$/.test(uin) || typeof params.password !== "string" || !params.password.length || params.password.length > 128) fail("invalid_credentials");
      if (this.self) {
        params.password = "";
        if (uin !== this.self.uin) fail("account_already_online");
        return { code: "0", accepted: true };
      }
      this.expectedUin = uin;
      const digest = crypto.createHash("md5").update(params.password, "utf8").digest("hex");
      params.password = "";
      const input = { uin, passwordMd5: digest, step: 0, newDeviceLoginSig: new Uint8Array(),
        proofWaterSig: new Uint8Array(), proofWaterRand: new Uint8Array(),
        proofWaterSid: new Uint8Array(), unusualDeviceCheckSig: new Uint8Array() };
      const result = await this.login.passwordLogin(input).finally(() => { input.passwordMd5 = ""; });
      return { code: String(result?.result), accepted: String(result?.result) === "0" };
    }
    if (this.phase !== "logged_in") fail("account_not_online");
    if (method === "set_groups") {
      if (params.account !== this.self.uin || !Array.isArray(params.groups)) fail("group_account_mismatch");
      this.groups = new Set(params.groups);
      return { count: this.groups.size };
    }
    if (method === "send_group_text") {
      if (params.account !== this.self.uin || !this.groups?.has(params.group_id)) fail("group_disabled");
      return this.transfers.sendText(params, true);
    }
    if (method === "send_text") return this.transfers.sendText(params);
    if (method === "send_file") return this.transfers.sendFile(params);
    if (method === "send_image") return this.transfers.sendImage(params);
    if (method === "download") return this.transfers.download(params);
    if (method === "history") return this.transfers.history(params);
    fail("unsupported_native_operation");
  }
}
module.exports = { Kernel, listener, fail };
