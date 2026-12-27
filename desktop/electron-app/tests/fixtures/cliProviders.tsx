import React from "react";
import { createRoot } from "react-dom/client";
import { CliWorkersPanel } from "../../src/components/pages/CliWorkersPanel";
import { ExternalModelControls } from "../../src/components/ExternalModelControls";
import "../../src/styles/tokens.css";
import "../../src/styles/base.css";
import "../../src/styles/modals.css";
import "../../src/styles/pages.css";
import "../../src/styles/settings.css";

// All traffic goes through the fixture bridge. No CLI or upstream service runs.
const errors: string[] = [];
const actions: string[] = [];
const discovery: string[] = [];
const workers = [
  ["codex", "cli"], ["claude", "auto"], ["gemini", "cli"],
  ["codex", "acp"], ["custom", "cli"], ["claude-desktop", "desktop"],
].map(([kind, protocol]) => ({
  id: kind + "-" + protocol, kind, protocol, command: kind, name: kind, enabled: true,
  args_json: "[]", env_json: "{}", updated_at: 9, model: "original",
}));
const services = ["alpha", "beta"].map(id => ({
  id, name: id.toUpperCase(), url: "https://" + id + ".invalid", encrypted_key: true,
}));
const saved = services.map(s => ({
  service_id: s.id, service_name: s.name, model: s.id + "-model", effort: "high",
  extras: { model_context_window: 272000 },
}));
let current: typeof saved[number] | null = saved[0];
let updated = 21;
const fakeKey = "TEST_ONLY_API_KEY";
let onEvent: ((event: { kind: string, data: { id: string } }) => void) | undefined;
let catalogModel = "first-model";
const check = (ok: unknown, reason: string) => { if (!ok) throw Error(reason); };
window.subwake = {
  onV1Event(callback) {
    onEvent = callback;
    return () => { onEvent = undefined; };
  },
  async v1Request(method, path, body) {
    if (method === "GET" && path === "/acp-workers/codex-cli/models") {
      return {
        items: [{ id: catalogModel, label: catalogModel, efforts: ["medium", "persistent"], default_effort: "persistent" }],
        supported: true, custom: true, default_model: catalogModel, source: "configured",
      };
    }
    if (method === "GET" && path === "/acp-workers") return {
      items: workers, detected: [], cli_profiles: current ? { "codex-cli": current } : {},
    };
    if (method === "GET" && path === "/models") return { models: [] };
    if (method === "GET" && path === "/model-services") return { services: [...services] };
    if (method === "POST" && path === "/model-services") {
      check(body.name === "New" && body.url === "http://new.invalid" &&
        body.allow_insecure_http && body.api_key === fakeKey, "missing provider consent or key");
      const provider = { id: "new", name: body.name, url: body.url, encrypted_key: true };
      services.push(provider);
      return provider;
    }
    if (method === "GET" && path.startsWith("/model-services/alpha/discover?wire=")) {
      discovery.push(path.split("=")[1]);
      return { service_id: "alpha", models: [{ id: "sample", registered_model_ids: [] }], truncated: false };
    }
    const cli = /^\/acp-workers\/(codex-cli|claude-auto|gemini-cli)\/config$/.exec(path)?.[1];
    if (!cli) throw Error("Unexpected route " + method + " " + path);
    const config = () => structuredClone(cli === "codex-cli"
      ? { profiles: saved, active: current, updated_at: updated, file_name: "config.toml", content: "" }
      : { profiles: [], active: null, updated_at: 1, file_name: "settings.json", content: "" });
    if (method === "GET") return config();
    check(!JSON.stringify(body).includes(fakeKey), "service key leaked into CLI profile");
    if (method === "POST" && cli === "gemini-cli" && body.action === "preview") {
      check(body.profile?.service_id === "new" && body.profile?.model === "manual-id", "manual provider missing");
      return { ...config(), content: JSON.stringify({ model: { name: body.profile.model } }) };
    }
    check(method === "POST" && cli === "codex-cli", "unexpected worker change");
    check(body.expected_updated_at === updated, "configuration revision lost");
    const { action, profile } = body;
    if (action === "preview") return { ...config(), content: 'model = "' + profile.model + '"' };
    if (action === "parse") {
      if (body.content === "invalid") throw Error("Invalid native config");
      check(body.content === 'model = "edited-model"', "native edit lost");
      return { ...config(), draft: { ...profile, model: "edited-model" }, content: body.content };
    }
    actions.push(action);
    if (action === "restore") {
      current = null;
      updated++;
      return config();
    }
    if (action === "remove") {
      check(!current && profile.service_id === "beta", "wrong removal target");
      saved.splice(1, 1);
      updated++;
      return config();
    }
    check(profile.service_id === "beta" && profile.model === "edited-model"
      && profile.effort === "high" && profile.extras?.model_context_window === 272000,
      "provider, model, effort or extras lost");
    if (action === "test") return { ...config(), ok: true, elapsed_ms: 14 };
    check(action === "apply", "unexpected config action");
    current = saved[1] = { ...profile, service_name: "BETA" };
    updated++;
    return config();
  },
};

const root = document.getElementById("root")!;
root.style.width = "420px";
createRoot(root).render(<CliWorkersPanel onNotify={(msg, tone) => { if (tone === "error") errors.push(msg); }} />);

