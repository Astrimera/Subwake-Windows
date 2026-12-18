import React, { useEffect, useMemo, useState } from "react";
import { useI18n } from "../i18n";
import { cn } from "../lib/format";
import {
  MAX_PROMPT_INJECTION_BYTES,
  PROMPT_INJECTION_LAYERS,
  estimatePromptMetrics,
  isPresetActiveForChat,
  normalizeChatPromptInjection,
  normalizePromptInjectionSettings,
  summarizeActivePromptInjection,
  togglePresetForChat,
} from "../lib/promptInjection";
import type {
  V1ChatPromptInjection,
  V1PromptInjectionLayer,
  V1PromptInjectionPreset,
  V1PromptInjectionSettings,
} from "../types/protocol";
import {
  IconCheck,
  IconExternalLink,
  IconSave,
  IconSparkles,
  IconX,
} from "./Icons";

export interface ComposerPromptInjectionPopoverProps {
  globalSettings: V1PromptInjectionSettings | null | undefined;
  chatInjection: V1ChatPromptInjection | null | undefined;
  canEditChatSettings: boolean;
  oneShotPrefix: string;
  onChangeOneShotPrefix: (next: string) => void;
  onSaveChatInjection?: (next: V1ChatPromptInjection) => Promise<void> | void;
  onOpenSettings?: () => void;
  onClose: () => void;
  closingProps?: Record<string, unknown>;
}

function layerShort(layer: V1PromptInjectionLayer): string {
  switch (layer) {
    case "developer":
      return "Developer";
    case "agents_md":
      return "AGENTS.md";
    case "user_prefix":
      return "Prefix";
  }
}

