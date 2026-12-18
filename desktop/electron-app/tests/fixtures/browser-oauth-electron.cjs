"use strict";

// Real Chromium regression using independent userData and controlled HTTP origins.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const http = require("node:http");
const electron = require("electron");
const { app, BrowserWindow, webContents, session } = electron;
const output = process.env.SUBWAKE_OAUTH_RECEIPT;
const profile = process.env.SUBWAKE_OAUTH_PROFILE;
const browserModule = process.env.SUBWAKE_OAUTH_MODULE;
app.setPath("userData", profile);
app.setPath("sessionData", profile);
app.commandLine.appendSwitch("disable-features", "CalculateNativeWinOcclusion");
const servers = [], checks = [];
let manager, host;
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
function record(phase) {
  fs.writeFileSync(output, JSON.stringify({ ok: false, phase, checks }));
}
record("starting");
async function until(fn, description, timeoutMs = 8000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const value = await fn();
    if (value) return value;
    await delay(25);
  }
  throw new Error(`Timed out: ${description}`);
}
async function serve(handler) {
  const server = http.createServer(handler);
  servers.push(server);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${server.address().port}`;
}
function check(name) { checks.push(name); record("running"); }

app.whenReady().then(async () => {
  record("ready");
  let postBody;
  let lastRequestUa = "";
  let lastRequestHeaders = {};
  const b = await serve((req, res) => {
    lastRequestUa = String(req.headers["user-agent"] || "");
    lastRequestHeaders = { ...req.headers };
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      if (req.url === "/post") postBody = { method: req.method, body };
      res.setHeader("Content-Type", "text/html");
      res.end("<!doctype html><title>OAuth callback</title><p>Controlled callback</p>");
    });
  });
  const a = await serve((_req, res) => {
    res.setHeader("Content-Type", "text/html");
    res.end("<!doctype html><title>Relying party</title><p>Controlled opener</p>");
  });
  const { createBuiltinBrowserManager, PARTITION_NAME } = require(browserModule);
  host = new BrowserWindow({ show: false, webPreferences: { sandbox: true } });
  manager = createBuiltinBrowserManager({
    electron, getDataDir: () => path.join(profile, "rpc"),
    getHostWindow: () => host, onStatusChanged() {}, onRevealRequested() {},
    getChatProject: async (id) => ({ a1: "project-a", a2: "project-a", b1: "project-b" })[id] ?? null,
    cdpIdleDetachMs: 120,
  });
  const parentResult = await manager.runAction({ action: "navigate", url: a, _chat_id: "oauth-chat" });
  record("parent-loaded");
  const parentId = parentResult.tab_id;
  const parent = webContents.getAllWebContents().find((wc) => wc.getURL() === `${a}/`);
  assert.ok(parent);
  const js = (wc, source) => wc.executeJavaScript(source, true);
  const runOnParent = (action, opts) =>
    manager.runAction({ action, tab_id: parentId, _chat_id: "oauth-chat", ...opts });
  await js(parent, "window.operationCount = 0");
  for (const expression of [
    "(() => { window.operationCount++; throw new SyntaxError('runtime failure'); })()",
    "(() => { window.operationCount++; return Promise.reject(new Error('async failure')); })()",
  ]) {
    await assert.rejects(runOnParent("eval_js", { expression }), /failure/);
  }
  assert.equal(await js(parent, "window.operationCount"), 2);
  assert.equal((await runOnParent("eval_js", { script: "const n = 8; return n + 4;" })).result, 12);
  assert.equal((await runOnParent("eval_js", { expression: "Promise.resolve(4)" })).result, 4);
  check("a throwing expression and a rejected promise never cause double execution");

  await js(parent, `document.body.insertAdjacentHTML('beforeend',
    '<input type="file" id="upload" multiple><input type="file" id="single">')`);
  const files = ["file one.txt", "测试.txt"].map(name => path.join(profile, name));
  files.forEach((file, i) => fs.writeFileSync(file, "sample " + i));
  const upload = (selector, paths) => runOnParent("set_input_files", { selector, files: paths });
  assert.equal((await upload("#upload", files)).files_attached, 2);
  assert.deepEqual(await js(parent, "Array.from(document.querySelector('#upload').files, f => f.name)"),
    files.map(file => path.basename(file)));
  assert.equal(await js(parent, "document.querySelector('#upload').files[1].text()"), "sample 1");
  await assert.rejects(upload("#single", files), /only one/);
  await assert.rejects(upload("#upload", [path.join(profile, "missing.txt")]), /existing local file/);
  await assert.rejects(upload("p", files), /file input/);
  assert.equal(await js(parent, "document.querySelector('#upload').files.length"), 2);
  await js(parent, "document.querySelectorAll('input[type=file]').forEach(el => el.remove())");
  check("real Chromium file selection works without a previous document tree request");
  const readyChild = async (url) => until(() => webContents.getAllWebContents()
    .find((wc) => wc !== parent && wc.getURL() === url && !wc.isLoading()), url);
  await js(parent, `window.messages=[]; addEventListener("message",e=>{
    if(e.origin===${JSON.stringify(b)} && e.source===window.popup)
      messages.push({data:e.data,origin:e.origin,source:true});
  });`);
  assert.equal(await js(parent, `window.popup=window.open(${JSON.stringify(`${b}/callback`)},"oauth","popup,width=500,height=600"); popup!==null`), true);
  const child = await readyChild(`${b}/callback`);
  assert.equal(await js(child, "window.opener!==null"), true);
  await js(child, `opener.postMessage("wrong-target",${JSON.stringify(b)})`);
  await delay(100);
  assert.deepEqual(await js(parent, "messages"), []);
  await js(child, `opener.postMessage("oauth-complete",${JSON.stringify(a)})`);
  await until(async () => (await js(parent, "messages.length")) === 1, "cross-origin callback");
  assert.deepEqual(await js(parent, "messages[0]"), { data: "oauth-complete", origin: b, source: true });
  assert.equal(await js(child, `(()=>{try{void opener.document.title; return false;}catch(e){return e.name==="SecurityError";}})()`), true);
  await js(child, `window.replies=[]; addEventListener("message",e=>{if(e.origin===${JSON.stringify(a)}&&e.source===opener)replies.push(e.data)});`);
  await js(parent, `popup.postMessage("ack",${JSON.stringify(b)})`);
  await until(async () => (await js(child, "replies[0]")) === "ack", "reverse callback");
  check("native WindowProxy, opener, bidirectional cross-origin postMessage, targetOrigin/source and SOP");
  const initialTabs = manager.getStatus().tab_count;
  assert.equal(await js(parent, `window.open(${JSON.stringify(`${b}/reused`)},"oauth")===popup`), true);
  await readyChild(`${b}/reused`);
  assert.equal(manager.getStatus().tab_count, initialTabs);
  check("named popup reused without duplicate tab");
  const prefs = child.getLastWebPreferences();
  assert.equal(child.session, session.fromPartition(PARTITION_NAME));
  assert.notEqual(child.session, session.defaultSession);
  assert.equal(prefs.contextIsolation, true);
  assert.equal(prefs.sandbox, true);
  assert.equal(prefs.nodeIntegration, false);
  assert.equal(await js(child, "typeof process+':'+typeof require"), "undefined:undefined");
  assert.equal(prefs.preload || "", "");
  check("browser partition retained; sandbox/context isolation and no Node/preload");
  await until(() => manager.getStatus().active_tab_id !== parentId, "popup activation");
  await js(child, "window.close()");
  await until(() => manager.getStatus().tab_count === 1, "native close cleanup");
  assert.equal(manager.getStatus().active_tab_id, parentId);
  assert.equal((await manager.runAction({ action: "eval_js", expression: "location.origin", _chat_id: "oauth-chat" })).result, a);
  assert.equal(await js(parent, "popup.closed"), true);
  check("window.close cleanup, closed flag and opener chat/active restoration");
  assert.equal(await js(parent, `window.blank=window.open("about:blank","blank"); blank!==null && blank.opener===window`), true);
  const blank = await readyChild("about:blank");
  await js(parent, `blank.location=${JSON.stringify(`${b}/blank-callback`)}`);
  await readyChild(`${b}/blank-callback`);
  assert.equal(await js(blank, "opener!==null"), true);
  await js(blank, "close()");
  await until(() => manager.getStatus().tab_count === 1, "blank close");
  check("about:blank synchronous opener then cross-origin navigation");
  await js(parent, `window.same=window.open(${JSON.stringify(`${a}/same`)},"same","nodeIntegration=yes,contextIsolation=no");true`);
  const same = await readyChild(`${a}/same`);
  assert.equal(await js(same, "opener.document.title"), "Relying party");
  assert.equal(same.getLastWebPreferences().nodeIntegration, false);
  assert.equal(same.getLastWebPreferences().contextIsolation, true);
  await js(same, "close()");
  await until(() => manager.getStatus().tab_count === 1, "same-origin close");
  check("same-origin opener DOM access");
  assert.equal(await js(parent, `window.open(${JSON.stringify(`${b}/noopener`)},"_blank","noopener")===null`), true);
  const noOpener = await readyChild(`${b}/noopener`);
  assert.equal(await js(noOpener, "opener===null"), true);
  await manager.runAction({ action: "close_tab", tab_id: manager.getStatus().tabs.find((t) => t.url === `${b}/noopener`).id });
  await js(parent, `const a=document.createElement("a");a.href=${JSON.stringify(`${b}/link`)};a.target="_blank";a.rel="noopener noreferrer";document.body.append(a);a.click();`);
  const link = await readyChild(`${b}/link`);
  assert.equal(await js(link, "opener===null"), true);
  assert.equal(await js(link, "document.referrer"), "");
  check("ordinary target=_blank links and explicit noopener/noreferrer remain isolated tabs");
  await manager.runAction({ action: "close_tab", tab_id: parentId });
  assert.equal(link.isDestroyed(), false);
  await manager.runAction({ action: "close_tab", tab_id: manager.getStatus().tabs[0].id });
  check("ordinary child tab survives source tab closure");
  const formNav = await manager.runAction({ action: "navigate", url: a });
  const formParentTabId = formNav.tab_id;
  const formParent = webContents.getAllWebContents().find((wc) => wc.getURL() === `${a}/`);
  await js(formParent, `const f=document.createElement("form");f.method="POST";f.target="_blank";f.action=${JSON.stringify(`${b}/post`)};f.innerHTML='<input name="state" value="controlled-nonce">';document.body.append(f);f.submit();`);
  await readyChild(`${b}/post`);
  assert.deepEqual(postBody, { method: "POST", body: "state=controlled-nonce" });
  check("native form POST target and body preserved");
  const count = manager.getStatus().tab_count;
  assert.equal(await js(formParent, `window.open("file:///C:/Windows/win.ini")===null`), true);
  assert.equal(await js(formParent, `window.open("data:text/html,blocked")===null`), true);
  assert.equal(manager.getStatus().tab_count, count);
  check("unsupported file/data popup schemes denied");
  assert.equal(await js(formParent, `window.emptyPop=window.open("","oauth_empty"); emptyPop!==null && emptyPop.opener===window`), true);
  const emptyChild = await readyChild("about:blank");
  await js(formParent, `emptyPop.location=${JSON.stringify(`${b}/empty-callback`)}`);
  await readyChild(`${b}/empty-callback`);
  assert.equal(await js(emptyChild, "opener!==null"), true);
  assert.equal(emptyChild.debugger.isAttached(), false);
  await js(emptyChild, "close()");
  await until(() => manager.getStatus().tab_count === count, "empty url popup close");
  check("empty-string window.open popup retains opener and cleans up cleanly");
  assert.equal(formParent.debugger.isAttached(), false);
  const navUa = await js(formParent, "navigator.userAgent");
  assert.ok(!/Electron\/|Subwake/i.test(navUa), `unexpected UA leak: ${navUa}`);
  assert.ok(!/Electron\/|Subwake/i.test(lastRequestUa), `unexpected HTTP UA leak: ${lastRequestUa}`);
  await js(formParent, `console.warn("native-console-no-cdp")`);
  await delay(60);
  const cons = await manager.runAction({ action: "console", tab_id: formParentTabId });
  assert.ok(cons.messages.some((m) => m.text.includes("native-console-no-cdp") && m.level === "warning"));
  const netLog = await manager.runAction({ action: "network", tab_id: formParentTabId });
  assert.ok(netLog.count >= 1);
  assert.equal(formParent.debugger.isAttached(), false);
  check("clean Chrome UA, zero eager CDP/Runtime.enable, and native console/network telemetry");
  // Real Chromium check: Accept-Language weighted format, multiple parked tabs natively visible,
  // native screenshot without CDP attach, and automatic CDP detach after idle input.
  assert.ok(
    String(lastRequestHeaders["accept-language"] || "").includes(","),
    `expected weighted Accept-Language header, got: ${lastRequestHeaders["accept-language"]}`
  );
  if (lastRequestHeaders["sec-ch-ua"]) {
    assert.ok(!/Electron|Subwake/i.test(String(lastRequestHeaders["sec-ch-ua"])));
  }
  const bgTab = await manager.runAction({ action: "open_tab", url: a, background: true });
  const allLive = webContents.getAllWebContents().filter((wc) => wc.getURL() === `${a}/`);
  assert.ok(allLive.length >= 2, `expected at least 2 live tabs, got ${allLive.length}`);
  for (const wc of allLive) {
    assert.equal(await js(wc, "document.visibilityState"), "visible");
    assert.equal(await js(wc, "document.hidden"), false);
  }
  const shotRes = await manager.runAction({ action: "screenshot", tab_id: formParentTabId });
  assert.equal(shotRes.ok, true);
  assert.equal(formParent.debugger.isAttached(), false, "viewport screenshot must not attach CDP");
  await manager.runAction({ action: "click", tab_id: formParentTabId, x: 40, y: 40, humanize: false });
  await until(() => !formParent.debugger.isAttached(), "CDP idle auto-detach");
  await manager.runAction({ action: "close_tab", tab_id: bgTab.tab_id });
  check("all parked tabs natively visible, weighted Accept-Language, no-CDP screenshot, and CDP auto-detach");
  let releasePage;
  const slowSite = await serve((req, res) => {
    if (req.url === "/held") releasePage = () => res.end("<title>Finished</title>");
    else res.end("<title>Ready</title>");
  });
  manager.setViewport({ visible: true, x: 10, y: 80, width: 640, height: 400 });
  const slowTab = await manager.runAction({ action: "open_tab", url: slowSite });
  const slowLoad = manager.runAction({
    action: "navigate", tab_id: slowTab.tab_id, url: slowSite + "/held", include_snapshot: false,
  });
  const userAction = (payload) => manager.runAction(payload, { fromUser: true });
  try {
    await until(() => releasePage, "held page request");
    // This click belongs to the loading tab even if it executes after the user switches.
    const zoom = userAction({ action: "set_zoom", zoom_factor: 1.25 });
    const select = (tab_id) => userAction({ action: "switch_tab", tab_id });
    const firstSwitch = select(formParentTabId);
    await until(() => manager.getStatus().active_tab_id === formParentTabId,
      "manual switch while navigation response is held", 2000);
    await firstSwitch;
    assert.ok(host.contentView.children.some((view) => view.webContents === formParent));
    await select(slowTab.tab_id);
    await select(formParentTabId);
    const fresh = await userAction({ action: "open_tab", url: "about:blank" });
    assert.equal(manager.getStatus().active_tab_id, fresh.tab_id);
    await userAction({ action: "close_tab", tab_id: fresh.tab_id });
    await select(formParentTabId);
    assert.equal(manager.getStatus().ai_action, "navigate");
    assert.ok(manager.getStatus().tabs.find((tab) => tab.id === slowTab.tab_id).loading);
    releasePage();
    releasePage = null;
    await Promise.all([slowLoad, zoom]);
    const status = manager.getStatus();
    assert.equal(status.active_tab_id, formParentTabId);
    assert.equal(status.tabs.find((tab) => tab.id === slowTab.tab_id).zoom_factor, 1.25);
    assert.equal(status.tabs.find((tab) => tab.id === formParentTabId).zoom_factor, 1);
    assert.ok(host.contentView.children.some((view) => view.webContents === formParent));
  } finally {
    releasePage?.();
    await slowLoad;
  }
  check("tab strip switches, opens and closes during an outstanding navigation; queued controls retain their tab");
  // A slow destination must not be reported as a successful visit to the
  // previous page. The retry belongs to exactly one tab and navigation.
  let attempts = 0;
  const stalled = await serve((req, res) => {
    if (req.url === "/target?marker=private" && ++attempts === 1) return;
    res.end("<title>Recovered</title>");
  });
  const heldId = slowTab.tab_id;
  const stalledTab = () => manager.getStatus().tabs.find(t => t.id === heldId);
  await assert.rejects(manager.runAction({
    action: "navigate", tab_id: heldId, url: stalled + "/target?marker=private",
    timeout_ms: 1000, include_snapshot: false,
  }), { message: "Navigation timed out" });
  await until(() => !stalledTab().loading, "stop after navigation timeout");
  assert.equal(stalledTab().navigation_error, "timeout");
  assert.equal(stalledTab().retry_host, new URL(stalled).host);
  assert.equal(stalledTab().can_retry_stopped, true);
  assert.equal(manager.getStatus().active_tab_id, formParentTabId);
  const retry = { action: "reload", tab_id: heldId, retry_stopped: true, navigation_id: stalledTab().navigation_id };
  const repeats = await Promise.all([userAction(retry), userAction(retry)]);
  assert.equal(repeats.filter(r => r.ok).length, 1);
  assert.equal(repeats.filter(r => r.cancelled).length, 1);
  assert.equal(attempts, 2);
  assert.equal(stalledTab().url, stalled + "/target?marker=private");
  assert.equal(stalledTab().navigation_error, null);
  const openTab = await userAction({ action: "open_tab", url: slowSite + "/before-close" });
  const closingGuest = webContents.getAllWebContents().find(wc => wc.getURL() === slowSite + "/before-close");
  closingGuest.once("did-finish-load", () => { void userAction({ action: "close_tab", tab_id: openTab.tab_id }); });
  const interrupted = await userAction({ action: "navigate", tab_id: openTab.tab_id, url: slowSite + "/closing" });
  assert.equal(interrupted.cancelled, true);
  assert.equal(interrupted.ok, false);
  check("navigation failure stays local, retries once, and closing a settling tab cancels its pending result");
  const showGroup = (project_id, owner = "dock") => manager.setViewport({
    visible: true, owner, project_id, x: 10, y: 80, width: 640, height: 400,
  });
  const openInChat = (chat, page) => manager.runAction({
    action: "open_tab", _chat_id: chat, url: slowSite + page,
  });
  const a1 = await openInChat("a1", "/a1");
  const a2 = await openInChat("a2", "/a2");
  showGroup("project-a");
  const b1 = await openInChat("b1", "/b1");
  const loose = await openInChat("top", "/loose");
  const guestAt = url => webContents.getAllWebContents().find(wc => wc.getURL() === slowSite + url);
  const attached = wc => host.contentView.children.some(view => view.webContents === wc);
  assert.equal(manager.getStatus().active_tab_id, a2.tab_id);
  assert.ok(attached(guestAt("/a2")));
  assert.equal(attached(guestAt("/b1")), false);
  assert.deepEqual(manager.getStatus().tabs.filter(t => t.project_id === "project-a").map(t => t.id), [a1.tab_id, a2.tab_id]);
  assert.equal(showGroup(null).active_tab_id, loose.tab_id);
  assert.equal(showGroup("project-b", "page").active_tab_id, b1.tab_id);
  assert.ok(attached(guestAt("/b1")));
  showGroup("project-a");
  await js(guestAt("/a2"), `window.open(${JSON.stringify(slowSite + "/child")}, "_blank");true`);
  const childTab = await until(() => manager.getStatus().tabs.find(t => t.url === slowSite + "/child"), "grouped native child");
  assert.equal(childTab.project_id, "project-a");
  assert.equal(manager.getStatus().active_tab_id, childTab.id);
  await userAction({ action: "close_tab", tab_id: childTab.id });
  assert.equal(manager.getStatus().active_tab_id, a2.tab_id);
  assert.equal(showGroup("empty-project").active_tab_id, null);
  assert.equal(attached(guestAt("/a2")), false);
  const typed = await userAction({ action: "navigate", url: slowSite + "/typed", project_id: "empty-project", include_snapshot: false });
  assert.equal(manager.getStatus().tabs.find(t => t.id === typed.tab_id).project_id, "empty-project");
  await userAction({ action: "close_tab", tab_id: typed.tab_id });
  assert.equal(manager.getStatus().active_tab_id, null);
  assert.ok(manager.getStatus().tabs.some(t => t.id === b1.tab_id));
  assert.equal(showGroup("project-a").active_tab_id, a2.tab_id);
  check("project-scoped native views, concurrent chats, unassigned tabs, popup inheritance and empty group navigation");
  fs.writeFileSync(output, JSON.stringify({ ok: true, electron: process.versions.electron, checks }, null, 2));
}).catch((error) => {
  fs.writeFileSync(output, JSON.stringify({ ok: false, checks, error: error.stack }, null, 2));
  process.exitCode = 1;
}).finally(async () => {
  if (manager) await manager.shutdown();
  for (const server of servers) server.close();
  if (host && !host.isDestroyed()) host.destroy();
  app.exit(process.exitCode || 0);
});
