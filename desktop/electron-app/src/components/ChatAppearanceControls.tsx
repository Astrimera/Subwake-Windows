import React from "react";
import { useI18n } from "../i18n";
import {
  ACCENT_COLOR_PRESETS,
  DEFAULT_ACCENT_COLOR,
  type ChatStyle,
} from "../lib/appearanceSettings";
import { cn } from "../lib/format";
import { handleRadioKeyDown } from "../lib/radioGroup";
import { IconRefresh } from "./Icons";

export interface ChatAppearance {
  chatStyle: ChatStyle;
  onChangeChatStyle: (style: ChatStyle) => void;
  accentColor: string | null;
  onChangeAccentColor: (hex: string | null) => void;
}

const styles = [
  { value: "minimal", label: "settings.chatStyleMinimal" },
  { value: "classic", label: "settings.chatStyleClassic" },
] as const;
const presets = ACCENT_COLOR_PRESETS.map((preset) => ({ ...preset, value: preset.hex }));

export function ChatAppearanceControls({
  chatStyle, onChangeChatStyle, accentColor, onChangeAccentColor, compact = false, part,
}: ChatAppearance & { compact?: boolean; part?: "style" | "accent" }) {
  const { t } = useI18n();
  const selectedPreset = presets.findIndex((preset) => preset.hex === accentColor);
  const automatic = accentColor === null;
  const custom = !automatic && selectedPreset < 0;
  const colorLabel = t("settings.accentColorLabel");
  const styleLabel = t("settings.chatStyleLabel");

  const reset = automatic ? (
    <span className="cy-accent-automatic">{t("settings.accentAutomatic")}</span>
  ) : (
    <button
      type="button"
      className={compact ? "cy-tb-prism-link" : "cy-btn cy-btn-ghost cy-btn-sm"}
      onClick={() => onChangeAccentColor(null)}
    >
      {!compact && <IconRefresh size={12} />}
      {t("settings.accentReset")}
    </button>
  );

  return (
    <>
      {part !== "accent" && <div className={compact ? "cy-tb-appearance-sec" : "cy-setting-row cy-settings-chat-style"}>
        {compact ? (
          <div className="cy-tb-appearance-head">{styleLabel}</div>
        ) : (
          <div className="cy-setting-info">
            <span className="cy-setting-label" data-setting="chat-style">{styleLabel}</span>
            <span className="cy-setting-desc">{t("settings.chatStyleDesc")}</span>
          </div>
        )}
        <div className="cy-chat-style-picker" role="radiogroup" aria-label={styleLabel}>
          {styles.map((option, index) => (
            <button
              key={option.value}
              type="button"
              role="radio"
              aria-checked={chatStyle === option.value}
              tabIndex={chatStyle === option.value ? 0 : -1}
              data-style={option.value}
              onClick={() => onChangeChatStyle(option.value)}
              onKeyDown={(e) => handleRadioKeyDown(e, styles, index, onChangeChatStyle)}
            >
              <span className="cy-chat-style-preview" aria-hidden="true" />
              {t(option.label)}
            </button>
          ))}
        </div>
      </div>}
      {part !== "style" && <div className={compact ? "cy-tb-appearance-sec" : "cy-setting-row cy-settings-accent-row"}>
        {compact ? (
          <div className="cy-tb-appearance-head">
            <span>{colorLabel}</span>
            {reset}
          </div>
        ) : (
          <div className="cy-settings-accent-top">
            <div className="cy-setting-info">
              <span className="cy-setting-label" data-setting="accent">{colorLabel}</span>
              <span className="cy-setting-desc">{t("settings.accentColorDesc")}</span>
            </div>
            <div className="cy-settings-accent-meta">
              {accentColor && (
                <span className="cy-settings-accent-hex-chip cy-tabular">
                  <span className="cy-settings-accent-preview-dot" />
                  <span>{accentColor.toUpperCase()}</span>
                </span>
              )}
              {reset}
            </div>
          </div>
        )}
        <div className={compact ? "cy-tb-accent-swatches" : "cy-settings-accent-swatches"}
          role="radiogroup" aria-label={colorLabel}>
          {presets.map((preset, index) => (
            <button
              key={preset.id}
              type="button"
              role="radio"
              aria-checked={selectedPreset === index}
              tabIndex={index === Math.max(0, selectedPreset) ? 0 : -1}
              className={cn("cy-accent-dot", selectedPreset === index && "is-active")}
              style={{ backgroundColor: preset.hex }}
              title={t(preset.labelKey)}
              aria-label={t(preset.labelKey)}
              onClick={() => onChangeAccentColor(preset.hex)}
              onKeyDown={(e) => handleRadioKeyDown(e, presets, index, onChangeAccentColor)}
            />
          ))}
          <label
            className={cn("cy-accent-dot cy-accent-dot-custom", custom && "is-active")}
            title={t("settings.accentCustom") + (custom ? ` (${accentColor.toUpperCase()})` : "")}
          >
            <input
              type="color"
              value={accentColor ?? DEFAULT_ACCENT_COLOR}
              className="cy-accent-color-input"
              aria-label={t("settings.accentCustom")}
              onChange={(e) => onChangeAccentColor(e.target.value)}
            />
          </label>
        </div>
      </div>}
    </>
  );
}
