"use strict";
const { contextBridge, ipcRenderer, webUtils } = require("electron");
let filesListener = null;

window.addEventListener("dragover", (event) => event.preventDefault());
window.addEventListener("drop", (event) => {
  event.preventDefault();
  const files = Array.from(event.dataTransfer.files, (file) => {
    try {
      return webUtils.getPathForFile(file);
    } catch {
      return "";
    }
  }).filter(Boolean);
  if (filesListener) filesListener(files);
});

contextBridge.exposeInMainWorld("stealth", Object.freeze({
  submit: (text, files) => ipcRenderer.invoke("stealth:submit", { text, files }),
  copy: (text) => ipcRenderer.invoke("stealth:copy", text),
  onFiles: (callback) => {
    filesListener = callback;
  },
  hover: (value) => ipcRenderer.send("stealth:hover", value),
  dismiss: () => ipcRenderer.send("stealth:dismiss"),
  replay: () => ipcRenderer.send("stealth:replay"),
  close: () => ipcRenderer.send("stealth:close"),
  onDisplay: (callback) =>
    ipcRenderer.on("stealth:display", (_event, payload) => callback(payload)),
  onPending: (callback) =>
    ipcRenderer.on("stealth:pending", (_event, payload) => callback(payload)),
  onTheme: (callback) =>
    ipcRenderer.on("stealth:theme", (_event, payload) => callback(payload)),
}));
