import React from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { ModelsModal } from "../../src/components/ModelsModal";
import { SettingsPage } from "../../src/components/pages/SettingsPage";
import { I18nProvider } from "../../src/i18n";

const errors = [], writes = [], pending = [];
window.addEventListener("error", e => errors.push(e.message));
const capabilities = { features: ["model_services"] };
const model = id => ({ id, spec: {
  model: id, name: id, url: "https://example.invalid", wire: "responses", context_tokens: 2048, efforts: [],
} });
const initial = [model("A"), model("B")];
let prompts = { developer_mode: true, revision: 1, enabled: true, layer: "developer", content: "saved", presets: [] };
let emit, releaseSave, savedPrompt, promptReads = 0, configReads = 0;
window.subwake = {
  onV1Event(handler) { emit = handler; return () => { emit = null; }; },
  getDesktopPreferences: async () => ({}),
  readCodexConfig: async () => {
    configReads++;
    return { path: "", exists: true, content: "# original", revision: "fixture" };
  },
  async v1Request(method, path, body) {
    if (method === "PUT") {
      writes.push(path);
      if (path === "/models/B" && body.spec.model === "B") return new Promise(resolve => {
        releaseSave = () => resolve(model("B"));
      });
      if (path === "/developer-mode") {
        prompts = { ...prompts, developer_mode: body.enabled, revision: prompts.revision + 1 };
        return { settings: prompts };
      }
      if (path === "/prompt-injection") {
        savedPrompt = body;
        prompts = { ...body, revision: prompts.revision + 1 };
        return { settings: prompts };
      }
      throw Error("Unexpected model save");
    }
    if (path === "/prompt-injection") {
      promptReads++;
      return { settings: prompts };
    }
    if (path === "/models") pending.push(Promise.withResolvers());
    if (path === "/models" || path === "/model-services" || path === "/summary-settings") {
      const reply = await pending.at(-1).promise;
      if (path === "/models") return { models: reply.models };
      if (path === "/model-services") return { services: [
        { id: "example", url: "https://example.invalid", name: reply.service },
      ] };
      return { automatic: reply.automatic, model_id: null };
    }
    return {};
  },
};

const root = createRoot(document.querySelector("#root"));
const render = element => flushSync(() => root.render(<I18nProvider>{element}</I18nProvider>));
const find = selector => document.querySelector(selector);
const tick = () => new Promise(resolve => setTimeout(resolve, 20));
async function wait(check, label) {
  for (let i = 0; i < 100; i++) {
    if (check()) return;
    if (errors.length) break;
    await tick();
  }
  throw Error(label + " " + errors.join(", "));
}
const showModal = id => render(<ModelsModal open={!!id} initialEditModelId={id}
  v1Capabilities={capabilities} v1Models={initial} onRefreshConnections={async () => {}}
  onToast={() => {}} onClose={() => errors.push("Old save closed new editor")} />);
const modalModel = () => find('.is-focused-form input[type="text"]')?.value;
const settings = props => render(<SettingsPage v1Capabilities={capabilities} projects={[]} themePref="light"
  desktopUpdate={{ phase: "idle", enabled: true, channel: "stable", currentVersion: "0.4.1" }}
  onOpenHarnessImport={() => {}} onToggleUi3dMode={() => {}}
  globalPermissions={{ permissions: { write: "ask", shell: "ask", mcp: "ask" }, full_access: false }}
  onChangeGlobalPermissions={() => {}}
  chatAppearance={{ chatStyle: "minimal", accentColor: null }} v1PromptInjectionSettings={prompts}
  onPromptInjectionSettingsSaved={updated => { prompts = updated; settings(props); }} {...props} />);
const modelName = () => find(".cy-custom-model-list .cy-custom-model-name")?.textContent;
const serviceName = () => find(".cy-service-list .cy-custom-model-name")?.textContent;
const automatic = () => find(".cy-summary-auto-row button")?.getAttribute("aria-checked");

