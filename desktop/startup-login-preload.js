"use strict";

const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("codeyLogin", {
  models: () => ipcRenderer.invoke("codey:login-models"),
  start: (choice) => ipcRenderer.invoke("codey:login-start", choice),
});
