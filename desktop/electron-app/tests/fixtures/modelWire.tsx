import React from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { ModelsModal } from "../../src/components/ModelsModal";
import { SettingsPage } from "../../src/components/pages/SettingsPage";
import { I18nProvider } from "../../src/i18n";

const capabilities = { features: ["model_services"] };
const services = [
  { id: "custom", name: "Custom", url: "https://gateway.invalid/v1" },
  { id: "google", name: "Google", url: "https://generativelanguage.googleapis.com/v1beta" },
];
const actions = [], errors = [];
const original = {
  id: "test", spec: { name: "Test", model: "example", wire: "anthropic",
    url: "https://api.anthropic.com/v1", context_tokens: 2048, efforts: [], image_input: true },
};
const models = [original];
window.addEventListener("error", event => errors.push(event.message));
window.subwake = {
  onV1Event() { return () => {}; },
  getDesktopPreferences: async () => ({}),
  async v1Request(method, path, body) {
    if (body?.spec) {
      const { wire, efforts, url, api_key_env } = body.spec;
      actions.push([method, path, wire, efforts.length, url, api_key_env]);
      return { id: "fixture", spec: body.spec };
    }
    if (path === "/models") return { models };
    if (path === "/model-services") return { services };
    if (path === "/summary-settings") return { automatic: false, model_id: null };
    if (path.includes("/discover")) {
      actions.push(path);
      return { service_id: path.split("/")[2], models: [{ id: "discovered", registered_model_ids: [] }] };
    }
    return {};
  },
};
const root = createRoot(document.querySelector("#root"));
const render = node => flushSync(() => root.render(<I18nProvider>{node}</I18nProvider>));
const find = selector => document.querySelector(selector);
const all = selector => [...document.querySelectorAll(selector)];
const tick = () => new Promise(resolve => setTimeout(resolve, 20));
async function wait(predicate, label) {
  for (let i = 0; i < 120 && !errors.length; ++i) {
    const value = predicate();
    if (value) return value;
    await tick();
  }
  throw Error(label + " " + errors.join(", "));
}
async function choose(trigger, label) {
  await wait(() => trigger && !trigger.disabled, "Enabled " + label);
  trigger.click();
  const choice = await wait(() => all('[role=option]').find(option => option.textContent.trim() === label), label);
  choice.click();
  await wait(() => trigger.textContent.trim() === label, "Selecting " + label);
  await wait(() => !find('[role=option]'), "Closing menu");
}
function setInput(field, value) {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(field, value);
  field.dispatchEvent(new Event("input", { bubbles: true }));
}
// Match the application lifecycle. A recorded request precedes the async
// catalog reload and close, so its controls may still belong to the old form.
let closed = 0;
const show = props => render(<ModelsModal open v1Capabilities={capabilities} v1Models={models}
  onRefreshConnections={async () => {}} onToast={() => {}} onClose={() => { render(null); closed++; }} {...props} />);
const form = () => find(".is-focused-form");
const submit = () => form().dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
const servicesReady = () => all(".cy-discover-wire-select").length === 2;
const discover = index => all(".cy-discover-wire-select")[index].nextElementSibling.click();
const register = async () => (await wait(() => find(".cy-discover-row button"), "Registration")).click();
window.result = (async () => {
  show({ initialEditModelId: "test" });
  await wait(() => form()?.textContent.includes("Anthropic Messages"), "Saved wire not restored");
  if (find(".cy-effort-fieldset") || all(".cy-model-modalities input").length !== 1) throw Error("Unsupported options");
  submit();
  await wait(() => actions.length === 1 && closed === 1, "Edit model");

  show({ initialAdding: true });
  const provider = () => form()?.querySelector("[role=combobox]");
  await wait(provider, "Provider preset");
  await choose(provider(), "Google Gemini");
  const url = () => form().querySelector("input[type=url]");
  const base = services[1].url;
  await wait(() => url()?.value === base && form().textContent.includes("Gemini generateContent"), "Native Gemini preset");
  setInput(url(), "https://other.invalid");
  await wait(() => find(".cy-rebind-checkbox input")?.required, "New host needs explicit confirmation");
  setInput(url(), base);
  await wait(() => !find(".cy-rebind-checkbox"), "Original host");
  setInput(form().querySelector("input[type=text]"), "example");
  await tick();
  submit();
  await wait(() => actions.length === 2 && closed === 2, "Create model");

  show({});
  await wait(servicesReady, "Modal services");
  await choose(all(".cy-discover-wire-select")[0], "Anthropic Messages");
  discover(0);
  await register();
  await wait(() => actions.length === 4, "Modal registration");
  await choose(all(".cy-discover-wire-select")[0], "Gemini generateContent");
  if (find(".cy-discover-row")) throw Error("Reused model list with incompatible wire");

  render(<SettingsPage requestedSection={{ section: "services", nonce: 1 }}
    v1Capabilities={capabilities} projects={[]} themePref="light" v1Models={models}
    desktopUpdate={{ phase: "idle", enabled: true, channel: "stable", currentVersion: "0.4.1" }}
    onOpenHarnessImport={() => {}} onToggleUi3dMode={() => {}}
    globalPermissions={{ permissions: { write: "ask", shell: "ask", mcp: "ask" }, full_access: false }}
    onChangeGlobalPermissions={() => {}} chatAppearance={{ chatStyle: "minimal", accentColor: null }} />);
  await wait(servicesReady, "Settings services");
  discover(1);
  await register();
  await wait(() => actions.length === 6, "Settings registration");
  return { actions, errors };
})();
