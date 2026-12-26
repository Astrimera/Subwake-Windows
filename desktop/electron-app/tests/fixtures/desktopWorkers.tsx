import React from "react";
import { createRoot } from "react-dom/client";
import { CliWorkersPanel } from "../../src/components/pages/CliWorkersPanel";
import { DesktopConnectionPrompt } from "../../src/components/DesktopConnectionPrompt";
import { workApi } from "../../src/lib/responsibilities";
import "../../src/styles/desktop-workers.css";
import "../../src/styles/tokens.css";
import "../../src/styles/base.css";
import "../../src/styles/modals.css";
import "../../src/styles/pages.css";
import "../../src/styles/settings.css";

// Only this fixture's fake IPC bridge is present. No Subwake profile or third-party
// desktop application is involved.
const apps = ["ChatGPT", "Claude", "Antigravity"].map((name, i) => ({
  name: name + " Desktop",
  kind: name.toLowerCase() + "-desktop",
  default_protocol: "desktop",
  available: i !== 1,
  installed: true,
  desktop_config: i === 0 ? "[mcp_servers.subwake]" : JSON.stringify({ mcpServers: { subwake: { command: name } } }),
  desktop_channels: i !== 0 ? [] : [1, 2].map(n => ({
    title: name + " chat " + n, command: "peer:" + i + "-" + n,
  })),
}));
const calls = [];
const items = [];
const launches = [];
const errors = [];
let copied = "";
Object.defineProperty(navigator, "clipboard", { value: { writeText: async value => { copied = value; } } });
let occupied = false;
let failOnce = true;
let previews = 0;
let failLibrary = false;
window.subwake = {
  async v1Request(method, path, body, options) {
    calls.push({ method, path, body });
    if (failLibrary && path.includes("/desktop-sessions/")) throw Error("Library unavailable");
    if (path === "/acp-workers/desktop-sessions/claude-desktop" && method === "GET") return {
      items: [1, 2].map(n => ({
        command: "harness:claude-desktop:00000000-0000-4000-abcd-00000000000" + n +
          ":11111111-0000-4000-abcd-00000000000" + n,
        title: "Same title",
      })),
    };
    if (path === "/acp-workers/worker/run" && method === "POST") {
      if (body.prompt !== "test input" || body.timeout_seconds !== 120 || "project_id" in body ||
          options?.timeout <= 120000 || !options?.timeout) throw Error("Unexpected desktop IPC arguments");
      return { outcome: { protocol_used: "desktop", output_text: "test output" } };
    }
    if (path.endsWith("/desktop-messages")) {
      return {
        messages: previews++ ? [] : [
          { role: "user", text: "Question" },
          { role: "assistant", text: "**plain text** <img src='nope'>" },
        ],
        busy: previews === 1,
        online: apps[0].desktop_channels.some(p => p.command === "peer:0-2"),
      };
    }
    if (path === "/acp-workers/worker/usage" && method === "GET") return {
      name: items[0].name, chats: [], sessions: 0, busy: false, confirmation: "preview",
    };
    if (method === "GET") return {
      items: [...items],
      detected: structuredClone(apps),
      recent_sessions: occupied ? [{
        task_id: "chat:example", worker_id: "worker", chat_id: "example",
        chat_title: "Existing session", worker_name: "ChatGPT Desktop", active: false,
        run_state: "succeeded", updated_at: Date.now(),
      }] : [],
    };
    if (path === "/acp-workers") {
      if (failOnce && body.command.startsWith("peer:")) {
        failOnce = false;
        throw Error("The selected conversation is busy");
      }
      const worker = { id: "worker", ...body, args_json: '["internal"]' };
      items.push(worker);
      return worker;
    }
    if (path.endsWith("/probe")) return { probe: { ok: true, effective_protocol: "desktop" } };
    if (path.endsWith("/probe-all")) return { probes: {} };
    if (path.endsWith("/worker") && method === "PUT") {
      items[0] = { ...items[0], ...body };
      return items[0];
    }
    if (path.endsWith("/sessions/chat%3Aexample") && method === "DELETE") {
      occupied = false;
      return { ok: true };
    }
    if (path.endsWith("/worker?confirmation=preview") && method === "DELETE") {
      items.pop();
      return { ok: true };
    }
    throw Error("Unexpected route " + path);
  },
};

