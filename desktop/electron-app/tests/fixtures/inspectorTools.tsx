import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import "../../src/styles/tokens.css";
import "../../src/styles/base.css";
import "../../src/styles/shell.css";
import "../../src/styles/inspector.css";
import "../../src/styles/navigation.css";
import "../../src/styles/workspacePages.css";
import { TitleBar } from "../../src/components/TitleBar";
import { RightInspector } from "../../src/components/RightInspector";
import { BrowserPanel } from "../../src/components/BrowserPanel";
import { DesktopConnectionPrompt } from "../../src/components/DesktopConnectionPrompt";
import { I18nProvider } from "../../src/i18n";

const errors = [];
window.addEventListener("error", event => errors.push(event.message));
let searched = false;
function Fixture() {
  const [host, setHost] = useState(null);
  const [dock, setDock] = useState(false);
  return <div className="cy-app-root" data-workspace-page="quick" data-browser-split={dock ? "yes" : "no"}>
    <TitleBar sidebarOpen workspaceHost={host} workspaceOpen windowState={{ maximized: false }}
      themePref="light" resolvedTheme="light" backendStatus="ready"
      desktopPrompt={<DesktopConnectionPrompt active revision={0} onManage={() => {}} />}
      onOpenCommandPalette={() => { searched = true; }}
      onToggleBrowserDock={() => setDock(!dock)} browserDockActive={dock} />
    <div style={{ display: "flex", width: "100%", height: "100%" }}>
      <main style={{ position: "relative", flex: 1 }}>
        <RightInspector toolsRef={setHost} mode="normal" state={null} session={null} workspacePath="" />
      </main>
      {dock && <BrowserPanel active mode="dock" dockWidth={360} projectId={null}
        projects={new Map()} status={{ tabs: [] }} onSwitchMode={() => {}} />}
    </div>
  </div>;
}
createRoot(document.getElementById("root")).render(<I18nProvider><Fixture /></I18nProvider>);

window.result = (async () => {
  const find = async selector => {
    for (let i = 0; i < 80; i++) {
      const el = document.querySelector(selector);
      if (el && el.offsetWidth) return el;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    throw Error("Missing " + selector);
  };
  const tools = await find(".cy-inspector-tools:not(:empty)");
  if (document.querySelector(".cy-titlebar .cy-tb-actions") || tools.querySelectorAll("button").length !== 4)
    throw Error("Expected exactly four embedded controls");
  tools.querySelector(".cy-tb-cmd-pill").click();
  if (!searched) throw Error("Search unavailable");
  const settings = tools.querySelector(".cy-tb-tools-trigger");
  settings.click();
  const menu = await find(".cy-inspector-tools .cy-tb-tools-menu");
  if (menu.scrollWidth > menu.clientWidth || tools.scrollWidth > tools.clientWidth)
    throw Error("Settings overflow");
  settings.click();
  tools.querySelector("[aria-pressed]").click();
  const strip = (await find(".cy-browser-tabstrip")).getBoundingClientRect();
  const caption = (await find(".cy-tb-win-controls")).getBoundingClientRect();
  const toolbar = (await find(".cy-browser-toolbar")).getBoundingClientRect();
  if (strip.top < caption.bottom || strip.bottom > toolbar.top + 1 || strip.width < 350)
    throw Error("Tabs should have an independent full-width row");
  return { passed: true, errors };
})();
