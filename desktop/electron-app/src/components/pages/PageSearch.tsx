import React, { useRef } from "react";
import { useI18n } from "../../i18n";
import { IconSearch, IconX } from "../Icons";

type Props = {
  value: string;
  onChange: (value: string) => void;
  placeholder: string;
  label?: string;
  className?: string;
  suggestions?: {
    listId: string;
    expanded: boolean;
    active?: string;
    onKeyDown: React.KeyboardEventHandler<HTMLInputElement>;
  };
};

export function PageSearch({ value, onChange, placeholder, label, suggestions, className = "" }: Props) {
  const input = useRef<HTMLInputElement>(null);
  const { t } = useI18n();
  return (
    <div role="search" className={"cy-page-find " + className}>
      <IconSearch size={15} />
      <input type="text" ref={input} value={value} data-page-search
        placeholder={placeholder} aria-label={label || placeholder}
        role={suggestions ? "combobox" : undefined}
        aria-expanded={suggestions?.expanded} aria-controls={suggestions?.listId}
        aria-activedescendant={suggestions?.active} aria-autocomplete={suggestions ? "list" : undefined}
        aria-keyshortcuts="Control+F" autoComplete="off" spellCheck={false}
        onChange={event => onChange(event.target.value)}
        onKeyDown={event => {
          if (event.nativeEvent.isComposing || event.keyCode === 229) return;
          if (event.key !== "Escape") {
            suggestions?.onKeyDown(event);
            return;
          }
          event.preventDefault();
          event.stopPropagation();
          if (value) onChange("");
          else input.current?.blur();
        }} />
      {value ? (
        <button type="button" onClick={() => { onChange(""); input.current?.focus(); }}
          aria-label={t("common.clear")} title={t("common.clear")}><IconX size={14} /></button>
      ) : <kbd aria-hidden="true">Ctrl F</kbd>}
    </div>
  );
}
