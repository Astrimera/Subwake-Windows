"use strict";

const byId = (id) => document.getElementById(id);
const choice = byId("choice");
const apiPage = byId("api-page");
const form = byId("provider");
const saved = byId("saved");
const keyField = byId("key");
const status = byId("status");
const error = byId("error");
const controls = Array.from(document.querySelectorAll("button, input, select"));
let view = 0;

function showMessage(element, text = "") {
  element.textContent = text;
  element.hidden = !text;
}

function errorText(failure) {
  return failure.message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, "");
}

function showApi(enabled) {
  choice.hidden = enabled;
  apiPage.hidden = !enabled;
  showMessage(error);
  showMessage(status);
  view++;
  if (enabled) byId("url").focus();
  else {
    keyField.value = "";
    byId("api").focus();
  }
}

async function enter(selection) {
  showMessage(error);
  showMessage(status, "正在打开工作区…");
  for (const control of controls) control.disabled = true;
  try {
    await window.codeyLogin.start(selection);
    keyField.value = "";
  } catch (failure) {
    showMessage(status);
    showMessage(error, errorText(failure));
    for (const control of controls) control.disabled = false;
  }
}

byId("openai").addEventListener("click", () => enter({ mode: "openai" }));
byId("back").addEventListener("click", () => showApi(false));
byId("api").addEventListener("click", async () => {
  showApi(true);
  byId("saved-panel").hidden = true;
  const current = view;
  try {
    const models = await window.codeyLogin.models();
    if (view !== current) return;
    saved.replaceChildren(...models.map(({ id, name, url }) => new Option(name + " · " + url, id)));
    byId("saved-panel").hidden = models.length === 0;
  } catch (failure) {
    if (view === current) showMessage(error, errorText(failure));
  }
});
byId("use-saved").addEventListener("click", () => enter({ mode: "api", id: saved.value }));
form.addEventListener("submit", (event) => {
  event.preventDefault();
  enter({ mode: "api", draft: Object.fromEntries(new FormData(form)) });
});