function Fixture() {
  const [page, setPage] = React.useState("home");
  const [target, setTarget] = React.useState(null);
  window.goHome = () => setPage("home");
  return <>
    <DesktopConnectionPrompt active={page === "home"} revision={0}
      onChoose={app => { setTarget(app); setPage("settings"); }} />
    {page === "settings" && <CliWorkersPanel showSearch
      desktopTarget={target} onDesktopTargetHandled={() => setTarget(null)}
      onNotify={(msg, tone) => { if (tone === "error") errors.push(msg); }}
      onStartCliChat={(opts) => { launches.push(opts); }}
      projects={[{ id: "project", label: "Existing workspace", cwd: "C:\\workspace" }]}
    />}
  </>;
}
createRoot(document.getElementById("root")).render(<Fixture />);
const find = (selector, label) => [...document.querySelectorAll(selector)].find(
  node => !label || node.textContent.includes(label)
);
const wait = async (fn, label) => {
  for (let tries = 0; tries < 180; tries++) {
    const value = fn();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  throw Error("Timed out waiting for " + label + ": " + errors.join(", "));
};
const click = async (sel, label) => {
  const node = await wait(() => {
    const elem = find(sel, label);
    return elem && !elem.disabled && elem;
  }, sel + " " + label);
  node.click();
};

window.result = (async () => {
  const card = name => find(".cy-cli-item-card", name);
  const reveal = await wait(() => find(".cy-discovery summary"), "desktop connections");
  if (!reveal.getAttribute("aria-label") || !reveal.getBoundingClientRect().width) throw Error("No desktop discovery control");
  await click(".cy-discovery summary");
  const prompt = await wait(() => find(".cy-discovery[open] .cy-desktop-prompt"), "home prompt");
  if (!find('.cy-desktop-option[data-state="online"]', "已打开")
    || !find('.cy-desktop-option[data-state="open"]', "已打开")
    || !find('.cy-desktop-option[data-state="installed"]', "已安装")) throw Error("Status actions missing");
  for (const button of prompt.querySelectorAll("button")) {
    const rect = button.getBoundingClientRect();
    if (!rect.width || rect.left < 0 || rect.right > innerWidth || rect.bottom > innerHeight
      || !button.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2))) {
      throw Error("Home prompt button inaccessible: " + button.innerText);
    }
  }
  if (calls.some(c => c.path !== "/acp-workers/desktop-status")) throw Error("Heavy scan on prompt load");
  await click(".cy-desktop-option", "Claude");
  await wait(() => find(".cy-harness-library", "Same title"), "application library");
  const connected = () => find(".cy-harness-library[open] [role=status]", "连接成功");
  if (!connected()) throw Error("Missing success in the open dialog");
  await click(".cy-harness-library button[aria-label=刷新]");
  await wait(() => !document.querySelector(".cy-library-threads[aria-busy=true]"), "library refreshed");
  if (connected()) throw Error("Refresh repeated connection success");
  if (items.length !== 1 || items[0].command !== "harness:claude-desktop:app") throw Error("Home did not connect the application");
  if (document.querySelectorAll(".cy-library-threads .cy-harness-item").length !== 2) throw Error("Lost duplicate titles");
  await click(".cy-harness-library button[aria-label=关闭]");
  await wait(() => !find(".cy-harness-library"), "library closed");
  await click(".cy-harness-actions button", "项目与对话");
  await wait(() => find(".cy-harness-library", "Same title"), "application library reopened");
  if (connected()) throw Error("Browsing history repeated connection success");
  await click(".cy-harness-library button[aria-label=关闭]");
  await wait(() => !find(".cy-harness-library"), "reopened library closed");
  if (find("button", "重新绑定") || find("button", "释放占用")) throw Error("App offered single-chat controls");
  await click(".cy-cli-delete-btn");
  await click("dialog.cy-worker-removal .cy-btn-danger");
  await wait(() => !items.length && !find("dialog.cy-worker-removal"), "disconnect application");
  failLibrary = true;
  await click('.cy-cli-item-card:has(.cy-cli-item-name[title="Claude Desktop"]) .cy-harness-actions button', "接入应用");
  await wait(() => find(".cy-harness-library", "Library unavailable"), "library error");
  if (connected()) throw Error("Failed connection reported success");
  await click(".cy-harness-library button[aria-label=关闭]");
  await wait(() => !find(".cy-harness-library"), "failed library closed");
  failLibrary = false;
  await click(".cy-cli-delete-btn");
  await click("dialog.cy-worker-removal .cy-btn-danger");
  await wait(() => !items.length && !find("dialog.cy-worker-removal"), "disconnect failed application");
  card("Claude").querySelector("summary").click();
  card("Claude").querySelector(".cy-harness-legacy > button").click();
  await wait(() => find("[role=dialog]", "等待卡片上线"), "setup hint");
  for (const required of ["JSON", "subwake_connect", "ui/message", "subwake_reply"]) {
    if (!find("[role=dialog]", required)) throw Error("Missing step " + required);
  }
  if (!find("[role=dialog] button[type=submit]").disabled) throw Error("Missing handshake selectable");
  await click("[role=dialog] button", "复制接入配置");
  if (copied !== apps[1].desktop_config) throw Error("JSON configuration not copied");
  await click("[role=dialog] button", "取消");
  card("ChatGPT").querySelector("summary").click();
  await wait(() => card("Claude"), "desktop catalog");
  if (find("button", "一键接入")) throw Error("Desktop apps included in automatic CLI registration");
  card("ChatGPT").querySelector(".cy-desktop-config button").click();
  if (copied !== apps[0].desktop_config) throw Error("TOML configuration not copied");
  card("ChatGPT").querySelector(".cy-harness-legacy > button").click();
  await wait(() => find('[role=dialog]'), "bind dialog");
  if (!find('[role=dialog] button[type=submit]').disabled) throw Error("Implicit peer selection");
  if (find("#cy-cli-command-input")) throw Error("Unexpected command field");
  await click("[role=dialog] [role=combobox]");
  await click("[role=option]", "ChatGPT chat 2");
  await wait(() => find("[role=dialog] input")?.value === "ChatGPT Desktop · ChatGPT chat 2", "peer in suggested name");
  await click("[role=dialog] button[type=submit]");
  await wait(() => find('[role=dialog] [role=alert]', "conversation is busy"), "inline bind error");
  await click("[role=dialog] button[type=submit]");
  if (await workApi.sendDesktopMessage("worker", "test input", 120) !== "test output") {
    throw Error("Direct desktop reply was lost");
  }
  await click("button", "查看桌面消息");
  await wait(() => find("dialog", "等待目标助手回复"), "message status");
  if (!find("dialog", "连接后经通道收发") || !find("dialog", "**plain text** <img") || find("dialog img")) {
    throw Error("Preview must render plain text and statuses");
  }
  await click("dialog button", "刷新");
  await wait(() => find("dialog", "暂无收发记录"), "empty preview");
  await click("dialog button[aria-label=关闭]");
  card("ChatGPT").querySelector(".cy-harness-legacy > button").click();
  await wait(() => find("[role=dialog] input")?.value === "ChatGPT Desktop", "distinct binding name");
  await click("[role=dialog] [role=combobox]");
  await wait(() => find("[role=option]", "ChatGPT chat 1"), "available channel");
  if (find("[role=option]", "ChatGPT chat 2")) throw Error("Duplicate binding offered");
  await click("[role=option]", "ChatGPT chat 1");
  await wait(() => find("[role=dialog] input")?.value === "ChatGPT Desktop · ChatGPT chat 1", "second unique peer name");
  await click("[role=dialog] button", "取消");
  await click("button", "直接对话");
  await click("button", "发起任务");
  await wait(() => find("#cy-cli-launch-title"), "desktop launch form");
  if (find("#cy-cli-launch-project") || find("[role=dialog]")) throw Error("Launch should use a dedicated page without CLI-only controls");
  await click(".cy-external-draft button[type=submit]");
  await click("button", "重新绑定");
  await wait(() => find("[role=dialog]", "即使选择同一通道"), "rebind warning");
  if (document.body.innerText.includes("peer:0-")) throw Error("Opaque identifiers leaked into the UI");
  await click("[role=dialog] button[type=submit]");
  await wait(() => !find("[role=dialog]"), "rebind");
  occupied = true;
  await click("button[aria-label=刷新连接状态]");
  await wait(() => find(".cy-cli-last-sess-row", "Existing session"), "bound session");
  if (find("button", "直接对话")) throw Error("A reserved channel can start another chat");
  await click(".cy-cli-last-sess-row button", "释放占用");
  await wait(() => find("button", "直接对话"), "releasing channel");
  await click("button", "停用");
  await click("button", "启用");
  apps[0].desktop_channels.pop();
  await click("button", "刷新会话");
  await wait(() => find(".cy-cli-cmd-pill", "卡片离线"), "missing peer");
  if (find("button", "直接对话")) throw Error("An offline session can still start a chat");
  await click("button", "查看桌面消息");
  await wait(() => find("dialog", "卡片离线"), "offline preview");
  await click("dialog button[aria-label=关闭]");
  await click("button[aria-label=移除会话绑定]");
  await wait(() => find("dialog.cy-worker-removal .cy-btn-danger"), "review binding");
  if (!items.length) throw Error("Binding removed without confirmation");
  await click("dialog.cy-worker-removal .cy-btn-danger");
  await wait(() => !items.length, "remove binding");
  window.goHome();
  await click(".cy-desktop-prompt .cy-btn-icon");
  await wait(() => !find(".cy-desktop-prompt"), "dismiss");
  if (sessionStorage.getItem("subwake.desktop-prompt.dismissed").includes("peer:")) {
    throw Error("Dismissal persisted a peer id");
  }
  return { calls, launches, errors };
})();
