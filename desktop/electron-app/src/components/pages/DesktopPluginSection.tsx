import { useCallback, useEffect, useState } from "react";
import { useI18n } from "../../i18n";
import { desktopBridge } from "../../lib/ipc";
import type { DesktopPluginComponent } from "../../types/protocol";
import { IconAlert, IconPlug } from "../Icons";

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Enable switch, status and actions for a plugin's desktop component. */
export function DesktopPluginSection({ pluginId, snapshot }: { pluginId: string; snapshot: string }) {
  const { t } = useI18n();
  const [component, setComponent] = useState<DesktopPluginComponent | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      const list = await desktopBridge.listDesktopPlugins();
      setComponent(list.find((item) => item.id === pluginId) ?? null);
    } catch {
      setComponent(null);
    }
  }, [pluginId]);

  useEffect(() => {
    setError(null);
    void refresh();
    return desktopBridge.onDesktopPluginsChanged(() => void refresh());
  }, [refresh]);

  if (!component) return null;

  const run = async (task: () => Promise<DesktopPluginComponent>) => {
    setBusy(true);
    setError(null);
    try {
      setComponent(await task());
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const problem = error || component.error;
  const state = component.active
    ? component.status?.text || t("plugins.desktopRunning")
    : component.enabled && component.error
      ? t("plugins.desktopFailed")
      : t("plugins.desktopStopped");

  return (
    <div className="cy-plugin-detail-section">
      <h3 className="cy-plugin-detail-sec-title">
        <IconPlug size={13} />
        <span>{t("plugins.desktopTitle")}</span>
      </h3>
      <div className="cy-setting-list">
        <div className="cy-setting-row">
          <div className="cy-setting-info">
            <span className="cy-setting-label">{state}</span>
            <span className="cy-setting-desc">{t("plugins.desktopTrust")}</span>
          </div>
          <div className="cy-setting-control">
            <button
              type="button"
              className="cy-btn cy-btn-sm"
              disabled={busy}
              onClick={() => void run(() => desktopBridge.setDesktopPluginEnabled(pluginId, !component.enabled, snapshot))}
            >
              {component.enabled ? t("plugins.desktopDisable") : t("plugins.desktopEnable")}
            </button>
          </div>
        </div>
      </div>
      {component.active && component.actions.length > 0 ? (
        <div className="cy-plugin-detail-actions" style={{ marginTop: 8 }}>
          {component.actions.map((action) => (
            <button
              key={action.id}
              type="button"
              className="cy-btn cy-btn-sm"
              disabled={busy}
              onClick={() => void run(() => desktopBridge.runDesktopPluginAction(pluginId, action.id))}
            >
              {action.title}
            </button>
          ))}
        </div>
      ) : null}
      {problem ? (
        <div className="cy-update-callout" data-tone="error" role="alert" style={{ marginTop: 8 }}>
          <IconAlert size={14} className="cy-update-callout-icon" />
          <span>{problem}</span>
        </div>
      ) : null}
    </div>
  );
}
