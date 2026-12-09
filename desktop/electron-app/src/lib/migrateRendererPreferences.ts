const migratedKey = "subwake-preferences-migrated-v1";
const preferenceKeys = new Set([
  "dot-session", "quick-session", "dot-target", "aside-mode", "theme",
  "sidebar-open", "active-page", "sidebar-w", "inspector-w", "ui-scale",
  "chat-density", "locale", "prism-settings", "default-policy", "chat-extras",
  "sidebar-collapsed",
]);

function renamedKey(key: string): string | undefined {
  if (key.startsWith("codey-draft:codey-history:")) {
    return "subwake-draft:subwake-history:" + key.slice("codey-draft:codey-history:".length);
  }
  if (key.startsWith("codey-draft:") || key.startsWith("codey:svg-notes:")) {
    return "subwake" + key.slice("codey".length);
  }
  if (key.startsWith("codey-") && preferenceKeys.has(key.slice("codey-".length))) {
    return "subwake-" + key.slice("codey-".length);
  }
}

export function migrateRendererPreferences(getStorage: () => Storage = () => window.localStorage) {
  try {
    const storage = getStorage();
    if (storage.getItem(migratedKey) !== null) return;
    // Storage can reorder keys after a write. Snapshot them before copying.
    const keys = Array.from({ length: storage.length }, (_, i) => storage.key(i));
    for (const key of keys) {
      if (!key) continue;
      const next = renamedKey(key);
      if (!next || storage.getItem(next) !== null) continue;
      const previous = storage.getItem(key);
      if (previous !== null) {
        const value = next === "subwake-active-page" && previous === "codey" ? "subwake" : previous;
        storage.setItem(next, value);
      }
    }
    // The old profile remains intact. A sent/cleared draft must stay cleared.
    storage.setItem(migratedKey, "1");
  } catch {
    // Storage may be unavailable or full. Preserve old data and allow a retry.
  }
}
