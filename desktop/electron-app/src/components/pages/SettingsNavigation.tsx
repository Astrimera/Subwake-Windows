import React, { useEffect, useId, useMemo, useRef, useState } from "react";
import { useI18n } from "../../i18n";
import { findSettings, settingsShortcuts, type SettingsSectionId, type SettingsTarget } from "../../lib/settingsSearch";
import { PageSearch } from "./PageSearch";

const categories = ["connectionGroup", "agentGroup", "appGroup", "dataGroup"] as const;
export type SettingsNavItem = {
  group: typeof categories[number];
  id: SettingsSectionId;
  label: string;
  accent: "blue" | "indigo" | "emerald" | "amber" | "cyan" | "violet" | "coral" | "purple" | "gold";
  icon: React.ReactNode;
  available?: boolean;
};
type Props = {
  items: SettingsNavItem[];
  section: SettingsSectionId;
  edited: Partial<Record<SettingsSectionId, boolean>>;
  smooth: boolean;
  developerMode: boolean;
  requestNonce?: number;
  onNavigate: (target: SettingsTarget) => void;
};

export function SettingsNavigation({ items, section, edited, smooth, developerMode, requestNonce, onNavigate }: Props) {
  const { t } = useI18n();
  const listId = useId();
  const nav = useRef<HTMLElement>(null);
  const [query, setQuery] = useState("");
  const [cursor, setCursor] = useState(0);
  const filtering = Boolean(query.trim());
  const shortcuts = useMemo(() => settingsShortcuts(t, developerMode), [t, developerMode]);
  const hits = useMemo(() => findSettings(shortcuts, query).filter(
    hit => items.some(item => item.id === hit.target.section)
  ), [shortcuts, query, items]);
  const index = Math.min(cursor, hits.length - 1);
  function search(text: string) {
    setQuery(text);
    setCursor(0);
  }
  useEffect(() => { search(""); }, [requestNonce]);
  // Avoid scrollIntoView: only the rail scrolls, never the room or pane behind it.
  React.useLayoutEffect(() => {
    const rail = nav.current;
    if (!rail) return;
    const revealSelection = () => {
      const selected = rail.querySelector<HTMLElement>('[aria-selected="true"]');
      if (!selected) return;
      const item = selected.getBoundingClientRect();
      const viewport = rail.getBoundingClientRect();
      if (item.top < viewport.top) rail.scrollTop -= viewport.top - item.top + 4;
      else if (item.bottom > viewport.bottom) rail.scrollTop += item.bottom - viewport.bottom + 4;
    };
    revealSelection();
    const observer = new ResizeObserver(revealSelection);
    observer.observe(rail);
    const list = rail.querySelector(filtering ? '[role="listbox"]' : '[role="tablist"]');
    if (list) observer.observe(list);
    return () => observer.disconnect();
  }, [index, section, query, filtering]);
  const go = (target: SettingsTarget) => {
    search("");
    onNavigate(target);
    if (!target.anchor) requestAnimationFrame(() => nav.current?.querySelector<HTMLButtonElement>('[aria-selected="true"]')?.focus({ preventScroll: true }));
  };
  const stepSearch: React.KeyboardEventHandler<HTMLInputElement> = event => {
    if (!hits.length || !["ArrowDown", "ArrowUp", "Enter"].includes(event.key)) return;
    event.preventDefault();
    if (event.key === "Enter") go(hits[index].target);
    else setCursor((index + (event.key === "ArrowDown" ? 1 : -1) + hits.length) % hits.length);
  };
  const stepTabs: React.KeyboardEventHandler<HTMLElement> = event => {
    if (event.altKey || event.metaKey || event.ctrlKey || event.shiftKey) return;
    const tabs = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
    const from = tabs.indexOf(event.target as HTMLButtonElement);
    if (from < 0) return;
    const next = event.key === "ArrowDown" ? (from + 1) % tabs.length :
      event.key === "ArrowUp" ? (from - 1 + tabs.length) % tabs.length :
      event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1 : -1;
    if (next < 0) return;
    event.preventDefault();
    tabs[next].focus({ preventScroll: true });
    tabs[next].click();
  };
  return (
    <>
      <PageSearch value={query} onChange={search} placeholder={t("settings.findSetting")}
        suggestions={{ listId, expanded: filtering, onKeyDown: stepSearch,
          active: filtering && index >= 0 ? listId + "-" + index : undefined }} />
      <nav className="cy-settings-nav" ref={nav} aria-label={t("settings.title")}>
        <div id={listId} role="listbox" aria-label={t("settings.findSetting")} hidden={!filtering}>
          {hits.map(({ label, target }, i) => {
            const item = items.find(group => group.id === target.section);
            return (
              <button key={target.section + "-" + target.anchor} id={listId + "-" + i}
                type="button" role="option" aria-selected={i === index} className="cy-settings-result"
                tabIndex={-1} onMouseDown={event => event.preventDefault()} onClick={() => go(target)}>
                {label}
                {item?.label && item.label !== label && <small>{item.label}</small>}
              </button>
            );
          })}
        </div>
        {filtering && !hits.length && <p className="cy-settings-no-hits" role="status">{t("settings.noMatchingSettings")}</p>}
        {!filtering && (
          <div role="tablist" aria-label={t("settings.title")} aria-orientation="vertical" onKeyDown={stepTabs}>
            {categories.map(group => {
              const entries = items.filter(item => item.group === group);
              if (!entries.length) return null;
              const current = entries.findIndex(item => item.id === section);
              return (
                <React.Fragment key={group}>
                  <div className="cy-settings-category" aria-hidden="true">{t(`settings.${group}`)}</div>
                  <div className="cy-settings-nav-group" role="presentation">
                    {smooth && current >= 0 && (
                      <span className="cy-settings-selection" aria-hidden="true"
                        style={{ transform: "translateY(" + current * 100 + "%)" }} />
                    )}
                    {entries.map(item => (
                      <button key={item.id} type="button" role="tab" data-section={item.id} title={item.label}
                        aria-selected={item.id === section} tabIndex={item.id === section ? 0 : -1}
                        className={"cy-settings-nav-item" + (item.id === section ? " is-active" : "")}
                        onClick={() => onNavigate({ section: item.id })}>
                        <span className="cy-settings-nav-icon" data-accent={item.accent} aria-hidden="true">{item.icon}</span>
                        <span className="cy-settings-nav-label">{item.label}</span>
                        {edited[item.id] && (
                          <span className="cy-settings-draft-dot" role="img"
                            title={t("settings.unsavedDraft")} aria-label={t("settings.unsavedDraft")} />
                        )}
                      </button>
                    ))}
                  </div>
                </React.Fragment>
              );
            })}
          </div>
        )}
      </nav>
    </>
  );
}
