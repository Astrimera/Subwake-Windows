"use strict";
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const listener = (methods) => new Proxy(methods, {
  get(target, name, receiver) { return name in target ? Reflect.get(target, name, receiver) : () => {}; },
});
exports.initializeSession = async function initializeSession(kernel) {
  const downloadPath = path.join(kernel.profile, "downloads");
  fs.mkdirSync(downloadPath, { recursive: true });
  const machine = kernel.login.getMachineGuid();
  if (!/^[0-9a-fA-F]{32}$/.test(machine)) throw new Error("Unsupported machine identifier");
  const guid = [machine.slice(0,8), machine.slice(8,12), machine.slice(12,16), machine.slice(16,20), machine.slice(20)].join("-");
  const config = {
    selfUin: kernel.self.uin, selfUid: kernel.self.uid,
    desktopPathConfig: { account_path: kernel.profile }, clientVer: "9.9.19-35469",
    a2: "", d2: "", d2Key: "", machineId: "", platform: 3, platVer: os.release(), appid: 537291398,
    rdeliveryConfig: { appKey: "", systemId: 0, appId: "", logicEnvironment: "", platform: 3,
      language: "", sdkVersion: "", userId: "", appVersion: "", osVersion: "", bundleId: "", serverUrl: "", fixedAfterHitKeys: [""] },
    defaultFileDownloadPath: downloadPath,
    deviceInfo: { guid, buildVer: "9.9.19-35469", localId: 2052, devName: os.hostname(),
      devType: "Windows_NT", vendorName: "", osVer: os.release(), vendorOsName: "Windows_NT", setMute: false, vendorType: 0 },
    deviceConfig: JSON.stringify({ appearance: { isSplitViewMode: true }, msg: {} }),
  };
  return new Promise((resolve, reject) => {
    const deadline = setTimeout(() => {
      const error = new Error("Session initialization timeout");
      error.code = "session_initialization_timeout";
      reject(error);
    }, 90_000);
    let telemetryReady = false;
    let sessionReady = false;
    const complete = () => {
      if (telemetryReady && sessionReady) { clearTimeout(deadline); resolve(); }
    };
    const depends = listener({});
    const dispatch = listener({});
    const lifecycle = listener({
      onOpentelemetryInit(value) {
        if (!value?.is_init) { clearTimeout(deadline); reject(new Error("Session initialization rejected")); }
        else { telemetryReady = true; complete(); }
      },
      onSessionInitComplete() { sessionReady = true; complete(); },
    });
    kernel.listeners.push(depends, dispatch, lifecycle);
    kernel.session.init(config, depends, dispatch, lifecycle);
    kernel.session.startNT(0);
  });
};
