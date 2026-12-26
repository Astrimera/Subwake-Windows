import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import "../../src/styles/tokens.css";
import "../../src/styles/base.css";
import "../../src/styles/shell.css";
import "../../src/styles/chat.css";
import "../../src/styles/inspector.css";
import "../../src/styles/coordinator-work.css";
import "../../src/styles/quick-import.css";
import "../../src/styles/navigation.css";
import "../../src/styles/conversation.css";
import "../../src/styles/workspacePages.css";
import { TitleBar } from "../../src/components/TitleBar";
import { RightInspector } from "../../src/components/RightInspector";
import { BrowserPanel } from "../../src/components/BrowserPanel";
import { DesktopConnectionPrompt } from "../../src/components/DesktopConnectionPrompt";
import { I18nProvider } from "../../src/i18n";

const errors = [];
window.addEventListener("error", event => errors.push(event.message));
// Exercise the wide layout even in a default 800px Electron test window.
document.documentElement.style.zoom = "0.75";
let searched = false;
let captionMenu = false;
function Fixture() {
  const [host, setHost] = useState(null);
  const [dock, setDock] = useState(false);
  const [width, setWidth] = useState(360);
  const [options, setOptions] = useState(null);
  const [mode, setMode] = useState("normal");
  const [more, setMore] = useState(false);
  const toggleDock = () => setDock(value => !value);
  return <div className="cy-app-root" data-workspace-page="quick" data-browser-split={dock ? "yes" : "no"}>
    <TitleBar sidebarOpen workspaceHost={host} chatOptionsHost={dock ? options : null}
      onPopoverOpenChange={open => { captionMenu = open; }} windowState={{ maximized: false }}
      themePref="light" resolvedTheme="light" backendStatus="ready"
      desktopPrompt={<DesktopConnectionPrompt active revision={0} onManage={() => {}} />}
      onOpenCommandPalette={() => { searched = true; }}
      onToggleBrowserDock={toggleDock} browserDockActive={dock} />
    <div style={{ display: "flex", width: "100%", height: "100%" }}>
      <main className="cy-quick-stage">
        <section className="cy-chat-workspace cy-chat-bubbles has-codex-header">
          <header className="cy-chat-header cy-chat-header-codex">
            <div className="cy-chat-header-left">Subwake</div>
            <div className="cy-chat-header-actions cy-chat-header-actions-codex">
              <div className="cy-chat-more-wrap">
                <button className="cy-chat-hdr-btn" onClick={() => setMore(!more)}>…</button>
                {more && <div className="cy-chat-more-menu"><button>Find</button></div>}
              </div>
              <button className="cy-chat-hdr-btn" data-inspector-toggle="true"
                onClick={() => setMode(mode === "collapsed" ? "normal" : "collapsed")}>+</button>
              {dock && <div className="cy-chat-options-slot" ref={setOptions} />}
            </div>
          </header>
          <div className="cy-chat-scroll-wrap" />
          <div className="cy-composer-dock" />
        </section>
        <RightInspector toolsRef={setHost} mode={mode} onChangeMode={setMode}
          browserDockActive={dock} onToggleBrowserDock={toggleDock}
          state={null} session={null} workspacePath=""
          workDrawer={{ showMemory: true, activeTab: null }} />
      </main>
      {dock && <BrowserPanel active mode="dock" dockWidth={width} onChangeDockWidth={setWidth} projectId={null}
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
  const rect = selector => document.querySelector(selector).getBoundingClientRect();
  const tools = await find(".cy-inspector-tools:not(:empty)");
  if (tools.querySelectorAll("button,summary").length !== 1 || tools.querySelector(".cy-tb-actions"))
    throw Error("Only search should remain at the top of the inspector");
  tools.querySelector(".cy-tb-cmd-pill").click();
  if (!searched) throw Error("Search unavailable");
  await find(".cy-titlebar .cy-tb-tools-trigger");
  const toggle = await find("[data-inspector-toggle]");
  const browser = '.cy-inspector-group:first-child [data-section="browser"]';
  const openDock = await find(browser);
  openDock.focus();
  openDock.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
  if (document.activeElement.dataset.section !== "memory") throw Error("Browser broke keyboard navigation");

  const anchor = toggle.getBoundingClientRect().right;
  const stable = () => {
    const button = toggle.getBoundingClientRect();
    if (Math.abs(button.right - anchor) > 1 || button.right > rect(".cy-titlebar .cy-tb-tools-trigger").left)
      throw Error("Conversation controls moved or overlapped quick options");
  };
  const stage = document.querySelector("main");
  if (stage.clientWidth < 800) throw Error("Wide inspector layout not exercised");
  const initialWidth = rect(".cy-chat-scroll-wrap").width;
  document.querySelector('[data-section="agents"]').click();
  await find('.cy-inspector[data-view="agents"]');
  stable();
  if (rect(".cy-chat-scroll-wrap").width >= initialWidth ||
      rect(".cy-composer-dock").right > rect(".cy-inspector").left + 1)
    throw Error("Detail should reserve space for messages and composer");
  document.querySelector(".cy-chat-more-wrap button").click();
  const findItem = await find(".cy-chat-more-menu button");
  const pos = findItem.getBoundingClientRect();
  if (document.elementFromPoint(pos.x + pos.width / 2, pos.y + pos.height / 2) !== findItem)
    throw Error("Inspector obscures conversation actions");
  document.querySelector(".cy-chat-more-wrap button").click();
  document.querySelector(".cy-inspector-actions button").click();
  await find('.cy-inspector[data-mode="expanded"]');
  stable();
  document.querySelector(".cy-inspector-actions button").click();
  await find('.cy-inspector[data-mode="normal"]');
  document.querySelector(".cy-inspector-back-btn").click();
  await find(browser);
  stable();
  stage.className = "cy-thread-stage";
  document.querySelector("section").classList.add("cy-coordinator-conversation");
  document.querySelector('[data-section="tasks"]').click();
  await find('.cy-inspector[data-view="tasks"]');
  stable();
  document.querySelector(".cy-inspector-back-btn").click();
  (await find(browser)).click();
  await find('.cy-inspector[data-mode="collapsed"]');
  const tabs = await find(".cy-browser-tabstrip");
  const strip = tabs.getBoundingClientRect();
  const caption = (await find(".cy-tb-win-controls")).getBoundingClientRect();
  const toolbar = (await find(".cy-browser-toolbar")).getBoundingClientRect();
  if (strip.top < caption.bottom || strip.bottom > toolbar.top + 1 || tabs.offsetWidth < 350)
    throw Error("Tabs should have an independent full-width row");
  const settings = await find(".cy-chat-header-actions .cy-tb-tools-trigger");
  const divider = await find(".cy-browser-dock-resizer");
  const checkSplit = () => {
    const button = settings.getBoundingClientRect();
    const previous = toggle.getBoundingClientRect();
    const edge = rect(".cy-browser-root.is-docked").left;
    if (document.querySelectorAll(".cy-tb-tools-trigger").length !== 1 ||
        button.left < previous.right || button.left - previous.right > 6 ||
        Math.abs(button.top - previous.top) > 1 || edge - button.right > 22 ||
        button.right >= divider.getBoundingClientRect().left ||
        Math.abs(rect(".cy-tb-win-controls").right - caption.right) > 1)
      throw Error("Quick options should follow the chat controls up to the divider");
    return button.x;
  };
  const beforeDrag = checkSplit();
  const drag = (type, clientX) => divider.dispatchEvent(new PointerEvent(type, {
    pointerId: 1, isPrimary: true, clientX, bubbles: true, button: 0,
  }));
  drag("pointerdown", 600);
  drag("pointermove", 500);
  drag("pointerup", 500);
  await find('.cy-browser-dock-resizer:not([aria-valuenow="360"])');
  if (checkSplit() >= beforeDrag) throw Error("Quick options didn't move with the split");
  settings.click();
  const menu = await find(".cy-chat-header-actions .cy-tb-tools-menu");
  if (!captionMenu || menu.scrollWidth > menu.clientWidth || tools.scrollWidth > tools.clientWidth ||
      menu.getBoundingClientRect().right > divider.getBoundingClientRect().left)
    throw Error("Settings menu must stay on the conversation side");
  settings.click();
  toggle.click();
  await find('.cy-inspector[data-mode="normal"]');
  (await find(browser + '[aria-pressed="true"]')).click();
  await find('.cy-app-root[data-browser-split="no"] .cy-titlebar .cy-tb-tools-trigger');
  stable();
  return { passed: true, errors };
})();
