/** Shared by Settings and the editor so both honour the reviewed import receipt. */
export function legacyStatusMeta(status: string) {
  const key = status.trim().toLowerCase();
  switch (key) {
    case "ready":
      return { label: "v1.legacyReady", tone: "active", eligible: true } as const;
    case "requires_credential":
      // A model can be registered without copying its old credentials.
      return { label: "v1.legacyStatusNeedsConfig", tone: "warn", eligible: true } as const;
    case "imported":
    case "created":
    case "updated":
      return { label: "v1.legacyStatusImported", tone: "done", eligible: false } as const;
    case "reused":
    case "existing":
    case "already_registered":
    case "already_imported":
      return { label: "v1.legacyStatusReused", tone: "active", eligible: false } as const;
    case "skipped":
      return { label: "v1.legacyStatusSkipped", tone: "idle", eligible: false } as const;
    default:
      return { label: "v1.harnessStatusNeedsConfig", tone: "warn", eligible: false } as const;
  }
}


// Only translate known validation errors. Valid paths and model identifiers
// in the receipt are user data and must remain verbatim.
export function legacyRowText(entry: { name: string; status: string; detail: string }, t: (key: string, values?: Record<string, number>) => string) {
  if (entry.status !== "requires_configuration") return entry;
  const row = /^entry (\d+)$/.exec(entry.name);
  const name = row ? t("v1.legacyRow", { n: Number(row[1]) }) : entry.name;
  let detail = entry.detail;
  switch (detail) {
    case "legacy model ID is missing": detail = t("v1.legacyModelMissing"); break;
    case "legacy model URL is missing":
    case "legacy model URL is invalid":
    case "invalid model API URL":
    case "model URL must be HTTP(S) without credentials, query or fragment":
      detail = t("v1.legacyAddressInvalid"); break;
    case "legacy project cwd is missing":
    case "legacy project cwd must be absolute": detail = t("v1.legacyDirectoryInvalid"); break;
    case "old project directory is unavailable": detail = t("v1.legacyFolderUnavailable"); break;
    case "remote model endpoints require HTTPS; HTTP is supported on loopback":
      detail = t("v1.legacyRemoteHttp"); break;
    case "legacy model settings are invalid": detail = t("v1.legacyInvalidSpec"); break;
    case "project and Subwake storage must be separate directories": detail = t("v1.legacyStorageOverlap"); break;
  }
  return { name, detail };
}

export function hasImportableEntries(entries: readonly { status: string }[]) {
  return entries.some((entry) => legacyStatusMeta(entry.status).eligible);
}
