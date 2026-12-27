import { useLayoutEffect, useMemo, useRef, useState, type KeyboardEventHandler } from "react";
import { useI18n } from "../i18n";
import { catalogSearch } from "../lib/catalogSearch";
import { wireLabel } from "../lib/modelWire";
import { modelLabel } from "../lib/modelSelection";
import type { V1Model, V1ModelService } from "../types/protocol";
import { IconSearch, IconX } from "./Icons";

type Scope = { service: V1ModelService; model?: V1Model; blocked?: boolean };

export function useModelFilter(models: V1Model[], services: ReadonlyMap<string, V1ModelService>) {
  const { t } = useI18n();
  const [query, setQuery] = useState("");
  const [scope, setScope] = useState<Scope | null>(null);
  const container = useRef<HTMLDivElement>(null);
  const filtered = Boolean(query.trim() || scope);
  const key = (service: string, upstream: string, wire: string) =>
    JSON.stringify([service, wire === "gemini" ? upstream.replace(/^models\//, "") : upstream, wire]);
  // Use the live catalog. The last discovery can predate an edit or a removal.
  const registrations = useMemo(() => {
    const active = new Map<string, V1Model>();
    for (const model of models) {
      if (model.service_id) active.set(key(model.service_id, model.spec.model, model.spec.wire), model);
    }
    return active;
  }, [models]);
  useLayoutEffect(() => {
    if (!scope) return;
    container.current?.scrollIntoView({ block: "center" });
    container.current?.querySelector("input")?.focus({ preventScroll: true });
  }, [scope]);
  const showLinked = (service: V1ModelService, model?: V1Model, blocked = false) => {
    setQuery("");
    setScope({ service, model, blocked });
  };
  const reset = () => { setScope(null); setQuery(""); };
  const visible = useMemo(() => {
    if (!filtered) return models;
    const scoped = !scope ? models : models.filter(model => model.service_id === scope.service.id &&
      (!scope.model || model.id === scope.model.id));
    if (!query.trim()) return scoped;
    const matches = catalogSearch(query);
    return scoped.filter((model) => matches(
      modelLabel(model, true, model.service_id ? services.get(model.service_id)?.name : undefined),
      model.spec.auth === "chatgpt" ? t("models.sourceChatgpt") : t("models.sourceApi"),
      wireLabel(model.spec.wire),
    ));
  }, [models, services, query, filtered, scope, t]);

  const filter = models.length >= 5 || query || scope ? (
    <div ref={container} className="cy-model-list-search">
      {scope && <div className="cy-service-scope">
        <button type="button" className="cy-btn cy-btn-sm" aria-label={t("v1.servicesShowAll")} onClick={reset}>
          <span>{services.get(scope.service.id)?.name ?? scope.service.name}
            {scope.model && " · " + scope.model.spec.model}</span>
          <IconX size={12}/>
        </button>
        {scope.blocked && <span role="status">{t("v1.servicesDeleteBlocked")}</span>}
      </div>}
      <ModelFilter query={query} onQuery={setQuery} count={visible.length} total={models.length}
        onKeyDown={event => {
          if (event.key === "Escape" && scope) { event.preventDefault(); event.stopPropagation(); reset(); }
        }}/>
    </div>
  ) : null;
  return {
    visible, filtered, filter, reset, showLinked,
    registered: (serviceId: string, upstream: string, wire: string) => registrations.get(key(serviceId, upstream, wire)),
  };
}

export function ModelFilter({
  query, onQuery, count, total, picker, listId, activeId, onKeyDown,
}: {
  query: string;
  onQuery: (value: string) => void;
  count: number;
  total: number;
  picker?: boolean;
  listId?: string;
  activeId?: string;
  onKeyDown?: KeyboardEventHandler<HTMLInputElement>;
}) {
  const { t } = useI18n();
  const inputRef = useRef<HTMLInputElement>(null);
  const placeholder = t(picker ? "chat.searchModelCli" : "chat.searchModel");
  return (
    <div className="cy-model-filter">
      <div className="cy-target-search">
        <IconSearch size={14} className="cy-target-search-icon" />
        <input
          ref={inputRef}
          className="cy-target-search-input"
          role={listId ? "combobox" : "searchbox"}
          aria-expanded={listId ? true : undefined}
          aria-controls={listId}
          aria-activedescendant={activeId}
          aria-autocomplete={listId ? "list" : undefined}
          autoFocus={Boolean(listId)}
          spellCheck={false}
          placeholder={placeholder}
          aria-label={placeholder}
          value={query}
          onChange={(e) => onQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing || e.keyCode === 229) return;
            if (e.key === "Escape" && query) {
              e.preventDefault();
              e.stopPropagation();
              onQuery("");
              return;
            }
            onKeyDown?.(e);
          }}
        />
        <span className="cy-model-filter-count cy-tabular" role="status">{count} / {total}</span>
        {query && (
          <button type="button" className="cy-target-search-clear" aria-label={t("common.clear")}
            onClick={() => { onQuery(""); inputRef.current?.focus(); }}>
            <IconX size={12} />
          </button>
        )}
      </div>
      {count === 0 && <div className="cy-popover-empty" role="status">{t("chat.noModelMatches")}</div>}
    </div>
  );
}
