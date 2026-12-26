import React from "react";
import { createRoot } from "react-dom/client";
import { App } from "../../src/App";
import { ExtensionUsageDialog } from "../../src/components/ExtensionUsageDialog";
import { I18nProvider } from "../../src/i18n";
import { defaultV1ChatSettings } from "../../src/lib/v1Adapters";

// No preload or backend. The fixture runs in a fresh, hidden Electron profile.
const errors = [];
window.addEventListener("error", event => errors.push(event.message));
window.addEventListener("unhandledrejection", event => errors.push(String(event.reason)));
const projects = ["Alpha", "Beta"].map(id => ({ id, title: id, root: "C:/" + id }));
const chats = ["A", "B", "CLI"].map(id => ({
  id, title: id, mode: id === "CLI" ? "workspace" : "quick", kind: "standalone",
  settings: { ...defaultV1ChatSettings(), acp_worker_id: id === "CLI" ? "worker" : null },
  pinned: false, created_at: 1000, updated_at: 2000, read_seq: 0, unread: 0,
}));
const context = id => ({ instructions: [], skills: [{ id: "one", name: id + "-skill" }], skipped: [] });
let finishArchive, finishContext;
window.subwake = new Proxy({
  ensureBackend: async () => ({ ok: true }),
  v1StreamStart: async () => ({ ok: true, cursor: 0 }),
  v1Capabilities: async () => ({ features: ["quick_chat", "project_goals"] }),
  v1Request: async (method, path, body) => {
    if (path === "/state") return { projects, chats, cursor: 0 };
    if (path === "/projects") return { projects };
    if (path === "/project-goals") return { enabled: true, goals: [] };
    if (path === "/acp-workers") return {
      items: [{ id: "worker", kind: "codex", name: "Runner", protocol: "cli", enabled: true }],
      recent_sessions: [{ worker_id: "worker", external_session_id: "linked", chat_id: "CLI" }],
    };
    if (path === "/acp-workers/worker/cli-sessions") return { items: [
      { command: "linked", title: "CLI" }, { command: "other", title: "Other remote" },
    ] };
    if (path === "/projects/Alpha/context") return context("Alpha");
    if (path === "/projects/Beta/context") return new Promise(resolve => {
      finishContext = () => resolve(context("Beta"));
    });
    if (path === "/chats/A" && method === "PATCH" && body.archived) return new Promise(resolve => {
      finishArchive = () => { chats[0].archived = true; resolve(chats[0]); };
    });
    if (path.startsWith("/chats?")) return { chats: chats.filter(c => !c.archived) };
    if (path.startsWith("/chats/")) {
      const chat = chats.find(c => path === "/chats/" + c.id);
      if (chat) {
        if (method === "PATCH") Object.assign(chat, body);
        return chat;
      }
    }
    return { items: [], messages: [], inputs: [], runs: [], files: [], tasks: [], roles: [], skills: [] };
  },
}, {
  get(target, name) { return target[name] ?? (name.startsWith("on") ? () => () => {} : async () => undefined); },
});

const tick = () => new Promise(resolve => setTimeout(resolve, 20));
const find = selector => document.querySelector(selector);
const wait = async (test, label) => {
  for (let i = 0; i < 120; i++) {
    const value = test();
    if (value) return value;
    await tick();
  }
  throw Error("Missing " + label + " " + errors.join(" "));
};
const click = async selector => (await wait(() => find(selector), selector)).click();
const shortcut = key => document.activeElement.dispatchEvent(
  new KeyboardEvent("keydown", { key, ctrlKey: true, bubbles: true, cancelable: true })
);
const page = () => localStorage.getItem("subwake-active-page");
const selected = () => localStorage.getItem("subwake-quick-session");
const target = () => JSON.parse(localStorage.getItem("subwake-quick-target") || "{}");

