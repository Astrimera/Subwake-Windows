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
let emit, releaseSave, savedPrompt, promptReads = 0;
window.subwake = {
  onV1Event(handler) { emit = handler; return () => { emit = null; }; },
  getDesktopPreferences: async () => ({}),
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
  chatAppearance={{ chatStyle: "minimal", accentColor: null }} v1PromptInjectionSettings={prompts}
  onPromptInjectionSettingsSaved={updated => { prompts = updated; settings(props); }} {...props} />);
const modelName = () => find(".cy-custom-model-list .cy-custom-model-name")?.textContent;
const serviceName = () => find(".cy-service-list .cy-custom-model-name")?.textContent;
const automatic = () => find(".cy-summary-auto-row button")?.getAttribute("aria-checked");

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
  await wait(() => modelName() === "new" && serviceName() === "new service" && automatic() === "false", "Event");
  pending[0].resolve({ models: [model("old")], service: "old service", automatic: true });
  await tick();
  if (modelName() !== "new" || serviceName() !== "new service" || automatic() !== "false") {
    throw Error("Initial snapshot overwrote event");
  }
  emit({ kind: "summary.settings" });
  settings({ v1Models: [model("external")], summarySettings: { automatic: true, model_id: null } });
  pending[2].resolve({ models: [model("old")], service: "next service", automatic: false });
  await wait(() => serviceName() === "next service", "Service refresh");
  if (modelName() !== "external" || automatic() !== "true") throw Error("External data overwritten");

  settings({ requestedSection: { section: "prompts", nonce: 1 } });
  const editor = () => find("#cy-pi-global-textarea");
  await wait(() => editor() && !editor().disabled, "Prompt editor");
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(editor(), "unsaved edit");
  editor().dispatchEvent(new Event("input", { bubbles: true }));
  await wait(() => find(".cy-pi-dirty-dot"), "Edited draft");
  settings({ requestedSection: { section: "general", nonce: 2 } });
  const toggle = () => find('[aria-labelledby="cy-dev-mode-label"]');
  await wait(toggle, "Developer toggle");
  for (const enabled of ["false", "true"]) {
    toggle().click();
    await wait(() => toggle()?.getAttribute("aria-checked") === enabled && !toggle().disabled, "Toggle " + enabled);
  }
  find(".cy-pi-dev-controls .cy-btn").click();
  const save = () => find(".cy-pi-footer .cy-btn-primary");
  await wait(() => editor()?.offsetWidth && editor().value === "unsaved edit" && !save().disabled, "Restore draft");
  save().click();
  await wait(() => savedPrompt, "Save restored draft");
  return { writes, promptReads, content: savedPrompt.content, revision: savedPrompt.revision, errors };
})();
