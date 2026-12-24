import React, { useEffect, useRef } from "react";
import { useI18n } from "../i18n";
import { cn } from "../lib/format";
import { IconSearch, IconSlidersHorizontal, IconX } from "./Icons";

interface SidebarSearchProps {
  value: string;
  onChange: (value: string) => void;
  placeholder: string;
  expanded: boolean;
  filtered: boolean;
  onToggle: () => void;
  onReset: () => void;
  scope: "workspace" | "quick";
  busy?: boolean;
}

export function SidebarSearch({
  value, onChange, placeholder, expanded, filtered, onToggle, onReset, scope, busy,
}: SidebarSearchProps) {
  const { t } = useI18n();
  const input = useRef<HTMLInputElement>(null);
  const pending = useRef<{ query: string; key: string } | null>(null);
  const selectFirst = React.useCallback((key: string) => {
    const selector = scope === "quick" ? ".cy-quick-open, .cy-quick-folder .cy-host-toggle"
      : ".cy-sb-project-card-btn, .cy-sb-row-btn, .cy-host-session, .cy-sb-project-toggle";
    const first = Array.from(input.current?.closest("aside")?.querySelectorAll<HTMLButtonElement>(selector) ?? [])
      .find(button => !button.disabled && button.checkVisibility());
    if (key === "Enter") first?.click();
    else first?.focus();
  }, [scope]);
  useEffect(() => {
    const action = pending.current;
    if (!action) return;
    if (action.query !== value || input.current !== document.activeElement) pending.current = null;
    else if (!busy) {
      pending.current = null;
      selectFirst(action.key);
    }
  }, [busy, value, selectFirst]);

  const handleKey = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229 || event.defaultPrevented) return;
    pending.current = null;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      if (value) onChange("");
      else if (expanded || filtered) onReset();
      else event.currentTarget.blur();
    } else if (event.key === "ArrowDown" || event.key === "Enter") {
      event.preventDefault();
      if (busy) pending.current = { query: value, key: event.key };
      else selectFirst(event.key);
    }
  };
  return (
    <div className="cy-sidebar-search" data-scope={scope}>
      <IconSearch size={15} />
      <input type="text" ref={input} value={value} onChange={event => onChange(event.target.value)}
        placeholder={placeholder} aria-label={placeholder} title={placeholder + " (Ctrl+Shift+F)"}
        aria-keyshortcuts="Control+Shift+F" onKeyDown={handleKey}
        onBlur={() => { pending.current = null; }} autoComplete="off" spellCheck={false} />
      {value && (
        <button type="button" className="cy-icon-btn" onClick={() => { onChange(""); input.current?.focus(); }}
          aria-label={t("v1.quickClear")} title={t("v1.quickClear")}>
          <IconX size={13} />
        </button>
      )}
      <button type="button" className={cn("cy-icon-btn cy-search-filter", (filtered || expanded) && "is-active")}
        aria-expanded={expanded} aria-label={t("v1.quickFilters")} title={t("v1.quickFilters")}
        onClick={onToggle}>
        <IconSlidersHorizontal size={15} />
      </button>
    </div>
  );
}