async function wait<T>(read: () => T, label: string) {
  for (let i = 0; i < 140; ++i) {
    const result = read();
    if (result) return result;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  throw Error("Missing " + label + ". " + errors.join(", ") + " " +
    document.querySelector(".cy-cli-profile [role=alert]")?.textContent);
}

const button = (q: string) => document.querySelector<HTMLButtonElement>(q);
const click = async (q: string) => {
  const item = await wait(() => {
    const el = button(q);
    return el && !el.disabled && el;
  }, q);
  item.click();
};
const toggle = (id: string) => 'button[data-cli-config="' + id + '"]';
const service = (id: string) => '.cy-cli-profile button[data-service-id="' + id + '"]';
const act = (name: string) => '.cy-cli-profile button[data-action="' + name + '"]';
const input = (name: string) => document.querySelector<HTMLInputElement>('input[name="cli-' + name + '"]');
function change(field: HTMLInputElement | HTMLTextAreaElement, text: string) {
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")!.set!.call(field, text);
  field.dispatchEvent(new Event("input", { bubbles: true }));
}

window.result = (async () => {
  const codex = toggle("codex-cli");
  await wait(() => button(codex)?.textContent?.includes("ALPHA"), "active profile");
  check(document.querySelectorAll("[data-cli-config]").length === 3, "editor exposed on unsupported workers");
  await click(codex);
  await click(service("beta"));
  await wait(() => input("model")?.value === "beta-model", "saved provider model");
  const editor = document.querySelector(".cy-cli-profile")!;
  check(editor.querySelector<HTMLInputElement>('input[name="model_context_window"]')?.value === "272000", "Codex context missing");
  check(editor.scrollWidth <= editor.clientWidth + 1, "narrow editor overflow");
  await click(act("preview"));
  const native = await wait(() => document.querySelector<HTMLTextAreaElement>('textarea[name="cli-content"]'), "native editor");
  check(native.value.includes("beta-model"), "preview used the wrong provider");
  change(native, "invalid");
  await click(act("apply"));
  await wait(() => editor.querySelector("[role=alert]")?.textContent?.includes("Invalid native config"), "parse error");
  check(native.value === "invalid" && !actions.length, "invalid config was lost or applied");
  change(native, 'model = "edited-model"');
  await click(act("parse"));
  await wait(() => input("model")?.value === "edited-model", "parsed model");
  await click(act("test"));
  await wait(() => actions.includes("test"), "test action");
  check(current.service_id === "alpha", "test changed the active service");
  await click(act("apply"));
  await wait(() => button(codex)?.textContent?.includes("edited-model"), "updated card");
  await click(act("restore"));
  await wait(() => !current && !button(codex)?.textContent?.includes("edited-model"), "restore");
  await click(service("beta"));
  await click(act("remove"));
  await wait(() => button(act("confirm-remove")), "confirm profile removal");
  check(saved.length === 2, "removed profile without confirmation");
  await click(act("confirm-remove"));
  await wait(() => input("model")?.value === "alpha-model", "previous profile retained");
  check(!!button(service("beta")), "removing a profile removed the shared service");
  await click(codex);

  for (const id of ["claude-auto", "gemini-cli"]) {
    await click(toggle(id));
    await click(service("alpha"));
    await click(act("discover"));
    await wait(() => discovery.length === (id === "claude-auto" ? 1 : 2), "native model discovery");
    await wait(() => input("model")?.value === "sample", "single discovered model selected");
    check(id === "claude-auto" ? document.querySelectorAll('input[name^="ANTHROPIC_DEFAULT_"]').length === 3
      : !!document.querySelector('input[name="maxSessionTurns"]'), "missing CLI options");
    if (id === "claude-auto") await click(toggle(id));
  }

  await click(act("new-service"));
  await wait(() => input("service-name"), "create service");
  change(input("service-name")!, "New");
  change(input("service-url")!, "http://new.invalid");
  change(document.querySelector<HTMLInputElement>('.cy-cli-profile input[type=password]')!, fakeKey);
  const consent = await wait(() => document.querySelector<HTMLInputElement>(".cy-cli-profile .cy-service-http-consent input"), "HTTP warning");
  check(button(act("create"))?.disabled, "unencrypted HTTP was not gated");
  consent.click();
  await click(act("create"));
  await wait(() => button(service("new")), "saved provider");
  await click(service("new"));
  change(await wait(() => input("model"), "manual model"), "manual-id");
  await click(act("preview"));
  const gemini = await wait(() => document.querySelector<HTMLTextAreaElement>('textarea[name="cli-content"]'), "Gemini editor");
  check(gemini.value.includes("manual-id") && !gemini.value.includes(fakeKey) &&
    !root.textContent?.includes(fakeKey), "unsafe or stale Gemini configuration");

  const draft = document.body.appendChild(document.createElement("div"));
  const edits: unknown[] = [];
  createRoot(draft).render(<ExternalModelControls worker={workers[0]} workerId="codex-cli" settings={{}}
    disabled={false} open={null} onToggle={() => {}} onChange={patch => edits.push(patch)} />);
  await wait(() => draft.textContent?.includes("first-model"), "provider default model");
  check(draft.querySelector(".cy-persistent-toggle")?.getAttribute("aria-pressed") === "true", "ignored inherited effort");
  catalogModel = "new-provider-model";
  onEvent?.({ kind: "acp_workers.changed", data: { id: "codex-cli" } });
  await wait(() => draft.textContent?.includes(catalogModel), "updated provider default model");
  check(!edits.length, "provider refresh mutated the draft");
  await click(".cy-persistent-toggle");
  check((edits[0] as { acp_effort?: string })?.acp_effort === "medium", "cannot disable inherited persistent mode");
  return { errors, actions, discovery };
})();
