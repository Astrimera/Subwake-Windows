import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(__dirname, "..");

function readAppFile(relPath) {
  return fs.readFileSync(path.join(appRoot, relPath), "utf8");
}

describe("Workspace layout & performance regressions", () => {
  it("gives recovery and persistent status distinct keys for the same active run", () => {
    const chat = readAppFile("src/components/ChatWorkspace.tsx");
    const key = name => chat.match(new RegExp("<" + name + " key=([^ ]+)"))?.[1];
    const recovery = key("ToolRecoveryCard");
    const persistent = key("PersistentStatus");
    assert.ok(recovery?.includes("activeRun.id") && persistent?.includes("activeRun.id"));
    assert.notEqual(recovery, persistent);
  });

  it("keeps the browser dock at the trailing edge even before the next page mounts", () => {
    const css = readAppFile("src/styles/browser.css");
    const dock = css.match(/\.cy-browser-root\.is-docked\s*\{([^}]*)\}/)?.[1] ?? "";
    assert.match(dock, /margin-inline-start:\s*auto\s*;/);
  });

  it("removes duplicate 长期事项 / 长期记忆 / 凭据 from the left Sidebar so they live exclusively in RightInspector", () => {
    const sidebar = readAppFile("src/components/Sidebar.tsx");
    const app = readAppFile("src/App.tsx");
    const shellCss = readAppFile("src/styles/shell.css");

    assert.doesNotMatch(sidebar, /export interface SidebarWorkTools/);
    assert.doesNotMatch(sidebar, /cy-sb-work-nav/);
    assert.doesNotMatch(sidebar, /workChat\.work/);
    assert.doesNotMatch(sidebar, /workChat\.memory/);
    assert.doesNotMatch(sidebar, /workChat\.credentials/);

    assert.doesNotMatch(app, /workTools=\{/);
    assert.doesNotMatch(app, /cy-coordinator-tools/);
    assert.doesNotMatch(shellCss, /\.cy-sb-work-nav/);
  });

  it("applies unified Apple Liquid Glass, inset-grouped containers, and jewel squircle icons across NavRail, Sidebar, and Settings", () => {
    const navRail = readAppFile("src/components/NavRail.tsx");
    const sidebar = readAppFile("src/components/Sidebar.tsx");
    const settingsPage = readAppFile("src/components/pages/SettingsPage.tsx");
    const codexCss = readAppFile("src/styles/codex-page.css");
    const shellCss = readAppFile("src/styles/shell.css");
    const settingsCss = readAppFile("src/styles/settings.css");

    assert.match(navRail, /data-accent=\{item\.accent\}/);
    assert.match(navRail, /data-accent="slate"/);
    assert.match(sidebar, /className="cy-sb-global-icon"[\s\S]*?data-accent="indigo"/);
    assert.match(sidebar, /className="cy-sb-project-card-icon"[\s\S]*?data-accent="blue"/);
    assert.match(sidebar, /className="cy-sb-models-icon"[\s\S]*?data-accent="emerald"/);
    assert.match(settingsPage, /<SettingsNavigation\b/);
    const settingsNavigation = readAppFile("src/components/pages/SettingsNavigation.tsx");
    assert.match(settingsNavigation, /cy-settings-nav-group/);
    assert.match(settingsNavigation, /cy-settings-nav-icon/);
    assert.match(settingsNavigation, /data-accent=\{item\.accent\}/);

    assert.match(codexCss, /\.cy-navrail-btn\[data-accent="indigo"\]/);
    assert.match(shellCss, /\.cy-sb-projects-list\s*\{[\s\S]*?border-radius:\s*14px;/);
    assert.match(shellCss, /\.cy-sb-project-card:not\(:last-child\)::after/);
    assert.match(settingsCss, /\.cy-settings-nav-group/);
    assert.match(settingsCss, /\.cy-settings-nav-icon\[data-accent="emerald"\]/);
    assert.match(settingsCss, /\.cy-switch\[aria-checked="true"\]\s*\{[\s\S]*?#30d158/);
  });

  it("uses the minimalist Codex-style top header bar with top gradient fade-out", () => {
    const chat = readAppFile("src/components/ChatWorkspace.tsx");
    const css = readAppFile("src/styles/chat.css");

    assert.match(chat, /has-codex-header/);
    assert.match(chat, /cy-chat-header-codex/);
    assert.match(chat, /cy-chat-header-actions-codex/);
    assert.doesNotMatch(chat, /cy-chat-controls-menu/);
    assert.doesNotMatch(chat, /IconSlidersHorizontal/);
    assert.match(chat, /IconMore/);
    assert.match(chat, /IconShare/);
    assert.match(chat, /IconSidebarRight/);
    assert.match(chat, /onToggleAside/);

    assert.match(css, /\.cy-chat-header-codex/);
    assert.match(css, /\.cy-chat-hdr-btn/);
    assert.match(css, /\.cy-chat-more-menu/);
    assert.match(css, /\.cy-chat-workspace\.has-codex-header\s*>\s*\.cy-chat-header\.cy-chat-header-codex/);
    assert.match(css, /\.cy-chat-workspace\.has-codex-header\s+\.cy-chat-scroll/);
    assert.match(css, /mask-image:\s*linear-gradient\(/);
  });

  it("renders RightInspector as an option-list drill-down menu including 对话摘要 / 长期事项 / 长期记忆 / 凭据 with gated Git polling", () => {
    const inspector = readAppFile("src/components/RightInspector.tsx");
    const workPanel = readAppFile("src/components/pages/WorkPanel.tsx");
    const summaryModal = readAppFile("src/components/SummaryModal.tsx");
    const app = readAppFile("src/App.tsx");
    const css = readAppFile("src/styles/inspector.css");

    assert.match(inspector, /InspectorWorkDrawer/);
    assert.match(inspector, /sidebar\.summaryTitle/);
    assert.match(inspector, /<SummaryModal/);
    assert.match(inspector, /workChat\.work/);
    assert.match(inspector, /workChat\.memory/);
    assert.match(inspector, /workChat\.credentials/);
    assert.match(inspector, /cy-inspector is-floating/);
    assert.doesNotMatch(inspector, /cy-inspector-eyebrow/);
    assert.doesNotMatch(inspector, /inspector\.menuGroupWorkspace/);
    assert.match(inspector, /cy-inspector-group/);
    assert.match(inspector, /cy-inspector-option/);
    assert.match(inspector, /cy-inspector-unread-dot/);
    assert.doesNotMatch(inspector, /cy-inspector-option-count/);
    assert.match(inspector, /cy-inspector-drill-bar/);
    assert.match(inspector, /inspector\.backToMenu/);
    assert.match(inspector, /gitStatusFingerprint/);
    assert.match(inspector, /activeSection !== "changes"/);
    assert.match(inspector, /startTransition/);

    assert.match(workPanel, /variant\?: "panel" \| "page" \| "embedded"/);
    assert.match(summaryModal, /variant\?: "modal" \| "embedded"/);
    assert.match(app, /workDrawer=\{\{/);
    assert.match(app, /variant="embedded"/);
    assert.match(app, /summaryRefreshNonce=\{summaryRefreshNonce\}/);

    assert.match(css, /\.cy-inspector\s*\{[\s\S]*?position:\s*absolute;/);
    assert.match(css, /\.cy-inspector\s*\{[\s\S]*?border-radius:\s*22px;/);
    assert.match(css, /\.cy-inspector-group/);
    assert.match(css, /\.cy-inspector-option:not\(:last-child\)::after/);
    assert.match(css, /\.cy-inspector-option-icon\[data-accent="blue"\]/);
    assert.match(css, /\.cy-inspector-option-status/);
    assert.match(css, /\.cy-inspector-unread-dot/);
    assert.match(css, /\.cy-inspector-drill-bar/);
    assert.match(css, /\.cy-summary-embedded/);
  });

  it("avoids nested CSS Grid accordions and paginates files and diff lines in GitChangesPanel", () => {
    const gitPanel = readAppFile("src/components/GitChangesPanel.tsx");
    const timeline = readAppFile("src/components/EventTimeline.tsx");

    assert.doesNotMatch(
      gitPanel,
      /cy-accordion-body/,
      "GitChangesPanel must not mount nested CSS Grid accordions for every file row"
    );
    assert.match(gitPanel, /INITIAL_FILES_PER_SECTION/);
    assert.match(gitPanel, /INITIAL_DIFF_LINES/);
    assert.match(gitPanel, /useDeferredValue/);
    assert.match(gitPanel, /parsedDiffMap/);
    assert.match(gitPanel, /inspector\.gitShowMoreFiles/);
    assert.match(gitPanel, /inspector\.gitShowAllDiffLines/);

    assert.match(timeline, /INITIAL_VISIBLE_EVENTS/);
    assert.match(timeline, /inspector\.eventsShowEarlier/);
  });

  it("exposes External CLI connections in Settings, Composer, and CommandPalette with Antigravity CLI (agy) support", () => {
    const cliPanel = readAppFile("src/components/pages/CliWorkersPanel.tsx");
    const settingsPage = readAppFile("src/components/pages/SettingsPage.tsx");
    const composer = readAppFile("src/components/Composer.tsx");
    const palette = readAppFile("src/components/CommandPalette.tsx");
    const app = readAppFile("src/App.tsx");

    assert.match(cliPanel, /value:\s*"antigravity"/);
    assert.match(cliPanel, /Google Antigravity CLI \(agy\)/);
    assert.match(cliPanel, /createPortal\(/);
    assert.match(cliPanel, /cy-cli-modal-backdrop/);
    assert.match(cliPanel, /desktopBridge\.pickSingleFile/);
    assert.match(cliPanel, /openManualPathForm/);
    assert.match(settingsPage, /id:\s*"cli"/);
    assert.match(settingsPage, /settings\.navCli/);
    assert.match(settingsPage, /<CliWorkersPanel/);
    assert.match(composer, /onOpenCliWorkers/);
    assert.match(palette, /act:cli-workers/);
    assert.match(palette, /antigravity agy/);
    assert.match(app, /handleOpenCliSettings/);
  });

  it("wires live CLI status telemetry, direct CLI chat/task launching, and IPC route allowlist", () => {
    const cliPanel = readAppFile("src/components/pages/CliWorkersPanel.tsx");
    const chatWs = readAppFile("src/components/ChatWorkspace.tsx");
    const composer = readAppFile("src/components/Composer.tsx");
    const sidebar = readAppFile("src/components/Sidebar.tsx");
    const app = readAppFile("src/App.tsx");
    const coordClient = readAppFile("electron/coordinatorClient.cjs");

    assert.match(coordClient, /\/acp-workers\\\/probe-all\$/);
    assert.match(coordClient, /\/acp-workers\\\/sessions\\\/\[\^\/\]\+\$/);
    assert.match(app, /case\s*"cli\.status":/);
    assert.match(app, /handleStartCliChat/);
    assert.match(app, /Boolean\(s\.acp_worker_id\)/);
    assert.match(cliPanel, /probeAllAcpWorkers/);
    assert.match(cliPanel, /resetAcpSession/);
    assert.match(cliPanel, /t\("cli\.launch"\)/);
    assert.match(cliPanel, /t\("cli\.activeTasks"/);
    assert.match(readAppFile("src/i18n/zh-CN.ts"), /正在运行的 CLI 任务/);
    assert.match(readAppFile("src/i18n/en-US.ts"), /Running CLI tasks/);
    assert.match(chatWs, /cy-chat-cli-live-bar/);
    assert.match(chatWs, /cy-chat-cli-pill/);
    assert.doesNotMatch(chatWs, /cy-empty-cli-bar|cy-empty-tip-card/);
    assert.match(composer, /data-cy-popover="harness"/);
    assert.match(composer, /cliWorkers\.map\(\(worker\)/);
    assert.match(composer, /value: "subwake", label: "Subwake"/);
    assert.match(composer, /value: "codex", label: "Codex"/);
    assert.match(composer, /v1Api\.getAgentArchitecture\(/);
    assert.match(composer, /agent_architecture\.changed/);
    assert.doesNotMatch(composer, /data-cy-popover="agentMode"/);
    assert.match(composer, /!isTopCoordinator/);
    assert.match(sidebar, /section:cli/);
    assert.doesNotMatch(sidebar, /cy-sb-cli-tag/);
    assert.match(sidebar, /const source = boundWorker\?\.name/);
    assert.match(sidebar, /<ChatPreviewRow[\s\S]*?source, status/);
    assert.match(readAppFile("src/components/ChatPreviewRow.tsx"), /<SourceIcon[\s\S]*?\{source \|\|/);
  });
});
