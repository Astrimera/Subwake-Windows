import React, { useState } from "react";
import { useI18n } from "../i18n";
import { catalogChoices, missingExtensions, setCatalogMode, toggleExtension, type CatalogGroup } from "../lib/chatExtensions";
import { cn } from "../lib/format";
import type { V1ChatSettings, V1ExtensionsCatalog, V1Role } from "../types/protocol";

interface Props {
  settings: V1ChatSettings;
  catalog: V1ExtensionsCatalog;
  role: V1Role | null;
  coordinator: boolean;
  onChange: (update: (current: V1ChatSettings) => V1ChatSettings) => void;
}

export function ChatExtensions({ settings, catalog, role, coordinator, onChange }: Props) {
  const { t } = useI18n();
  const [query, setQuery] = useState("");
  const filter = query.trim().toLowerCase();
  const matches = (...values: (string | undefined)[]) => values.join(" ").toLowerCase().includes(filter);
  const plugins = catalog.plugins.filter((plugin) => matches(plugin.name, "plugin"));
  const count = catalog.skills.length + catalog.mcp_servers.length + catalog.plugins.length;
  const missing = missingExtensions(settings, catalog);

  const renderGroup = (group: CatalogGroup) => {
    const name = group === "skills" ? "Skill" : "MCP";
    const choices = catalog[group].map((item) =>
      "spec" in item ? { id: item.id, name: item.spec.name, title: item.spec.name }
        : { id: item.id, name: item.name, title: item.description || item.name }
    ).filter((item) => matches(name, item.name, item.title));
    if (!choices.length) return null;
    const { automatic, canInherit, included, direct } =
      catalogChoices(settings, catalog, role, group, coordinator);
    const summary = automatic ? t("v1.extAll", { count: catalog[group].length })
      : direct.size ? t("v1.extGroupCount", { name, count: direct.size }) : t("v1.extOff");
    return (
      <div className="cy-ext-group" data-group={group} role="group" aria-label={name}>
        <div className="cy-ext-group-head">
          <span>{!automatic && direct.size ? summary : name + " · " + summary}</span>
          {canInherit && catalog.manual_selection && (
            <div className="cy-ext-mode">
              {[true, false].map((auto) => (
                <button key={String(auto)} type="button" aria-pressed={automatic === auto}
                  onClick={() => {
                    if (automatic !== auto) onChange((prev) => setCatalogMode(prev, group, auto));
                  }}>
                  {t(auto ? "v1.extAuto" : "v1.extManual")}
                </button>
              ))}
            </div>
          )}
        </div>
        <div className="cy-v1-ext-chips">
          {choices.map((item) => {
            const selected = direct.has(item.id);
            const source = included.get(item.id);
            return (
              <button key={item.id} type="button" aria-pressed={selected}
                className={cn("cy-v1-ext-chip", selected && "is-active", !selected && (source || automatic) && "is-inherited")}
                title={source ? item.title + " · " + t("v1.extFrom", { name: source }) : item.title}
                onClick={() => onChange((prev) => toggleExtension(prev, catalog, group, item.id))}>
                <span className="cy-v1-ext-chip-name">{item.name}</span>
                {source && <span className="cy-v1-ext-chip-auto">{t("v1.extFrom", { name: source })}</span>}
              </button>
            );
          })}
        </div>
        {!direct.size && (
          <span className="cy-ext-note">
            {t(automatic ? "v1.extPickHint" : canInherit ? "v1.extManualHint" : "v1.extProvidedHint")}
          </span>
        )}
      </div>
    );
  };

  const skills = renderGroup("skills");
  const servers = renderGroup("mcp_servers");
  return (
    <div className="cy-v1-ext-section">
      <div className="cy-popover-section-label">{t("v1.chatExtensionsLabel")}</div>
      {missing.length > 0 && (
        <div role="alert" className="cy-settings-offline-banner cy-settings-edit-warning">
          <span>{t("v1.extMissing", { count: missing.length })}</span>
          <button type="button" className="cy-btn cy-btn-sm" onClick={() => onChange((prev) => {
            const next = missing.reduce((current, entry) =>
              toggleExtension(current, catalog, entry.group, entry.id), prev);
            if (catalog.manual_selection && missing.some((item) => item.group === "plugins")) {
              next.manual_skills = true;
              next.manual_mcp_servers = true;
            }
            return next;
          })}>{t("v1.extClearMissing")}</button>
        </div>
      )}
      {(count > 8 || query) && (
        <input type="search" className="cy-input" value={query} aria-label={t("v1.extSearch")}
          placeholder={t("v1.extSearch")} onChange={(event) => setQuery(event.target.value)} />
      )}
      {filter && !skills && !servers && !plugins.length && <span role="status">{t("v1.extNoMatch")}</span>}
      {skills}
      {servers}
      {!!plugins.length && (
        <div className="cy-v1-ext-chips">
          {plugins.map((plugin) => {
            const automatic = coordinator && plugin.enabled_by_default === "coordinator";
            const selected = automatic || settings.plugins.includes(plugin.id);
            return (
              <button key={plugin.id} type="button" role="switch" aria-checked={selected} disabled={automatic}
                className={cn("cy-v1-ext-chip", selected && "is-active", automatic && "is-auto")}
                title={plugin.description || plugin.name}
                onClick={() => onChange((prev) => toggleExtension(prev, catalog, "plugins", plugin.id))}>
                <span className="cy-v1-ext-chip-kind">Plugin</span>
                <span className="cy-v1-ext-chip-name">{plugin.name}</span>
                {automatic && <span className="cy-v1-ext-chip-auto">{t("v1.extAuto")}</span>}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