export function ComposerPromptInjectionPopover({
  globalSettings,
  chatInjection,
  canEditChatSettings,
  oneShotPrefix,
  onChangeOneShotPrefix,
  onSaveChatInjection,
  onOpenSettings,
  onClose,
  closingProps,
}: ComposerPromptInjectionPopoverProps) {
  const { t } = useI18n();
  const globalNorm = useMemo(
    () => normalizePromptInjectionSettings(globalSettings),
    [globalSettings]
  );
  const chatNorm = useMemo(
    () => normalizeChatPromptInjection(chatInjection),
    [chatInjection]
  );

  const [customDraft, setCustomDraft] = useState(chatNorm.content);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    setCustomDraft(chatNorm.content);
  }, [chatNorm.content]);

  const summary = useMemo(
    () => summarizeActivePromptInjection(globalNorm, chatNorm, oneShotPrefix),
    [chatNorm, globalNorm, oneShotPrefix]
  );

  const customDirty = customDraft !== chatNorm.content;
  const customMetrics = useMemo(() => estimatePromptMetrics(customDraft), [customDraft]);
  const oneShotMetrics = useMemo(() => estimatePromptMetrics(oneShotPrefix), [oneShotPrefix]);
  const customTooLarge = customMetrics.bytes > MAX_PROMPT_INJECTION_BYTES;
  const oneShotTooLarge = oneShotMetrics.bytes > MAX_PROMPT_INJECTION_BYTES;

  const commitChat = async (next: V1ChatPromptInjection) => {
    if (!onSaveChatInjection || saving) return;
    setSaving(true);
    try {
      await onSaveChatInjection(next);
    } finally {
      setSaving(false);
    }
  };

  const handleToggleInheritGlobal = () => {
    void commitChat({
      ...chatNorm,
      content: customDraft,
      inherit_global: !chatNorm.inherit_global,
    });
  };

  const handleTogglePreset = (preset: V1PromptInjectionPreset) => {
    const toggled = togglePresetForChat(
      { ...chatNorm, content: customDraft },
      preset
    );
    void commitChat(toggled);
  };

  const handleToggleChatCustom = () => {
    void commitChat({
      ...chatNorm,
      content: customDraft,
      enabled: !chatNorm.enabled,
    });
  };

  const handleChangeChatLayer = (layer: V1PromptInjectionLayer) => {
    void commitChat({
      ...chatNorm,
      content: customDraft,
      layer,
    });
  };

  const handleSaveCustomText = () => {
    if (customTooLarge) return;
    void commitChat({
      ...chatNorm,
      enabled: customDraft.trim().length > 0 ? true : chatNorm.enabled,
      content: customDraft,
    });
  };

  const globalHasContent = globalNorm.enabled && globalNorm.content.trim().length > 0;

  return (
    <div
      {...(closingProps || {})}
      className="cy-popover-menu cy-popover-prompt-injection"
      role="dialog"
      aria-label={t("promptInjection.popoverTitle")}
    >
      {/* Header */}
      <div className="cy-pi-pop-head">
        <div className="cy-pi-pop-title-row">
          <IconSparkles size={14} className="cy-pi-pop-icon" />
          <span className="cy-pi-pop-title">{t("promptInjection.popoverTitle")}</span>
          {summary.activeCount > 0 ? (
            <span className="cy-pi-pop-badge cy-tabular">
              {t("promptInjection.activeCount", { count: summary.activeCount })}
            </span>
          ) : null}
        </div>
        <div className="cy-pi-pop-head-actions">
          {onOpenSettings ? (
            <button
              type="button"
              className="cy-pi-pop-link"
              onClick={() => {
                onClose();
                onOpenSettings();
              }}
            >
              <span>{t("promptInjection.manageGlobal")}</span>
              <IconExternalLink size={11} />
            </button>
          ) : null}
          <button
            type="button"
            className="cy-pi-pop-close"
            onClick={onClose}
            aria-label={t("common.close")}
          >
            <IconX size={13} />
          </button>
        </div>
      </div>

      <div className="cy-pi-pop-scroll">
        {/* Section 1: One-shot next-turn prefix */}
        <div className="cy-pi-pop-section">
          <div className="cy-pi-pop-sec-head">
            <span className="cy-popover-section-label">
              {t("promptInjection.oneShotTitle")}
            </span>
            <div className="cy-pi-pop-sec-right">
              {oneShotPrefix.trim().length > 0 ? (
                <>
                  <span
                    className={cn(
                      "cy-pi-metrics cy-tabular",
                      oneShotTooLarge && "is-error"
                    )}
                  >
                    ~{oneShotMetrics.approxTokens} tok
                  </span>
                  <button
                    type="button"
                    className="cy-pi-pop-clear"
                    onClick={() => onChangeOneShotPrefix("")}
                  >
                    {t("common.clear")}
                  </button>
                </>
              ) : null}
            </div>
          </div>
          <textarea
            className="cy-pi-pop-textarea"
            rows={2}
            placeholder={t("promptInjection.oneShotPlaceholder")}
            value={oneShotPrefix}
            onChange={(e) => onChangeOneShotPrefix(e.target.value)}
          />
          {oneShotTooLarge ? (
            <div className="cy-pi-field-error">{t("promptInjection.contentTooLarge")}</div>
          ) : null}
        </div>

        {canEditChatSettings ? (
          <>
            <div className="cy-popover-divider" />

            {/* Section 2: Inherit Global */}
            <div className="cy-pi-pop-section">
              <div className="cy-pi-pop-toggle-row">
                <div className="cy-pi-pop-toggle-copy">
                  <span className="cy-pi-pop-row-label">
                    {t("promptInjection.inheritGlobal")}
                  </span>
                  <span className="cy-pi-pop-row-hint">
                    {globalHasContent
                      ? t("promptInjection.globalActiveHint", {
                          layer: layerShort(globalNorm.layer),
                        })
                      : t("promptInjection.globalInactiveHint")}
                  </span>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={chatNorm.inherit_global}
                  className="cy-switch cy-switch-sm"
                  disabled={saving}
                  onClick={handleToggleInheritGlobal}
                >
                  <span className="cy-switch-thumb" />
                </button>
              </div>
            </div>

            {/* Section 3: Preset Quick Toggles */}
            {globalNorm.presets.length > 0 ? (
              <>
                <div className="cy-popover-divider" />
                <div className="cy-pi-pop-section">
                  <div className="cy-pi-pop-sec-head">
                    <span className="cy-popover-section-label">
                      {t("promptInjection.presetsTitle")}
                    </span>
                    <span className="cy-pi-metrics cy-tabular">
                      {summary.activePresetCount}/{globalNorm.presets.length}
                    </span>
                  </div>
                  <div className="cy-pi-pop-presets">
                    {globalNorm.presets.map((preset) => {
                      const active = isPresetActiveForChat(chatNorm, preset);
                      return (
                        <button
                          key={preset.id}
                          type="button"
                          role="switch"
                          aria-checked={active}
                          disabled={saving}
                          className={cn(
                            "cy-pi-pop-preset-row",
                            active && "is-active"
                          )}
                          title={preset.description || preset.content.slice(0, 140)}
                          onClick={() => handleTogglePreset(preset)}
                        >
                          <span className="cy-pi-pop-preset-check" aria-hidden="true">
                            {active ? <IconCheck size={11} /> : null}
                          </span>
                          <span className="cy-pi-pop-preset-name">{preset.name}</span>
                          <span className={cn("cy-pi-layer-tag is-xs", `is-${preset.layer}`)}>
                            {layerShort(preset.layer)}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              </>
            ) : null}

            <div className="cy-popover-divider" />

            {/* Section 4: Per-chat custom injection */}
            <div className="cy-pi-pop-section">
              <div className="cy-pi-pop-toggle-row">
                <div className="cy-pi-pop-toggle-copy">
                  <span className="cy-pi-pop-row-label">
                    {t("promptInjection.chatCustomTitle")}
                  </span>
                  <span className="cy-pi-pop-row-hint">
                    {t("promptInjection.chatCustomHint")}
                  </span>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={chatNorm.enabled}
                  className="cy-switch cy-switch-sm"
                  disabled={saving}
                  onClick={handleToggleChatCustom}
                >
                  <span className="cy-switch-thumb" />
                </button>
              </div>

              <div className="cy-pi-seg is-compact" role="radiogroup">
                {PROMPT_INJECTION_LAYERS.map((layer) => {
                  const active = chatNorm.layer === layer;
                  return (
                    <button
                      key={layer}
                      type="button"
                      role="radio"
                      aria-checked={active}
                      disabled={saving}
                      className={cn("cy-pi-seg-btn", active && "is-active")}
                      onClick={() => handleChangeChatLayer(layer)}
                    >
                      {layerShort(layer)}
                    </button>
                  );
                })}
              </div>

              <textarea
                className="cy-pi-pop-textarea"
                rows={3}
                disabled={saving}
                placeholder={t("promptInjection.chatCustomPlaceholder")}
                value={customDraft}
                onChange={(e) => setCustomDraft(e.target.value)}
              />
              {customTooLarge ? (
                <div className="cy-pi-field-error">{t("promptInjection.contentTooLarge")}</div>
              ) : null}

              <div className="cy-pi-pop-custom-foot">
                <span className="cy-pi-metrics cy-tabular">
                  {t("promptInjection.metrics", {
                    chars: customMetrics.chars,
                    tokens: customMetrics.approxTokens,
                  })}
                </span>
                <button
                  type="button"
                  className="cy-btn cy-btn-primary cy-btn-xs"
                  disabled={!customDirty || saving || customTooLarge}
                  onClick={handleSaveCustomText}
                >
                  <IconSave size={11} />
                  <span>{saving ? t("common.saving") : t("common.save")}</span>
                </button>
              </div>
            </div>
          </>
        ) : null}
      </div>
    </div>
  );
}
