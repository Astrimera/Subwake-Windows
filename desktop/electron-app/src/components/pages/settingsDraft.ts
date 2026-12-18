import { useEffect } from "react";
import type { SettingsSectionId } from "../../lib/settingsSearch";

export type DraftListener = (section: SettingsSectionId, dirty: boolean) => void;

export function useSectionDraft(section: SettingsSectionId, dirty: boolean, notify?: DraftListener) {
  useEffect(() => notify?.(section, dirty), [section, dirty, notify]);
}

export const ruleBytes = (text: string) => new TextEncoder().encode(text.trim()).length;
export const ruleLimit = 4000;

export function isSettingsConflict(error: unknown) {
  return String(error).includes("settings have changed elsewhere");
}
