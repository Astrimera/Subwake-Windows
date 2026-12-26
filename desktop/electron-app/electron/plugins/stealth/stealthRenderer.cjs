"use strict";

const kind = new URLSearchParams(location.search).get("kind");

function basename(filePath) {
  const parts = String(filePath || "").split(/[\\/]/);
  return parts[parts.length - 1] || filePath;
}

function applyChameleonTheme(theme) {
  if (!theme || typeof theme !== "object") return;
  const r = Math.max(0, Math.min(255, Number(theme.r) || 0));
  const g = Math.max(0, Math.min(255, Number(theme.g) || 0));
  const b = Math.max(0, Math.min(255, Number(theme.b) || 0));
  const isLight = Boolean(theme.isLight);
  const busy = Math.max(0, Math.min(1, Number(theme.busy) || 0));

  const inkR =
    typeof theme.inkR === "number"
      ? theme.inkR
      : isLight
        ? Math.round(r * 0.84)
        : Math.round(r + (255 - r) * 0.28);
  const inkG =
    typeof theme.inkG === "number"
      ? theme.inkG
      : isLight
        ? Math.round(g * 0.84)
        : Math.round(g + (255 - g) * 0.28);
  const inkB =
    typeof theme.inkB === "number"
      ? theme.inkB
      : isLight
        ? Math.round(b * 0.84)
        : Math.round(b + (255 - b) * 0.28);

  // Lock input background to 0.01 (minimum hit-test alpha on Windows -> zero visible box).
  // Only add a soft same-color mist to output when the backdrop is genuinely busy (> 0.35).
  const mist = Math.max(0, (busy - 0.35) / 0.65);
  const inputBgAlpha = "0.01";
  const outputBgAlpha = (0.01 + mist * (isLight ? 0.26 : 0.42)).toFixed(3);
  const outputGlowAlpha = (mist * (isLight ? 0.18 : 0.32)).toFixed(3);

  const root = document.documentElement.style;
  root.setProperty("--ch-r", String(r));
  root.setProperty("--ch-g", String(g));
  root.setProperty("--ch-b", String(b));
  root.setProperty("--ch-ink-r", String(inkR));
  root.setProperty("--ch-ink-g", String(inkG));
  root.setProperty("--ch-ink-b", String(inkB));
  root.setProperty("--ch-input-bg-a", inputBgAlpha);
  root.setProperty("--ch-output-bg-a", outputBgAlpha);
  root.setProperty("--ch-output-glow-a", outputGlowAlpha);
  document.documentElement.dataset.tone = isLight ? "light" : "dark";
}

window.stealth.onTheme(applyChameleonTheme);

if (kind === "input") {
  document.body.classList.add("input");
  const container = document.getElementById("input");
  const field = document.getElementById("text");
  const sendBtn = document.getElementById("send");
  const closeBtn = document.getElementById("close");
  const replayBtn = document.getElementById("replay");
  const pendingDot = document.getElementById("pending-dot");
  const status = document.getElementById("status");
  const list = document.getElementById("files");

  container.hidden = false;
  let files = [];
  let dragDepth = 0;

  function syncSendReady() {
    const ready = Boolean(field.value.trim() || files.length > 0);
    sendBtn.classList.toggle("is-ready", ready);
  }

  function renderFiles() {
    list.replaceChildren();
    files.forEach((file, index) => {
      const item = document.createElement("li");
      const label = document.createElement("span");
      label.textContent = basename(file);
      label.title = file;
      const remove = document.createElement("button");
      remove.type = "button";
      remove.textContent = "×";
      remove.setAttribute("aria-label", "移除 " + basename(file));
      remove.addEventListener("click", () => {
        files.splice(index, 1);
        renderFiles();
      });
      item.append(label, remove);
      list.append(item);
    });
    syncSendReady();
  }

  window.addEventListener("dragenter", (event) => {
    event.preventDefault();
    dragDepth += 1;
    container.classList.add("is-dragover");
  });

  window.addEventListener("dragleave", () => {
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) container.classList.remove("is-dragover");
  });

  window.addEventListener("drop", () => {
    dragDepth = 0;
    container.classList.remove("is-dragover");
  });

  window.stealth.onFiles((paths) => {
    const added = paths.filter((file) => !files.includes(file));
    const unique = [...new Set(added)];
    if (files.length + unique.length > 20) {
      status.textContent = "最多添加 20 个文件";
      return;
    }
    files.push(...unique);
    status.textContent = paths.length ? "" : "无法获取文件路径";
    renderFiles();
  });

  window.stealth.onPending((info) => {
    const count = Number(info?.count || 0);
    pendingDot.hidden = count <= 0;
    pendingDot.title = count > 1 ? `正在处理 ${count} 条消息…` : "正在生成回复…";
    replayBtn.hidden = !info?.hasLastResult;
  });

  closeBtn.addEventListener("click", () => window.stealth.close());
  replayBtn.addEventListener("click", () => window.stealth.replay());
  field.addEventListener("input", () => {
    if (status.textContent) status.textContent = "";
    syncSendReady();
  });

  field.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      sendBtn.click();
    }
  });

  sendBtn.addEventListener("click", async () => {
    if (!field.value.trim() && files.length === 0) return;
    const sentFiles = [...files];
    const result = await window.stealth.submit(field.value, sentFiles);
    status.textContent = result.ok ? "" : "发送失败";
    if (result.ok) {
      field.value = "";
      files = files.filter((file) => !sentFiles.includes(file));
      renderFiles();
    }
  });

  syncSendReady();
} else if (kind === "output") {
  const output = document.getElementById("output");
  const resultEl = document.getElementById("result");
  const copyBtn = document.getElementById("copy");
  const dismissBtn = document.getElementById("dismiss");

  document.body.classList.add("output");
  output.hidden = false;

  let hovering = false;
  let currentFadeMs = 5000;
  let currentText = "";
  let copyTimer = null;

  function restartFade() {
    output.classList.remove("fade");
    if (currentFadeMs === 0) return;
    output.style.setProperty("--fade-ms", `${currentFadeMs}ms`);
    void output.offsetWidth;
    if (!hovering) output.classList.add("fade");
  }

  window.stealth.onDisplay((payload) => {
    const text = typeof payload === "string" ? payload : String(payload?.text || "");
    currentFadeMs = typeof payload === "object" && payload && typeof payload.fadeMs === "number"
      ? payload.fadeMs
      : 5000;
    currentText = text;
    resultEl.textContent = text;
    resultEl.scrollTop = 0;
    copyBtn.textContent = "复制";
    restartFade();
  });

  copyBtn.addEventListener("click", async () => {
    if (!currentText) return;
    const res = await window.stealth.copy(currentText);
    if (res?.ok) {
      copyBtn.textContent = "已复制";
      clearTimeout(copyTimer);
      copyTimer = setTimeout(() => {
        copyBtn.textContent = "复制";
      }, 1500);
    }
  });

  dismissBtn.addEventListener("click", () => {
    window.stealth.dismiss();
  });

  document.addEventListener("mouseenter", () => {
    hovering = true;
    output.classList.remove("fade");
    window.stealth.hover(true);
  });

  document.addEventListener("mouseleave", () => {
    hovering = false;
    restartFade();
    window.stealth.hover(false);
  });
}