const tab = section => find('button[role="tab"][data-section="' + section + '"]');
const selected = section => tab(section)?.getAttribute("aria-selected") === "true";
async function openSection(section) {
  if (!tab(section)) throw Error("Missing section " + section);
  tab(section).click();
  await wait(() => selected(section), "Open " + section);
}
async function checkCatalog(expectedModel, expectedService, expectedAutomatic) {
  await openSection("models");
  await wait(() => modelName() === expectedModel, "Model " + expectedModel);
  if (serviceName() || automatic()) throw Error("Mixed model sections");
  await openSection("services");
  await wait(() => serviceName() === expectedService, "Service " + expectedService);
  await openSection("modelDefaults");
  if (automatic() !== expectedAutomatic) throw Error("Unexpected summary setting");
}
async function checkSections() {
  for (const [section, anchors] of Object.entries({
    subscription: ["subscription"], general: ["language", "notification", "tray"],
    appearance: ["theme", "accent", "scale"], chat: ["chat-style", "density", "coordinator"],
    motion: ["room", "smooth", "snow"], shortcuts: ["shortcuts"], imports: ["imports"],
    developer: ["developer"], updates: ["updates"], permissions: ["supervision"],
  })) {
    await openSection(section);
    const actual = Array.from(document.querySelectorAll("main [data-setting]"), node => node.dataset.setting);
    if (actual.sort().join() !== anchors.sort().join()) throw Error(section + " includes " + actual);
  }
  await openSection("general");
  if (configReads) throw Error("Opened Codex configuration outside its page");
  await openSection("config");
  if (find('[data-setting="supervision"]')) throw Error("Mixed global and Codex permissions");
  find(".cy-card-collapse-trigger").click();
  const config = () => find(".cy-raw-config-textarea");
  await wait(() => config()?.value === "# original" && !config().disabled, "Read fixture config");
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(config(), "# draft");
  config().dispatchEvent(new Event("input", { bubbles: true }));
  await wait(() => tab("config").querySelector(".cy-settings-draft-dot"), "Mark Codex draft");
  await openSection("general");
  await openSection("config");
  if (configReads !== 1 || config()?.value !== "# draft") throw Error("Lost unsaved config");
  const box = find(".cy-settings-rail input[data-page-search]");
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(box, "自动更新");
  box.dispatchEvent(new Event("input", { bubbles: true }));
  await wait(() => find('[role="option"][aria-selected="true"]'), "Find updates");
  box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  await wait(() => selected("updates") && document.activeElement?.dataset.setting === "updates", "Focus update controls");
  tab("updates").dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
  await wait(() => selected("projects"), "Navigate to next group");
}

window.result = (async () => {
  showModal("A");
  showModal(null);
  showModal("B");
  pending[1].resolve({ models: initial });
  await wait(() => modalModel() === "B", "Open B");
  pending[0].resolve({ models: initial });
  await tick();
  if (modalModel() !== "B") throw Error("Late A replaced B");
  find(".is-focused-form").dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  await wait(() => releaseSave, "Submit B");
  showModal("A");
  emit({ kind: "model.saved" });
  pending[3].resolve({ models: initial });
  await wait(() => modalModel() === "A", "Newer event must initialize editor");
  pending[2].resolve({ models: [] });
  releaseSave();
  await tick();
  if (modalModel() !== "A") throw Error("Late save disrupted A");

  pending.length = 0;
  settings({});
  await wait(() => pending.length === 1 && emit, "Initial catalog");
  emit({ kind: "model.saved" });
  pending[1].resolve({ models: [model("new")], service: "new service", automatic: false });
  await checkCatalog("new", "new service", "false");
  pending[0].resolve({ models: [model("old")], service: "old service", automatic: true });
  await tick();
  await checkCatalog("new", "new service", "false");
  if (pending.length !== 2) throw Error("Navigating model sections restarted the refresh");
  emit({ kind: "summary.settings" });
  settings({ v1Models: [model("external")], summarySettings: { automatic: true, model_id: null } });
  pending[2].resolve({ models: [model("old")], service: "next service", automatic: false });
  await checkCatalog("external", "next service", "true");
  await checkSections();

  settings({ requestedSection: { section: "prompts", nonce: 1 } });
  const editor = () => find("#cy-pi-global-textarea");
  await wait(() => editor() && !editor().disabled, "Prompt editor");
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(editor(), "unsaved edit");
  editor().dispatchEvent(new Event("input", { bubbles: true }));
  await wait(() => find(".cy-pi-dirty-dot"), "Edited draft");
  settings({ requestedSection: { section: "developer", nonce: 2 } });
  const toggle = () => find('button[role="switch"][aria-labelledby="cy-dev-mode-label"]');
  await wait(toggle, "Developer toggle");
  const devCard = toggle().closest(".cy-page-card");
  if (devCard.querySelector(".cy-page-card-desc, .cy-setting-desc") ||
      !devCard.querySelector("#cy-dev-mode-label")?.textContent.trim()) {
    throw Error("Keep developer mode labelled without explanatory text");
  }
  for (const enabled of ["false", "true"]) {
    toggle().click();
    await wait(() => toggle()?.getAttribute("aria-checked") === enabled && !toggle().disabled, "Toggle " + enabled);
    if (devCard.querySelectorAll("button").length !== 1 || devCard.querySelector("button") !== toggle()) {
      throw Error("Developer mode should only have a switch");
    }
    if (Boolean(tab("prompts")) !== (enabled === "true")) throw Error("Prompt navigation visibility");
  }
  await openSection("prompts");
  const save = () => find(".cy-pi-footer .cy-btn-primary");
  await wait(() => editor()?.offsetWidth && editor().value === "unsaved edit" && !save().disabled, "Restore draft");
  save().click();
  await wait(() => savedPrompt, "Save restored draft");
  return { writes, promptReads, content: savedPrompt.content, revision: savedPrompt.revision, errors };
})();
