"use strict";

const { requestCoordinator } = require("./coordinator-bridge.js");

const unconfigured = "codey-unconfigured";
const customId = /^codey-custom-[0-9a-f]{32}$/;
let apiModel = unconfigured;
let loginId;
let loginStarted = 0;
let startingLogin = false;
let relaunching = false;

async function connections() {
  const state = await requestCoordinator("/api/model-connections", undefined, 3500);
  return { ...state, ready: state.openai || state.models.length > 0,
    loginPending: Boolean(!state.chatgpt && loginId && Date.now() - loginStarted < 10 * 60 * 1000) };
}

exports.prepare = function prepare() {
  const requested = process.env.CODEY_ENTRY_MODEL || "";
  apiModel = requested === "native" ? "" : customId.test(requested) ? requested : unconfigured;
  process.env.CODEY_API_ONLY = apiModel ? "1" : "0";
  process.env.CODEY_UNCONFIGURED = apiModel === unconfigured ? "1" : "0";
};

exports.apiOverrides = function apiOverrides() {
  if (!apiModel) return [];
  return [
    "model_provider=codey_local",
    'model_providers.codey_local={name="CodeY local models",wire_api="responses",base_url="http://127.0.0.1:1/v1",requires_openai_auth=false}',
    "model=" + JSON.stringify(apiModel),
  ];
};

function applyConnections(electron, state) {
  const next = state.openai ? "" : state.models.find((model) => customId.test(model.id))?.id || unconfigured;
  // The running desktop can load other custom models from the shared registry.
  if (next === apiModel || (customId.test(apiModel) && !state.openai &&
      state.models.some((model) => model.id === apiModel))) return;
  if (relaunching) return;
  relaunching = true;
  process.env.CODEY_ENTRY_MODEL = next || "native";
  setImmediate(() => {
    electron.app.relaunch({ args: process.argv.slice(1) });
    electron.app.exit(0);
  });
}

function watchLogin(electron, expected) {
  setTimeout(async () => {
    if (loginId !== expected || relaunching) return;
    if (Date.now() - loginStarted >= 10 * 60 * 1000) {
      loginId = undefined;
      await requestCoordinator("/api/model-connections/chatgpt", { action: "cancel", loginId: expected }, 4000).catch(() => {});
      return;
    }
    const state = await connections().catch(() => null);
    if (loginId !== expected) return;
    if (state?.chatgpt) {
      loginId = undefined;
      applyConnections(electron, state);
    } else {
      watchLogin(electron, expected);
    }
  }, 1800).unref();
}

exports.handle = async function handle(electron, route, body) {
  if (route === "/api/model-connections") {
    const state = await connections();
    if (body?.apply === true) applyConnections(electron, state);
    return state;
  }
  if (route !== "/api/model-connections/chatgpt") throw new Error("Unsupported CodeY operation");
  if (body?.action === "cancel") {
    if (loginId) await requestCoordinator(route, { action: "cancel", loginId }, 4000);
    loginId = undefined;
    return { ok: true };
  }
  if (body?.action !== "start" || startingLogin || (loginId && Date.now() - loginStarted < 10 * 60 * 1000))
    throw new Error("ChatGPT 登录正在进行");
  startingLogin = true;
  try {
    const result = await requestCoordinator(route, { action: "start" }, 10000);
    loginId = result.loginId;
    loginStarted = Date.now();
    const url = new URL(result.authUrl);
    if (url.protocol !== "https:" || url.hostname !== "auth.openai.com" ||
        url.port || url.username || url.password || !loginId)
      throw new Error("无法打开 ChatGPT 官方授权页面");
    await electron.shell.openExternal(url.href);
    watchLogin(electron, loginId);
    return { ok: true };
  } catch (error) {
    if (loginId) await requestCoordinator(route, { action: "cancel", loginId }, 4000).catch(() => {});
    loginId = undefined;
    throw error;
  } finally {
    startingLogin = false;
  }
};
