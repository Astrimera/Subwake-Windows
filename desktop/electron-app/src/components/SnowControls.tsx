import React from "react";
import { useI18n } from "../i18n";
import { handleRadioKeyDown } from "../lib/radioGroup";
import { cn } from "../lib/format";
import { IconCheck, IconSparkles } from "./Icons";

const snowLevels = [
  { value: 0, label: "snowPlay.light" },
  { value: 1, label: "snowPlay.medium" },
  { value: 2, label: "snowPlay.heavy" },
] as const;

export interface SnowControlProps {
  snowDensity: number;
  onChangeSnowDensity: (value: number) => void;
  snowPlayEnabled: boolean;
  onToggleSnowPlay: () => void;
  onClearSnow: () => void;
}

export function SnowControls({ snowDensity, onChangeSnowDensity, snowPlayEnabled, onToggleSnowPlay, onClearSnow }: SnowControlProps) {
  const { t } = useI18n();
  return (
    <div className="cy-christmas-actions">
      <div className="cy-settings-segmented cy-snow-density" role="radiogroup" aria-label={t("snowPlay.density")}>
        {snowLevels.map(({ value, label }) => (
          <button
            type="button"
            key={value}
            role="radio"
            className={cn("cy-settings-seg-btn", snowDensity === value && "is-active")}
            aria-checked={snowDensity === value}
            tabIndex={snowDensity === value ? 0 : -1}
            onKeyDown={(e) => handleRadioKeyDown(e, snowLevels, value, onChangeSnowDensity)}
            onClick={() => onChangeSnowDensity(value)}
          >
            {t(label)}
          </button>
        ))}
      </div>
      <button
        type="button"
        className="cy-btn cy-btn-sm cy-snow-play-action"
        aria-pressed={snowPlayEnabled}
        title={t(snowPlayEnabled ? "snowPlay.playOff" : "snowPlay.playOn")}
        onClick={onToggleSnowPlay}
      >
        {snowPlayEnabled ? <IconCheck size={13} /> : <IconSparkles size={13} />}
        {t("snowPlay.playLabel")}
      </button>
      <button type="button" className="cy-btn cy-btn-sm cy-snow-clear" onClick={onClearSnow}>
        {t("snowPlay.clear")}
      </button>
    </div>
  );
}