localStorage.setItem("subwake-active-page", "quick");
createRoot(document.getElementById("root")).render(<I18nProvider><App /></I18nProvider>);
window.result = (async () => {
  await click('[data-chat-id="A"] .cy-quick-open');
  await wait(() => selected() === "A", "initial selection");
  await click('[data-chat-id="A"] .cy-quick-archive');
  await wait(() => finishArchive, "pending archive");
  await click('[data-chat-id="B"] .cy-quick-open');
  await wait(() => selected() === "B", "new selection");
  finishArchive();
  await tick();
  if (selected() !== "B") throw Error("Late archive cleared the current selection");

  await click(".cy-quick-sb .cy-search-filter");
  await click(".cy-quick-sb-select");
  await click('[data-option-index="2"]');
  await wait(() => find(".cy-quick-sb-select").textContent === "Alpha", "project filter");
  await click(".cy-quick-sb-archive-btn");
  await wait(() => find(".cy-quick-sb-archive-btn.is-active"), "archive filter");
  shortcut("n");
  await wait(() => selected() === "new" && target().projectId === "Alpha", "project draft");
  await wait(() => !find(".cy-quick-sb-filters") && find('[data-chat-id="B"]'), "cleared filters");
  await click('[data-chat-id="B"] .cy-quick-open');
  await wait(() => selected() === "B", "reselected B");
  await click('[data-chat-id="B"] .cy-quick-archive');
  await wait(() => selected() === "new", "archive of current chat");

  shortcut("1");
  await wait(() => page() === "subwake", "workspace");
  await click(".cy-sidebar .cy-host-toggle");
  await click(".cy-sidebar .cy-host .cy-sb-pin");
  const pinned = await wait(() => find('.cy-sb-pin[aria-pressed="true"]'), "CLI pin");
  if (pinned.closest(".cy-host") || pinned.closest(".cy-sb-row").textContent !== "CLI")
    throw Error("CLI pin still grouped under its worker");
  await wait(() => find(".cy-sidebar .cy-host-session"), "unlinked host chat");
  const hostRows = [...document.querySelectorAll(".cy-sidebar .cy-host-session")];
  if (hostRows.length !== 1 || hostRows[0].textContent !== "Other remote") throw Error("Duplicate host row");
  await click(".cy-goal-launch");
  await wait(() => find("dialog.cy-goals:modal"), "goals");
  if (!shortcut(",") || !shortcut("2")) throw Error("Dialog leaked global shortcuts");
  await tick();
  if (page() !== "subwake") throw Error("Navigated under a dialog");
  await click(".cy-goals .cy-modal-header button");
  await wait(() => !find("dialog:modal"), "closed goals");

  // Mounted independently to cover a dialog that is absent from App state.
  const usage = createRoot(document.body.appendChild(document.createElement("div")));
  usage.render(<I18nProvider><ExtensionUsageDialog usage={{ name: "Example", references: [] }}
    onClose={() => usage.unmount()} onOpen={() => {}} /></I18nProvider>);
  await wait(() => find("dialog.cy-usage-dialog:modal"), "extension usage");
  if (!shortcut(",") || !shortcut("k") || !shortcut("f")) throw Error("Independent modal leaked shortcuts");
  await click(".cy-usage-dialog .cy-modal-header button");
  await wait(() => !find("dialog:modal"), "closed usage");
  shortcut("k");
  await wait(() => find(".cy-cmd-backdrop:modal"), "command palette");
  shortcut("k");
  await wait(() => !find("dialog:modal"), "command palette shortcut toggles it closed");

  shortcut("3");
  await wait(() => find(".cy-card-item-title")?.textContent === "Alpha-skill", "first skill");
  await click(".cy-v1-context-bar .cy-roots-toggle");
  await click("#cy-skill-project-select");
  await click('[data-option-index="1"]');
  await wait(() => finishContext, "pending Beta context");
  if (find(".cy-skill-cta-row") || find(".cy-card-item-title")) throw Error("Previous skills still actionable");
  finishContext();
  await wait(() => find(".cy-card-item-title")?.textContent === "Beta-skill", "next skill");
  await click(".cy-skill-cta-row .cy-btn-primary");
  await wait(() => page() === "quick" && target().projectId === "Beta", "skill owner");
  return { passed: true, errors };
})();
