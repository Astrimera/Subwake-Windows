import React from "react";
import ReactDOM from "react-dom/client";
import "./styles/tokens.css";
import "./styles/base.css";
import "./styles/animations.css";
import "./styles/shell.css";
import "./styles/chat.css";
import "./styles/inspector.css";
import "./styles/svg-editor.css";
import "./styles/modals.css";
import "./styles/pages.css";
import "./styles/codex-page.css";
import "./styles/ecosystem.css";
import "./styles/settings.css";
import "./styles/desktop-workers.css";
import "./styles/coordinator-work.css";
import "./styles/delegation.css";
import "./styles/chat-unified.css";
import "./styles/prism-flow.css";
import "./styles/ui-3d.css";
import "./styles/room-architecture.css";
import "./styles/room-workspace.css";
import "./styles/smooth-motion.css";
import "./styles/navigation.css";
import "./styles/conversation.css";
import "./styles/workspacePages.css";
import { I18nProvider } from "./i18n";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { App } from "./App";
import { migrateRendererPreferences } from "./lib/migrateRendererPreferences";

migrateRendererPreferences();
if (window.subwake?.developmentBuild) document.title = "Subwake · 开发版";
const rootEl = document.getElementById("root");
if (rootEl) {
  ReactDOM.createRoot(rootEl).render(
    <React.StrictMode>
      <I18nProvider>
        <ErrorBoundary label="Subwake">
          <App />
        </ErrorBoundary>
      </I18nProvider>
    </React.StrictMode>
  );
}
