import type { V1ChatSettings, V1ExtensionsCatalog, V1Role } from "../types/protocol";

export type CatalogGroup = "skills" | "mcp_servers";
export type ExtensionGroup = CatalogGroup | "plugins";

export const extensionDraftKeys = [
  "role_id", "skills", "mcp_servers", "plugins", "manual_skills", "manual_mcp_servers",
] as const;

export function restoreExtensionChoices(saved: Partial<V1ChatSettings> | null) {
  const result: Partial<V1ChatSettings> = {};
  if (typeof saved?.role_id === "string" && saved.role_id) result.role_id = saved.role_id;
  for (const group of ["skills", "mcp_servers", "plugins"] as const) {
    const ids = saved?.[group];
    if (Array.isArray(ids)) {
      result[group] = [...new Set(ids.filter((id) => typeof id === "string" && id.length > 0))];
    }
  }
  if (saved?.manual_mcp_servers) result.manual_mcp_servers = true;
  if (saved?.manual_skills) result.manual_skills = true;
  return result;
}

export function missingExtensions(settings: V1ChatSettings, catalog: V1ExtensionsCatalog) {
  const groups = ["skills", "mcp_servers", "plugins"] as const;
  return groups.flatMap((group) => (settings[group] ?? [])
    .filter((id) => !catalog[group].some((item) => item.id === id))
    .map((id) => ({ group, id })));
}

export function catalogChoices(
  settings: V1ChatSettings,
  catalog: V1ExtensionsCatalog,
  role: V1Role | null,
  group: CatalogGroup,
  coordinator: boolean
) {
  const direct = new Set(settings[group]);
  const included = new Map<string, string>();
  for (const plugin of catalog.plugins) {
    if (!settings.plugins.includes(plugin.id)) continue;
    for (const id of plugin[group] || []) included.set(id, plugin.name);
  }
  if (role) for (const id of role[group] || []) included.set(id, role.name);
  // Match runtime_catalog. Project skills and the Codex configuration
  // are separate sources, independent of the installed Subwake catalog.
  const canInherit = !settings.role_id && !included.size && !(coordinator && group === "mcp_servers");
  const automatic = canInherit && !direct.size && !settings[`manual_${group}`];
  return { direct, included, canInherit, automatic };
}

export function setCatalogMode(
  settings: V1ChatSettings, group: CatalogGroup, automatic: boolean
): V1ChatSettings {
  return {
    ...settings,
    [group]: automatic ? [] : settings[group],
    [`manual_${group}`]: !automatic,
  };
}

export function toggleExtension(
  settings: V1ChatSettings, catalog: V1ExtensionsCatalog, group: ExtensionGroup, id: string
): V1ChatSettings {
  const list = settings[group];
  const remove = list.includes(id);
  const next = {
    ...settings,
    [group]: remove ? list.filter((item) => item !== id) : [...list, id],
  };
  if (catalog.manual_selection) {
    if (group !== "plugins") {
      next[`manual_${group}`] = true;
    } else if (remove) {
      // Removing the final provider must not re-enable its own entries.
      const plugin = catalog.plugins.find((item) => item.id === id);
      if (plugin?.skills?.length) next.manual_skills = true;
      if (plugin?.mcp_servers?.length) next.manual_mcp_servers = true;
    }
  }
  return next;
}
