import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  LocalProject,
  NativeAppInfo,
  NativePluginDetail,
  NativePluginMarketplaceEntry,
  NativePluginSummary,
  ResolvedTheme,
} from "../../types/protocol";
import { useI18n } from "../../i18n";
import { desktopBridge, hasDesktopBridge, nativeRpc } from "../../lib/ipc";
import { cn, normalizePath } from "../../lib/format";
import {
  IconAlert,
  IconBook,
  IconCheck,
  IconClock,
  IconDownload,
  IconExternalLink,
  IconFolderOpen,
  IconGlobe,
  IconInfo,
  IconPlug,
  IconPlus,
  IconPuzzle,
  IconRefresh,
  IconSearch,
  IconSparkles,
  IconTrash,
  IconX,
  IconZap,
} from "../Icons";
import "../../styles/ecosystem.css";

export interface PluginsPageProps {
  projects: LocalProject[];
  activeWorkspace: string;
  onNotify?: (msg: string, tone?: "info" | "success" | "error") => void;
}

type PluginsTab = "installed" | "marketplace" | "apps";

interface MarketplaceLoadError {
  marketplacePath: string;
  message: string;
}

interface PluginInstalledRpcResponse {
  marketplaces: NativePluginMarketplaceEntry[];
  marketplaceLoadErrors: MarketplaceLoadError[];
}

interface PluginListRpcResponse {
  marketplaces: NativePluginMarketplaceEntry[];
  marketplaceLoadErrors: MarketplaceLoadError[];
  featuredPluginIds: string[];
}

interface PluginSearchResultItem {
  plugin: NativePluginSummary;
  marketplaceName: string;
  marketplacePath: string | null;
}

interface PluginSearchRpcResponse {
  data: PluginSearchResultItem[];
  nextCursor: string | null;
}

interface PluginInstallRpcResponse {
  authPolicy: string;
  appsNeedingAuth: Array<{ id: string; name: string; installUrl?: string | null }>;
}

interface AppInstalledRuntimeEntry {
  id: string;
  runtimeName: string | null;
  enabled: boolean;
  callable: boolean;
}

interface SelectedPluginRef {
  plugin: NativePluginSummary;
  marketplaceName: string;
  marketplaceDisplayName: string;
  marketplacePath: string | null;
}

interface AuthNoticeBanner {
  pluginName: string;
  apps: Array<{ id: string; name: string; installUrl?: string | null }>;
}

interface DisplayAppCard {
  id: string;
  name: string;
  description: string | null;
  logoUrl: string | null;
  logoUrlDark: string | null;
  developer: string | null;
  category: string | null;
  externalUrl: string | null;
  isAccessible: boolean;
  isEnabled: boolean;
  pluginDisplayNames: string[];
}

const BUILTIN_MARKETPLACE_NAMES = new Set([
  "openai-curated",
  "openai-bundled",
  "openai-curated-remote",
]);

const HEX_COLOR_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;

function isHttpsUrl(raw: string | null | undefined): raw is string {
  if (!raw || typeof raw !== "string") return false;
  const trimmed = raw.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "https:";
  } catch {
    return false;
  }
}

function sanitizeHexColor(raw: string | null | undefined): string | null {
  if (!raw || typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return HEX_COLOR_RE.test(trimmed) ? trimmed : null;
}

function errorMessage(err: unknown): string {
  if (err instanceof Error && err.message) return err.message;
  if (typeof err === "string" && err) return err;
  return String(err ?? "");
}

function getMonogram(label: string): string {
  const clean = label.trim();
  if (!clean) return "?";
  const words = clean.split(/[\s\-_/@]+/).filter(Boolean);
  if (words.length >= 2 && /^[A-Za-z0-9]/.test(words[0]) && /^[A-Za-z0-9]/.test(words[1])) {
    return (words[0][0] + words[1][0]).toUpperCase();
  }
  return Array.from(clean).slice(0, 2).join("").toUpperCase();
}

function pluginDisplayName(plugin: NativePluginSummary): string {
  return plugin.interface?.displayName?.trim() || plugin.name;
}

function pluginShortDescription(plugin: NativePluginSummary): string {
  return (
    plugin.interface?.shortDescription?.trim() ||
    plugin.interface?.longDescription?.trim() ||
    ""
  );
}

function pluginSelectionKey(marketplaceName: string, pluginId: string): string {
  return `${marketplaceName}::${pluginId}`;
}

function matchesPluginQuery(
  plugin: NativePluginSummary,
  marketplaceName: string,
  queryLower: string
): boolean {
  if (!queryLower) return true;
  const haystack = [
    plugin.id,
    plugin.name,
    plugin.interface?.displayName,
    plugin.interface?.shortDescription,
    plugin.interface?.longDescription,
    plugin.interface?.developerName,
    plugin.interface?.category,
    marketplaceName,
    ...(plugin.keywords || []),
    ...(plugin.interface?.capabilities || []),
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
  return haystack.includes(queryLower);
}

function formatScheduleTag(schedule: Record<string, unknown>): string {
  const kind = typeof schedule.type === "string" ? schedule.type : "";
  const time = typeof schedule.time === "string" ? schedule.time : "";
  const days = Array.isArray(schedule.days)
    ? schedule.days.filter((d): d is string => typeof d === "string")
    : [];
  if (kind === "hourly") {
    const hours =
      typeof schedule.intervalHours === "number" ? schedule.intervalHours : 1;
    return days.length > 0 ? `${hours}h · ${days.join(", ")}` : `${hours}h`;
  }
  if (kind === "weekly" && days.length > 0) {
    return time ? `${days.join(", ")} · ${time}` : days.join(", ");
  }
  if (kind && time) {
    return `${kind} · ${time}`;
  }
  return kind || time || "";
}

function useResolvedTheme(): ResolvedTheme {
  const [theme, setTheme] = useState<ResolvedTheme>(() =>
    typeof document !== "undefined" &&
    document.documentElement.getAttribute("data-theme") === "light"
      ? "light"
      : "dark"
  );

  useEffect(() => {
    if (typeof document === "undefined" || typeof MutationObserver === "undefined") {
      return;
    }
    const root = document.documentElement;
    const sync = () => {
      setTheme(root.getAttribute("data-theme") === "light" ? "light" : "dark");
    };
    sync();
    const observer = new MutationObserver(sync);
    observer.observe(root, { attributes: true, attributeFilter: ["data-theme"] });
    return () => observer.disconnect();
  }, []);

  return theme;
}

interface EntityAvatarProps {
  label: string;
  logoUrl?: string | null;
  logoUrlDark?: string | null;
  brandColor?: string | null;
  theme: ResolvedTheme;
  size?: "md" | "lg";
}

function EntityAvatar({
  label,
  logoUrl,
  logoUrlDark,
  brandColor,
  theme,
  size = "md",
}: EntityAvatarProps) {
  const preferredUrl =
    theme === "dark"
      ? isHttpsUrl(logoUrlDark)
        ? logoUrlDark
        : isHttpsUrl(logoUrl)
          ? logoUrl
          : null
      : isHttpsUrl(logoUrl)
        ? logoUrl
        : isHttpsUrl(logoUrlDark)
          ? logoUrlDark
          : null;

  const [imgFailed, setImgFailed] = useState(false);

  useEffect(() => {
    setImgFailed(false);
  }, [preferredUrl]);

  const safeColor = sanitizeHexColor(brandColor);
  const style =
    !preferredUrl || imgFailed
      ? safeColor
        ? ({
            borderColor: `${safeColor}55`,
            background: `${safeColor}1f`,
            color: safeColor,
          } as React.CSSProperties)
        : undefined
      : undefined;

  return (
    <span
      className={cn("cy-plugin-avatar", size === "lg" && "cy-plugin-avatar-lg")}
      style={style}
      aria-hidden="true"
    >
      {preferredUrl && !imgFailed ? (
        <img
          src={preferredUrl}
          alt=""
          loading="lazy"
          referrerPolicy="no-referrer"
          onError={() => setImgFailed(true)}
        />
      ) : (
        getMonogram(label)
      )}
    </span>
  );
}

export function PluginsPage({
  projects,
  activeWorkspace,
  onNotify,
}: PluginsPageProps) {
  const { t } = useI18n();
  const theme = useResolvedTheme();

  const [activeTab, setActiveTab] = useState<PluginsTab>("installed");
  const [searchQuery, setSearchQuery] = useState("");

  // Installed tab state
  const [installedMarketplaces, setInstalledMarketplaces] = useState<
    NativePluginMarketplaceEntry[]
  >([]);
  const [installedErrors, setInstalledErrors] = useState<MarketplaceLoadError[]>([]);
  const [installedLoading, setInstalledLoading] = useState(false);
  const [installedFetchError, setInstalledFetchError] = useState("");

  // Marketplace tab state
  const [catalogMarketplaces, setCatalogMarketplaces] = useState<
    NativePluginMarketplaceEntry[]
  >([]);
  const [catalogErrors, setCatalogErrors] = useState<MarketplaceLoadError[]>([]);
  const [featuredIds, setFeaturedIds] = useState<Set<string>>(() => new Set());
  const [catalogLoading, setCatalogLoading] = useState(false);
  const [catalogFetchError, setCatalogFetchError] = useState("");
  const [catalogLoadedOnce, setCatalogLoadedOnce] = useState(false);

  // Remote search state (Marketplace tab)
  const [remoteSearchResults, setRemoteSearchResults] = useState<PluginSearchResultItem[]>([]);
  const [remoteSearching, setRemoteSearching] = useState(false);

  // Marketplace management actions
  const [marketplaceSource, setMarketplaceSource] = useState("");
  const [addingMarketplace, setAddingMarketplace] = useState(false);
  const [upgradingMarketplaces, setUpgradingMarketplaces] = useState(false);
  const [removingMarketplaceName, setRemovingMarketplaceName] = useState<string | null>(
    null
  );

  // Apps tab state
  const [appCatalog, setAppCatalog] = useState<NativeAppInfo[]>([]);
  const [installedApps, setInstalledApps] = useState<AppInstalledRuntimeEntry[]>([]);
  const [appsLoading, setAppsLoading] = useState(false);
  const [appsFetchError, setAppsFetchError] = useState("");
  const [appsLoadedOnce, setAppsLoadedOnce] = useState(false);

  // Selected plugin detail drawer state
  const [selectedRef, setSelectedRef] = useState<SelectedPluginRef | null>(null);
  const [detail, setDetail] = useState<NativePluginDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState("");

  // Install/Uninstall mutation state
  const [mutatingPluginKey, setMutatingPluginKey] = useState<string | null>(null);
  const [authNotice, setAuthNotice] = useState<AuthNoticeBanner | null>(null);

  // Load errors disclosure
  const [showLoadErrors, setShowLoadErrors] = useState(false);

  const mountedRef = useRef(true);
  const detailSeqRef = useRef(0);
  const searchSeqRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Deduplicated cwds derived from activeWorkspace + registered projects
  const cwds = useMemo(() => {
    const seen = new Set<string>();
    const list: string[] = [];
    const push = (raw: string | undefined | null) => {
      const trimmed = (raw || "").trim();
      if (!trimmed) return;
      const key = normalizePath(trimmed);
      if (!key || seen.has(key)) return;
      seen.add(key);
      list.push(trimmed);
    };
    push(activeWorkspace);
    for (const project of projects) {
      push(project.cwd);
    }
    return list;
  }, [activeWorkspace, projects]);

  const openSafeHttps = useCallback(
    async (url: string) => {
      if (!isHttpsUrl(url)) return;
      try {
        await desktopBridge.openExternal(url);
      } catch (err) {
        onNotify?.(errorMessage(err), "error");
      }
    },
    [onNotify]
  );

  const loadInstalled = useCallback(async () => {
    if (!hasDesktopBridge()) return;
    setInstalledLoading(true);
    setInstalledFetchError("");
    try {
      const params = cwds.length > 0 ? { cwds } : {};
      const res = await nativeRpc<PluginInstalledRpcResponse>("plugin/installed", params);
      if (!mountedRef.current) return;
      setInstalledMarketplaces(Array.isArray(res?.marketplaces) ? res.marketplaces : []);
      setInstalledErrors(
        Array.isArray(res?.marketplaceLoadErrors) ? res.marketplaceLoadErrors : []
      );
    } catch (err) {
      if (!mountedRef.current) return;
      setInstalledFetchError(errorMessage(err));
    } finally {
      if (mountedRef.current) setInstalledLoading(false);
    }
  }, [cwds]);

  const loadMarketplace = useCallback(
    async (forceRefetch = false) => {
      if (!hasDesktopBridge()) return;
      setCatalogLoading(true);
      setCatalogFetchError("");
      try {
        const params =
          cwds.length > 0 ? { cwds, forceRefetch } : { forceRefetch };
        const res = await nativeRpc<PluginListRpcResponse>("plugin/list", params);
        if (!mountedRef.current) return;
        setCatalogMarketplaces(Array.isArray(res?.marketplaces) ? res.marketplaces : []);
        setCatalogErrors(
          Array.isArray(res?.marketplaceLoadErrors) ? res.marketplaceLoadErrors : []
        );
        setFeaturedIds(
          new Set(Array.isArray(res?.featuredPluginIds) ? res.featuredPluginIds : [])
        );
        setCatalogLoadedOnce(true);
      } catch (err) {
        if (!mountedRef.current) return;
        setCatalogFetchError(errorMessage(err));
      } finally {
        if (mountedRef.current) setCatalogLoading(false);
      }
    },
    [cwds]
  );

  const loadApps = useCallback(async (forceRefetch = false) => {
    if (!hasDesktopBridge()) return;
    setAppsLoading(true);
    setAppsFetchError("");
    try {
      const fetchAllApps = async (): Promise<NativeAppInfo[]> => {
        const collected: NativeAppInfo[] = [];
        let cursor: string | null = null;
        for (let page = 0; page < 5; page += 1) {
          const params: Record<string, unknown> = { forceRefetch };
          if (cursor) params.cursor = cursor;
          const res = await nativeRpc<{
            data: NativeAppInfo[];
            nextCursor: string | null;
          }>("app/list", params);
          if (Array.isArray(res?.data)) {
            collected.push(...res.data);
          }
          if (!res?.nextCursor) break;
          cursor = res.nextCursor;
        }
        return collected;
      };

      const [listOutcome, installedOutcome] = await Promise.allSettled([
        fetchAllApps(),
        nativeRpc<{ apps: AppInstalledRuntimeEntry[] }>("app/installed", {}),
      ]);

      if (!mountedRef.current) return;

      if (listOutcome.status === "fulfilled") {
        setAppCatalog(listOutcome.value);
      }
      if (installedOutcome.status === "fulfilled") {
        setInstalledApps(
          Array.isArray(installedOutcome.value?.apps)
            ? installedOutcome.value.apps
            : []
        );
      }
      if (listOutcome.status === "rejected" && installedOutcome.status === "rejected") {
        setAppsFetchError(errorMessage(listOutcome.reason));
      } else if (listOutcome.status === "rejected") {
        setAppsFetchError(errorMessage(listOutcome.reason));
      }
      setAppsLoadedOnce(true);
    } catch (err) {
      if (!mountedRef.current) return;
      setAppsFetchError(errorMessage(err));
    } finally {
      if (mountedRef.current) setAppsLoading(false);
    }
  }, []);

  // Initial load for installed plugins
  useEffect(() => {
    void loadInstalled();
  }, [loadInstalled]);

  // Lazy load marketplace tab on activation (or when cwds change while active)
  useEffect(() => {
    if (activeTab === "marketplace") {
      void loadMarketplace(false);
    }
  }, [activeTab, loadMarketplace]);

  // Lazy load apps tab on first activation
  useEffect(() => {
    if (activeTab === "apps" && !appsLoadedOnce) {
      void loadApps(false);
    }
  }, [activeTab, loadApps, appsLoadedOnce]);

  // Subscribe to native app/list/updated notifications
  useEffect(() => {
    if (!hasDesktopBridge()) return;
    const unsubscribe = desktopBridge.onNativeEvent((event) => {
      if (event.kind === "notification" && event.method === "app/list/updated") {
        const data = event.params?.data;
        if (Array.isArray(data)) {
          setAppCatalog(data as NativeAppInfo[]);
        } else {
          void loadApps(false);
        }
      }
    });
    return () => {
      unsubscribe();
    };
  }, [loadApps]);

  // Remote plugin/search on Marketplace tab when searchQuery is non-empty
  useEffect(() => {
    const trimmed = searchQuery.trim();
    if (activeTab !== "marketplace" || !trimmed || !hasDesktopBridge()) {
      searchSeqRef.current += 1;
      setRemoteSearchResults([]);
      setRemoteSearching(false);
      return;
    }

    const seq = ++searchSeqRef.current;
    setRemoteSearching(true);
    const timer = window.setTimeout(() => {
      const params =
        cwds.length > 0 ? { searchTerm: trimmed, cwds } : { searchTerm: trimmed };
      nativeRpc<PluginSearchRpcResponse>("plugin/search", params)
        .then((res) => {
          if (!mountedRef.current || searchSeqRef.current !== seq) return;
          setRemoteSearchResults(Array.isArray(res?.data) ? res.data : []);
        })
        .catch(() => {
          if (!mountedRef.current || searchSeqRef.current !== seq) return;
          setRemoteSearchResults([]);
        })
        .finally(() => {
          if (mountedRef.current && searchSeqRef.current === seq) {
            setRemoteSearching(false);
          }
        });
    }, 260);

    return () => {
      window.clearTimeout(timer);
    };
  }, [activeTab, searchQuery, cwds]);

  // Load plugin detail via plugin/read (CRITICAL: pass ONLY ONE of marketplacePath or remoteMarketplaceName)
  const loadPluginDetail = useCallback(async (target: SelectedPluginRef) => {
    if (!hasDesktopBridge()) return;
    const seq = ++detailSeqRef.current;
    setDetailLoading(true);
    setDetailError("");
    try {
      const params = target.marketplacePath
        ? {
            marketplacePath: target.marketplacePath,
            pluginName: target.plugin.name,
          }
        : {
            remoteMarketplaceName: target.marketplaceName,
            pluginName: target.plugin.name,
          };
      const res = await nativeRpc<{ plugin: NativePluginDetail }>("plugin/read", params);
      if (!mountedRef.current || detailSeqRef.current !== seq) return;
      setDetail(res?.plugin ?? null);
      if (res?.plugin?.summary) {
        setSelectedRef((prev) =>
          prev &&
          prev.marketplaceName === target.marketplaceName &&
          prev.plugin.id === target.plugin.id
            ? { ...prev, plugin: res.plugin.summary }
            : prev
        );
      }
    } catch (err) {
      if (!mountedRef.current || detailSeqRef.current !== seq) return;
      setDetail(null);
      setDetailError(errorMessage(err));
    } finally {
      if (mountedRef.current && detailSeqRef.current === seq) {
        setDetailLoading(false);
      }
    }
  }, []);

  const handleSelectPlugin = useCallback(
    (ref: SelectedPluginRef) => {
      setSelectedRef(ref);
      setDetail(null);
      setDetailError("");
      void loadPluginDetail(ref);
    },
    [loadPluginDetail]
  );

  // Close detail drawer on Escape
  useEffect(() => {
    if (!selectedRef) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setSelectedRef(null);
        setDetail(null);
        setDetailError("");
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [selectedRef]);

  const handleRefreshActive = useCallback(() => {
    if (activeTab === "installed") {
      void loadInstalled();
    } else if (activeTab === "marketplace") {
      void loadMarketplace(true);
    } else {
      void loadApps(true);
    }
  }, [activeTab, loadInstalled, loadMarketplace, loadApps]);

  const handleInstallPlugin = useCallback(
    async (
      target: {
        plugin: NativePluginSummary;
        marketplaceName: string;
        marketplacePath: string | null;
      },
      e?: React.MouseEvent
    ) => {
      e?.stopPropagation();
      if (!hasDesktopBridge()) return;
      const key = pluginSelectionKey(target.marketplaceName, target.plugin.id);
      setMutatingPluginKey(key);
      try {
        // CRITICAL: pass ONLY ONE of marketplacePath or remoteMarketplaceName
        const params = target.marketplacePath
          ? {
              marketplacePath: target.marketplacePath,
              pluginName: target.plugin.name,
            }
          : {
              remoteMarketplaceName: target.marketplaceName,
              pluginName: target.plugin.name,
            };
        const res = await nativeRpc<PluginInstallRpcResponse>("plugin/install", params);
        if (!mountedRef.current) return;

        const label = pluginDisplayName(target.plugin);
        onNotify?.(t("plugins.pluginInstalled", { name: label }), "success");

        if (Array.isArray(res?.appsNeedingAuth) && res.appsNeedingAuth.length > 0) {
          setAuthNotice({
            pluginName: label,
            apps: res.appsNeedingAuth,
          });
          onNotify?.(t("plugins.authRequiredNotice"), "info");
        }

        await Promise.all([
          loadInstalled(),
          catalogLoadedOnce || activeTab === "marketplace"
            ? loadMarketplace(true)
            : Promise.resolve(),
        ]);

        if (
          selectedRef &&
          selectedRef.marketplaceName === target.marketplaceName &&
          selectedRef.plugin.id === target.plugin.id
        ) {
          void loadPluginDetail({
            ...selectedRef,
            plugin: { ...selectedRef.plugin, installed: true, enabled: true },
          });
        }
      } catch (err) {
        if (!mountedRef.current) return;
        onNotify?.(errorMessage(err), "error");
      } finally {
        if (mountedRef.current) setMutatingPluginKey(null);
      }
    },
    [
      activeTab,
      catalogLoadedOnce,
      loadInstalled,
      loadMarketplace,
      loadPluginDetail,
      onNotify,
      selectedRef,
      t,
    ]
  );

  const handleUninstallPlugin = useCallback(
    async (
      target: {
        plugin: NativePluginSummary;
        marketplaceName: string;
      },
      e?: React.MouseEvent
    ) => {
      e?.stopPropagation();
      if (!hasDesktopBridge()) return;
      const key = pluginSelectionKey(target.marketplaceName, target.plugin.id);
      setMutatingPluginKey(key);
      try {
        await nativeRpc("plugin/uninstall", { pluginId: target.plugin.id });
        if (!mountedRef.current) return;

        onNotify?.(t("plugins.pluginUninstalled"), "success");

        await Promise.all([
          loadInstalled(),
          catalogLoadedOnce || activeTab === "marketplace"
            ? loadMarketplace(true)
            : Promise.resolve(),
        ]);

        if (
          selectedRef &&
          selectedRef.marketplaceName === target.marketplaceName &&
          selectedRef.plugin.id === target.plugin.id
        ) {
          if (activeTab === "installed") {
            setSelectedRef(null);
            setDetail(null);
          } else {
            void loadPluginDetail({
              ...selectedRef,
              plugin: { ...selectedRef.plugin, installed: false, enabled: false },
            });
          }
        }
      } catch (err) {
        if (!mountedRef.current) return;
        onNotify?.(errorMessage(err), "error");
      } finally {
        if (mountedRef.current) setMutatingPluginKey(null);
      }
    },
    [
      activeTab,
      catalogLoadedOnce,
      loadInstalled,
      loadMarketplace,
      loadPluginDetail,
      onNotify,
      selectedRef,
      t,
    ]
  );

  const handleAddMarketplace = useCallback(
    async (e: React.FormEvent) => {
      e.preventDefault();
      const source = marketplaceSource.trim();
      if (!source || !hasDesktopBridge() || addingMarketplace) return;
      setAddingMarketplace(true);
      try {
        const res = await nativeRpc<{
          marketplaceName: string;
          installedRoot: string;
          alreadyAdded: boolean;
        }>("marketplace/add", { source });
        if (!mountedRef.current) return;
        setMarketplaceSource("");
        onNotify?.(
          t("plugins.marketplaceAdded", { name: res?.marketplaceName || source }),
          "success"
        );
        await Promise.all([loadMarketplace(true), loadInstalled()]);
      } catch (err) {
        if (!mountedRef.current) return;
        onNotify?.(errorMessage(err), "error");
      } finally {
        if (mountedRef.current) setAddingMarketplace(false);
      }
    },
    [addingMarketplace, loadInstalled, loadMarketplace, marketplaceSource, onNotify, t]
  );

  const handlePickMarketplaceFolder = useCallback(async () => {
    if (!hasDesktopBridge()) return;
    try {
      const picked = await desktopBridge.pickFolder();
      if (!picked.canceled && picked.path) {
        setMarketplaceSource(picked.path);
      }
    } catch (err) {
      onNotify?.(errorMessage(err), "error");
    }
  }, [onNotify]);

  const handleUpgradeMarketplaces = useCallback(async () => {
    if (!hasDesktopBridge() || upgradingMarketplaces) return;
    setUpgradingMarketplaces(true);
    try {
      const res = await nativeRpc<{
        selectedMarketplaces?: string[];
        upgradedRoots?: string[];
        errors?: Array<{ marketplaceName: string; message: string }>;
      }>("marketplace/upgrade", {});
      if (!mountedRef.current) return;
      if (Array.isArray(res?.errors) && res.errors.length > 0) {
        const first = res.errors[0];
        onNotify?.(`${first.marketplaceName}: ${first.message}`, "error");
      } else {
        onNotify?.(t("plugins.upgradeMarketplaces"), "success");
      }
      await Promise.all([loadMarketplace(true), loadInstalled()]);
    } catch (err) {
      if (!mountedRef.current) return;
      onNotify?.(errorMessage(err), "error");
    } finally {
      if (mountedRef.current) setUpgradingMarketplaces(false);
    }
  }, [loadInstalled, loadMarketplace, onNotify, t, upgradingMarketplaces]);

  const handleRemoveMarketplace = useCallback(
    async (marketplaceName: string) => {
      if (!hasDesktopBridge() || removingMarketplaceName) return;
      setRemovingMarketplaceName(marketplaceName);
      try {
        await nativeRpc("marketplace/remove", { marketplaceName });
        if (!mountedRef.current) return;
        if (selectedRef?.marketplaceName === marketplaceName) {
          setSelectedRef(null);
          setDetail(null);
        }
        await Promise.all([loadMarketplace(true), loadInstalled()]);
      } catch (err) {
        if (!mountedRef.current) return;
        onNotify?.(errorMessage(err), "error");
      } finally {
        if (mountedRef.current) setRemovingMarketplaceName(null);
      }
    },
    [loadInstalled, loadMarketplace, onNotify, removingMarketplaceName, selectedRef]
  );

  // Derived counts for tabs
  const installedCount = useMemo(
    () =>
      installedMarketplaces.reduce(
        (sum, m) => sum + m.plugins.filter((p) => p.installed).length,
        0
      ),
    [installedMarketplaces]
  );

  const catalogCount = useMemo(
    () => catalogMarketplaces.reduce((sum, m) => sum + m.plugins.length, 0),
    [catalogMarketplaces]
  );

  // Merged app cards combining app/list and app/installed
  const mergedApps = useMemo<DisplayAppCard[]>(() => {
    const installedById = new Map<string, AppInstalledRuntimeEntry>();
    for (const entry of installedApps) {
      installedById.set(entry.id, entry);
    }

    const result: DisplayAppCard[] = [];
    const seenIds = new Set<string>();

    for (const app of appCatalog) {
      seenIds.add(app.id);
      const runtime = installedById.get(app.id);
      const externalUrl = isHttpsUrl(app.installUrl)
        ? app.installUrl
        : isHttpsUrl(app.branding?.website)
          ? app.branding!.website!
          : null;
      result.push({
        id: app.id,
        name: app.name || runtime?.runtimeName || app.id,
        description: app.description ?? null,
        logoUrl: app.logoUrl ?? null,
        logoUrlDark: app.logoUrlDark ?? null,
        developer: app.branding?.developer ?? null,
        category: app.branding?.category ?? null,
        externalUrl,
        isAccessible: Boolean(app.isAccessible || runtime?.callable),
        isEnabled: runtime ? runtime.enabled : app.isEnabled,
        pluginDisplayNames: Array.isArray(app.pluginDisplayNames)
          ? app.pluginDisplayNames
          : [],
      });
    }

    for (const runtime of installedApps) {
      if (seenIds.has(runtime.id)) continue;
      result.push({
        id: runtime.id,
        name: runtime.runtimeName || runtime.id,
        description: null,
        logoUrl: null,
        logoUrlDark: null,
        developer: null,
        category: null,
        externalUrl: null,
        isAccessible: runtime.callable,
        isEnabled: runtime.enabled,
        pluginDisplayNames: [],
      });
    }

    return result;
  }, [appCatalog, installedApps]);

  const queryLower = searchQuery.trim().toLowerCase();

  // Filtered installed groups
  const filteredInstalledMarketplaces = useMemo(() => {
    return installedMarketplaces
      .map((m) => ({
        ...m,
        plugins: m.plugins.filter(
          (p) => p.installed && matchesPluginQuery(p, m.name, queryLower)
        ),
      }))
      .filter((m) => m.plugins.length > 0);
  }, [installedMarketplaces, queryLower]);

  // Marketplace search results (merged local filter + remote plugin/search when query non-empty)
  const marketplaceSearchMerged = useMemo(() => {
    if (!queryLower) return [];
    const map = new Map<
      string,
      {
        plugin: NativePluginSummary;
        marketplaceName: string;
        marketplaceDisplayName: string;
        marketplacePath: string | null;
      }
    >();

    for (const m of catalogMarketplaces) {
      const mDisplay = m.interface?.displayName?.trim() || m.name;
      for (const p of m.plugins) {
        if (!matchesPluginQuery(p, m.name, queryLower)) continue;
        map.set(pluginSelectionKey(m.name, p.id), {
          plugin: p,
          marketplaceName: m.name,
          marketplaceDisplayName: mDisplay,
          marketplacePath: m.path,
        });
      }
    }

    for (const item of remoteSearchResults) {
      const key = pluginSelectionKey(item.marketplaceName, item.plugin.id);
      if (!map.has(key)) {
        map.set(key, {
          plugin: item.plugin,
          marketplaceName: item.marketplaceName,
          marketplaceDisplayName: item.marketplaceName,
          marketplacePath: item.marketplacePath,
        });
      }
    }

    return [...map.values()];
  }, [catalogMarketplaces, queryLower, remoteSearchResults]);

  // Filtered apps
  const filteredApps = useMemo(() => {
    if (!queryLower) return mergedApps;
    return mergedApps.filter((app) => {
      const hay = [
        app.id,
        app.name,
        app.description,
        app.developer,
        app.category,
        ...app.pluginDisplayNames,
      ]
        .filter(Boolean)
        .join(" ")
        .toLowerCase();
      return hay.includes(queryLower);
    });
  }, [mergedApps, queryLower]);

  const activeLoadErrors =
    activeTab === "installed"
      ? installedErrors
      : activeTab === "marketplace"
        ? catalogErrors
        : [];

  const activeFetchError =
    activeTab === "installed"
      ? installedFetchError
      : activeTab === "marketplace"
        ? catalogFetchError
        : appsFetchError;

  const isLoadingActive =
    activeTab === "installed"
      ? installedLoading
      : activeTab === "marketplace"
        ? catalogLoading
        : appsLoading;

  const tabIndex = activeTab === "installed" ? 0 : activeTab === "marketplace" ? 1 : 2;

  const renderPluginCard = (
    plugin: NativePluginSummary,
    marketplaceName: string,
    marketplaceDisplayName: string,
    marketplacePath: string | null,
    showMarketplaceTag: boolean
  ) => {
    const key = pluginSelectionKey(marketplaceName, plugin.id);
    const isSelected =
      selectedRef !== null &&
      selectedRef.marketplaceName === marketplaceName &&
      selectedRef.plugin.id === plugin.id;
    const isFeatured = featuredIds.has(plugin.id);
    const isMutating = mutatingPluginKey === key;
    const displayName = pluginDisplayName(plugin);
    const desc = pluginShortDescription(plugin);
    const metaParts = [
      plugin.interface?.developerName?.trim(),
      plugin.interface?.category?.trim(),
    ].filter(Boolean);
    const installUnavailable =
      plugin.installPolicy === "NOT_AVAILABLE" ||
      plugin.availability === "DISABLED_BY_ADMIN";

    return (
      <div
        key={key}
        role="button"
        tabIndex={0}
        className={cn(
          "cy-plugin-card",
          isFeatured && !plugin.installed && "is-featured",
          isSelected && "is-selected"
        )}
        onClick={() =>
          handleSelectPlugin({
            plugin,
            marketplaceName,
            marketplaceDisplayName,
            marketplacePath,
          })
        }
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            handleSelectPlugin({
              plugin,
              marketplaceName,
              marketplaceDisplayName,
              marketplacePath,
            });
          }
        }}
      >
        <div className="cy-plugin-card-head">
          <EntityAvatar
            label={displayName}
            logoUrl={plugin.interface?.logoUrl}
            logoUrlDark={plugin.interface?.logoUrlDark}
            brandColor={plugin.interface?.brandColor}
            theme={theme}
          />
          <div className="cy-plugin-card-identity">
            <div className="cy-plugin-card-name-row">
              <h3 className="cy-plugin-card-name" title={displayName}>
                {displayName}
              </h3>
              {(plugin.localVersion || plugin.version) && (
                <span className="cy-eco-chip cy-eco-chip-mono">
                  v{plugin.localVersion || plugin.version}
                </span>
              )}
            </div>
            {metaParts.length > 0 && (
              <div className="cy-plugin-card-meta" title={metaParts.join(" · ")}>
                {metaParts.join(" · ")}
              </div>
            )}
          </div>
        </div>

        <p className="cy-plugin-card-desc">{desc || plugin.name}</p>

        <div className="cy-plugin-card-badges">
          {isFeatured && (
            <span className="cy-eco-chip cy-eco-chip-mint">
              <IconSparkles size={11} />
              {t("plugins.featuredBadge")}
            </span>
          )}
          {plugin.installed && (
            <span className="cy-pill" data-tone="done">
              <IconCheck size={11} />
              {t("plugins.installedBadge")}
            </span>
          )}
          {plugin.installed && (
            <span className="cy-pill" data-tone={plugin.enabled ? "active" : "idle"}>
              {plugin.enabled ? t("plugins.enabledBadge") : t("plugins.disabledBadge")}
            </span>
          )}
        </div>

        <div className="cy-plugin-card-footer">
          <span
            className="cy-plugin-card-source cy-mono"
            title={showMarketplaceTag ? marketplaceDisplayName : plugin.id}
          >
            {showMarketplaceTag ? marketplaceDisplayName : plugin.id}
          </span>

          <div className="cy-plugin-card-actions">
            {plugin.installed ? (
              <button
                type="button"
                className="cy-btn cy-btn-sm cy-btn-danger"
                disabled={isMutating}
                onClick={(e) =>
                  void handleUninstallPlugin({ plugin, marketplaceName }, e)
                }
              >
                {isMutating ? (
                  <IconRefresh size={12} className="cy-spin" />
                ) : (
                  <IconTrash size={12} />
                )}
                <span>
                  {isMutating ? t("plugins.uninstalling") : t("plugins.uninstall")}
                </span>
              </button>
            ) : (
              <button
                type="button"
                className="cy-btn cy-btn-sm cy-btn-primary"
                disabled={isMutating || installUnavailable}
                onClick={(e) =>
                  void handleInstallPlugin(
                    { plugin, marketplaceName, marketplacePath },
                    e
                  )
                }
              >
                {isMutating ? (
                  <IconRefresh size={12} className="cy-spin" />
                ) : (
                  <IconDownload size={12} />
                )}
                <span>
                  {isMutating ? t("plugins.installing") : t("plugins.install")}
                </span>
              </button>
            )}
          </div>
        </div>
      </div>
    );
  };

  // Resolved summary for the right detail drawer
  const activeDetailSummary = detail?.summary ?? selectedRef?.plugin ?? null;
  const activeDetailKey = selectedRef
    ? pluginSelectionKey(selectedRef.marketplaceName, selectedRef.plugin.id)
    : null;
  const detailMutating = activeDetailKey !== null && mutatingPluginKey === activeDetailKey;
  const detailWebsiteUrl = isHttpsUrl(activeDetailSummary?.interface?.websiteUrl)
    ? activeDetailSummary!.interface!.websiteUrl!
    : isHttpsUrl(detail?.shareUrl)
      ? detail!.shareUrl!
      : null;

  return (
    <div className="cy-eco-page">
      {/* Page Header */}
      <header className="cy-eco-header">
        <div className="cy-eco-header-top">
          <div className="cy-eco-title-group">
            <div className="cy-eco-icon-badge" aria-hidden="true">
              <IconPuzzle size={20} />
            </div>
            <div className="cy-eco-title-copy">
              <h1 className="cy-eco-title">{t("plugins.title")}</h1>
              <p className="cy-eco-subtitle">{t("plugins.subtitle")}</p>
            </div>
          </div>

          <div className="cy-eco-header-actions">
            {activeTab === "marketplace" && (
              <button
                type="button"
                className="cy-btn cy-btn-sm"
                disabled={upgradingMarketplaces || catalogLoading}
                onClick={() => void handleUpgradeMarketplaces()}
              >
                <IconSparkles
                  size={13}
                  className={cn(upgradingMarketplaces && "cy-spin")}
                />
                <span>{t("plugins.upgradeMarketplaces")}</span>
              </button>
            )}
            <button
              type="button"
              className="cy-btn cy-btn-sm"
              disabled={isLoadingActive}
              onClick={handleRefreshActive}
            >
              <IconRefresh size={13} className={cn(isLoadingActive && "cy-spin")} />
              <span>{t("plugins.refresh")}</span>
            </button>
          </div>
        </div>

        {/* Tabs & Search Toolbar */}
        <div className="cy-eco-toolbar">
          <div
            className="cy-eco-tabs"
            role="tablist"
            style={
              {
                "--eco-tab-count": 3,
                "--eco-tab-index": tabIndex,
              } as React.CSSProperties
            }
          >
            <span className="cy-eco-tabs-indicator" aria-hidden="true" />
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "installed"}
              className={cn("cy-eco-tab", activeTab === "installed" && "is-active")}
              onClick={() => setActiveTab("installed")}
            >
              <IconCheck size={13} />
              <span>{t("plugins.tabInstalled")}</span>
              <span className="cy-eco-tab-count">{installedCount}</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "marketplace"}
              className={cn("cy-eco-tab", activeTab === "marketplace" && "is-active")}
              onClick={() => setActiveTab("marketplace")}
            >
              <IconPuzzle size={13} />
              <span>{t("plugins.tabMarketplace")}</span>
              {catalogLoadedOnce && (
                <span className="cy-eco-tab-count">{catalogCount}</span>
              )}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "apps"}
              className={cn("cy-eco-tab", activeTab === "apps" && "is-active")}
              onClick={() => setActiveTab("apps")}
            >
              <IconGlobe size={13} />
              <span>{t("plugins.tabApps")}</span>
              {appsLoadedOnce && (
                <span className="cy-eco-tab-count">{mergedApps.length}</span>
              )}
            </button>
          </div>

          <div className="cy-eco-search-wrap">
            <span className="cy-eco-search-icon" aria-hidden="true">
              <IconSearch size={14} />
            </span>
            <input
              type="text"
              className="cy-eco-search-input"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder={t("plugins.searchPlaceholder")}
              aria-label={t("plugins.searchPlaceholder")}
            />
            {remoteSearching && activeTab === "marketplace" && (
              <span className="cy-eco-search-spinner" aria-hidden="true">
                <IconRefresh size={13} className="cy-spin" />
              </span>
            )}
            {searchQuery && (
              <button
                type="button"
                className="cy-eco-search-clear"
                aria-label={t("app.close")}
                onClick={() => setSearchQuery("")}
              >
                <IconX size={12} />
              </button>
            )}
          </div>
        </div>

        {/* Compact Add Marketplace Bar (Marketplace Tab) */}
        {activeTab === "marketplace" && (
          <form className="cy-plugin-add-bar" onSubmit={(e) => void handleAddMarketplace(e)}>
            <span className="cy-plugin-add-label">
              <IconPlus size={13} />
              <span>{t("plugins.addMarketplace")}</span>
            </span>
            <div className="cy-plugin-add-input-wrap">
              <input
                type="text"
                className="cy-input cy-plugin-add-input"
                value={marketplaceSource}
                onChange={(e) => setMarketplaceSource(e.target.value)}
                placeholder={t("plugins.marketplaceSourcePlaceholder")}
                aria-label={t("plugins.marketplaceSourcePlaceholder")}
                disabled={addingMarketplace}
              />
              <button
                type="button"
                className="cy-icon-btn"
                title={t("skills.addRoot")}
                aria-label={t("skills.addRoot")}
                disabled={addingMarketplace}
                onClick={() => void handlePickMarketplaceFolder()}
              >
                <IconFolderOpen size={15} />
              </button>
            </div>
            <button
              type="submit"
              className="cy-btn cy-btn-sm cy-btn-primary"
              disabled={!marketplaceSource.trim() || addingMarketplace}
            >
              {addingMarketplace ? (
                <IconRefresh size={12} className="cy-spin" />
              ) : (
                <IconPlus size={12} />
              )}
              <span>{t("plugins.addMarketplaceBtn")}</span>
            </button>
          </form>
        )}
      </header>

      {/* Main Workspace Split */}
      <div className="cy-plugin-workspace">
        <div className="cy-plugin-catalog">
          {/* Post-Install Auth Notice Banner */}
          {authNotice && (
            <div className="cy-eco-banner-stack">
              <div className="cy-alert cy-eco-alert-mint" role="status">
                <div className="cy-eco-alert-content">
                  <span className="cy-eco-alert-lead">
                    <IconInfo size={16} />
                  </span>
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <div>
                      <strong>{authNotice.pluginName}</strong> —{" "}
                      {t("plugins.authRequiredNotice")}
                    </div>
                    <div className="cy-eco-alert-links">
                      {authNotice.apps.map((app) =>
                        isHttpsUrl(app.installUrl) ? (
                          <button
                            key={app.id}
                            type="button"
                            className="cy-btn cy-btn-sm"
                            onClick={() => void openSafeHttps(app.installUrl!)}
                          >
                            <span>{app.name}</span>
                            <IconExternalLink size={12} />
                          </button>
                        ) : (
                          <span key={app.id} className="cy-eco-chip">
                            {app.name}
                          </span>
                        )
                      )}
                    </div>
                  </div>
                </div>
                <button
                  type="button"
                  className="cy-icon-btn"
                  aria-label={t("app.close")}
                  onClick={() => setAuthNotice(null)}
                >
                  <IconX size={14} />
                </button>
              </div>
            </div>
          )}

          {/* Fetch Error Banner */}
          {activeFetchError && (
            <div className="cy-eco-banner-stack">
              <div className="cy-alert" role="alert">
                <div className="cy-eco-alert-content">
                  <IconAlert size={15} />
                  <span>{activeFetchError}</span>
                </div>
                <button
                  type="button"
                  className="cy-btn cy-btn-sm"
                  onClick={handleRefreshActive}
                >
                  {t("app.retry")}
                </button>
              </div>
            </div>
          )}

          {/* Marketplace Load Warnings */}
          {activeLoadErrors.length > 0 && (
            <div className="cy-eco-banner-stack">
              <div className="cy-alert cy-alert-warn">
                <div className="cy-eco-alert-content" style={{ flexDirection: "column" }}>
                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      width: "100%",
                      gap: 10,
                    }}
                  >
                    <span
                      style={{
                        display: "inline-flex",
                        alignItems: "center",
                        gap: 7,
                        fontWeight: 600,
                      }}
                    >
                      <IconAlert size={14} />
                      {t("skills.errorsTitle", { count: activeLoadErrors.length })}
                    </span>
                    <button
                      type="button"
                      className="cy-btn cy-btn-sm cy-btn-ghost"
                      onClick={() => setShowLoadErrors((v) => !v)}
                    >
                      {showLoadErrors ? t("app.collapse") : t("app.expand")}
                    </button>
                  </div>
                  {showLoadErrors && (
                    <div
                      style={{
                        display: "flex",
                        flexDirection: "column",
                        gap: 4,
                        width: "100%",
                        fontSize: 12,
                      }}
                    >
                      {activeLoadErrors.map((errItem, idx) => (
                        <div key={`${errItem.marketplacePath}-${idx}`}>
                          <span className="cy-mono">{errItem.marketplacePath}</span>:{" "}
                          {errItem.message}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            </div>
          )}

          {/* TAB 1: INSTALLED PLUGINS */}
          {activeTab === "installed" && (
            <>
              {installedLoading && installedMarketplaces.length === 0 ? (
                <div className="cy-eco-skeleton-grid">
                  {Array.from({ length: 6 }).map((_, idx) => (
                    <div key={idx} className="cy-eco-skeleton-card">
                      <div className="cy-skeleton" style={{ height: 22, width: "58%" }} />
                      <div className="cy-skeleton" style={{ height: 34, width: "100%" }} />
                      <div className="cy-skeleton" style={{ height: 20, width: "42%" }} />
                    </div>
                  ))}
                </div>
              ) : filteredInstalledMarketplaces.length === 0 ? (
                <div className="cy-eco-empty">
                  <div className="cy-eco-empty-icon">
                    <IconPuzzle size={22} />
                  </div>
                  <p className="cy-eco-empty-text">{t("plugins.noPlugins")}</p>
                </div>
              ) : (
                filteredInstalledMarketplaces.map((marketplace) => {
                  const mDisplay =
                    marketplace.interface?.displayName?.trim() || marketplace.name;
                  return (
                    <section key={marketplace.name} className="cy-plugin-section">
                      <div className="cy-plugin-section-head">
                        <div className="cy-plugin-section-title-row">
                          <h2 className="cy-plugin-section-title">{mDisplay}</h2>
                          <span className="cy-eco-chip">
                            {marketplace.plugins.length}
                          </span>
                          {marketplace.path && (
                            <span
                              className="cy-plugin-section-path"
                              title={marketplace.path}
                            >
                              {marketplace.path}
                            </span>
                          )}
                        </div>
                      </div>
                      <div className="cy-plugin-grid">
                        {marketplace.plugins.map((plugin) =>
                          renderPluginCard(
                            plugin,
                            marketplace.name,
                            mDisplay,
                            marketplace.path,
                            false
                          )
                        )}
                      </div>
                    </section>
                  );
                })
              )}
            </>
          )}

          {/* TAB 2: MARKETPLACE */}
          {activeTab === "marketplace" && (
            <>
              {catalogLoading && catalogMarketplaces.length === 0 ? (
                <div className="cy-eco-skeleton-grid">
                  {Array.from({ length: 6 }).map((_, idx) => (
                    <div key={idx} className="cy-eco-skeleton-card">
                      <div className="cy-skeleton" style={{ height: 22, width: "56%" }} />
                      <div className="cy-skeleton" style={{ height: 34, width: "100%" }} />
                      <div className="cy-skeleton" style={{ height: 20, width: "40%" }} />
                    </div>
                  ))}
                </div>
              ) : queryLower ? (
                marketplaceSearchMerged.length === 0 && !remoteSearching ? (
                  <div className="cy-eco-empty">
                    <div className="cy-eco-empty-icon">
                      <IconSearch size={22} />
                    </div>
                    <p className="cy-eco-empty-text">{t("plugins.noPlugins")}</p>
                  </div>
                ) : (
                  <div className="cy-plugin-grid">
                    {marketplaceSearchMerged.map((entry) =>
                      renderPluginCard(
                        entry.plugin,
                        entry.marketplaceName,
                        entry.marketplaceDisplayName,
                        entry.marketplacePath,
                        true
                      )
                    )}
                  </div>
                )
              ) : catalogMarketplaces.length === 0 ? (
                <div className="cy-eco-empty">
                  <div className="cy-eco-empty-icon">
                    <IconPuzzle size={22} />
                  </div>
                  <p className="cy-eco-empty-text">{t("plugins.noPlugins")}</p>
                </div>
              ) : (
                catalogMarketplaces.map((marketplace) => {
                  const mDisplay =
                    marketplace.interface?.displayName?.trim() || marketplace.name;
                  const canRemove =
                    Boolean(marketplace.path) &&
                    !BUILTIN_MARKETPLACE_NAMES.has(marketplace.name);
                  const isRemoving = removingMarketplaceName === marketplace.name;

                  return (
                    <section key={marketplace.name} className="cy-plugin-section">
                      <div className="cy-plugin-section-head">
                        <div className="cy-plugin-section-title-row">
                          <h2 className="cy-plugin-section-title">{mDisplay}</h2>
                          <span className="cy-eco-chip">
                            {marketplace.plugins.length}
                          </span>
                          {marketplace.path && (
                            <span
                              className="cy-plugin-section-path"
                              title={marketplace.path}
                            >
                              {marketplace.path}
                            </span>
                          )}
                        </div>
                        {canRemove && (
                          <button
                            type="button"
                            className="cy-btn cy-btn-sm cy-btn-ghost"
                            disabled={isRemoving}
                            onClick={() => void handleRemoveMarketplace(marketplace.name)}
                          >
                            {isRemoving ? (
                              <IconRefresh size={12} className="cy-spin" />
                            ) : (
                              <IconTrash size={12} />
                            )}
                            <span>{t("plugins.removeMarketplace")}</span>
                          </button>
                        )}
                      </div>

                      {marketplace.plugins.length === 0 ? (
                        <p className="cy-eco-empty-text">{t("plugins.noPlugins")}</p>
                      ) : (
                        <div className="cy-plugin-grid">
                          {marketplace.plugins.map((plugin) =>
                            renderPluginCard(
                              plugin,
                              marketplace.name,
                              mDisplay,
                              marketplace.path,
                              false
                            )
                          )}
                        </div>
                      )}
                    </section>
                  );
                })
              )}
            </>
          )}

          {/* TAB 3: APPS */}
          {activeTab === "apps" && (
            <>
              {appsLoading && mergedApps.length === 0 ? (
                <div className="cy-eco-skeleton-grid">
                  {Array.from({ length: 6 }).map((_, idx) => (
                    <div key={idx} className="cy-eco-skeleton-card">
                      <div className="cy-skeleton" style={{ height: 22, width: "52%" }} />
                      <div className="cy-skeleton" style={{ height: 34, width: "100%" }} />
                      <div className="cy-skeleton" style={{ height: 20, width: "48%" }} />
                    </div>
                  ))}
                </div>
              ) : filteredApps.length === 0 ? (
                <div className="cy-eco-empty">
                  <div className="cy-eco-empty-icon">
                    <IconGlobe size={22} />
                  </div>
                  <p className="cy-eco-empty-text">{t("plugins.noApps")}</p>
                </div>
              ) : (
                <div className="cy-plugin-grid">
                  {filteredApps.map((app) => {
                    const metaLine = [app.developer, app.category]
                      .filter(Boolean)
                      .join(" · ");
                    return (
                      <article
                        key={app.id}
                        className="cy-plugin-card cy-plugin-app-card"
                      >
                        <div className="cy-plugin-card-head">
                          <EntityAvatar
                            label={app.name}
                            logoUrl={app.logoUrl}
                            logoUrlDark={app.logoUrlDark}
                            theme={theme}
                          />
                          <div className="cy-plugin-card-identity">
                            <div className="cy-plugin-card-name-row">
                              <h3 className="cy-plugin-card-name" title={app.name}>
                                {app.name}
                              </h3>
                            </div>
                            {metaLine && (
                              <div className="cy-plugin-card-meta" title={metaLine}>
                                {metaLine}
                              </div>
                            )}
                          </div>
                        </div>

                        {app.description && (
                          <p className="cy-plugin-card-desc">{app.description}</p>
                        )}

                        <div className="cy-plugin-card-badges">
                          <span
                            className="cy-pill"
                            data-tone={app.isAccessible ? "done" : "warn"}
                          >
                            <span
                              className="cy-status-dot"
                              data-tone={app.isAccessible ? "done" : "warn"}
                            />
                            {app.isAccessible
                              ? t("plugins.accessible")
                              : t("plugins.notAccessible")}
                          </span>
                          <span
                            className="cy-pill"
                            data-tone={app.isEnabled ? "active" : "idle"}
                          >
                            {app.isEnabled
                              ? t("plugins.enabledBadge")
                              : t("plugins.disabledBadge")}
                          </span>
                        </div>

                        {app.pluginDisplayNames.length > 0 && (
                          <div className="cy-plugin-detail-pills">
                            {app.pluginDisplayNames.map((pName) => (
                              <span key={pName} className="cy-eco-chip">
                                <IconPuzzle size={11} />
                                {pName}
                              </span>
                            ))}
                          </div>
                        )}

                        <div className="cy-plugin-card-footer">
                          <span className="cy-plugin-card-source cy-mono" title={app.id}>
                            {app.id}
                          </span>
                          {app.externalUrl && (
                            <button
                              type="button"
                              className="cy-btn cy-btn-sm"
                              onClick={() => void openSafeHttps(app.externalUrl!)}
                            >
                              <span>{t("plugins.openWebsite")}</span>
                              <IconExternalLink size={12} />
                            </button>
                          )}
                        </div>
                      </article>
                    );
                  })}
                </div>
              )}
            </>
          )}
        </div>

        {/* Right Plugin Detail Split Pane */}
        {activeTab !== "apps" && selectedRef && activeDetailSummary && (
          <aside
            className="cy-plugin-detail"
            aria-label={t("plugins.detailsTitle")}
          >
            <div className="cy-plugin-detail-head">
              <div className="cy-plugin-detail-top">
                <div className="cy-plugin-detail-brand">
                  <EntityAvatar
                    label={pluginDisplayName(activeDetailSummary)}
                    logoUrl={activeDetailSummary.interface?.logoUrl}
                    logoUrlDark={activeDetailSummary.interface?.logoUrlDark}
                    brandColor={activeDetailSummary.interface?.brandColor}
                    theme={theme}
                    size="lg"
                  />
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <h2 className="cy-plugin-detail-title">
                      {pluginDisplayName(activeDetailSummary)}
                    </h2>
                    <div className="cy-plugin-detail-sub">
                      {activeDetailSummary.interface?.developerName && (
                        <span>{activeDetailSummary.interface.developerName}</span>
                      )}
                      {activeDetailSummary.interface?.category && (
                        <span className="cy-eco-chip">
                          {activeDetailSummary.interface.category}
                        </span>
                      )}
                      {(activeDetailSummary.localVersion ||
                        activeDetailSummary.version) && (
                        <span className="cy-eco-chip cy-eco-chip-mono">
                          v
                          {activeDetailSummary.localVersion ||
                            activeDetailSummary.version}
                        </span>
                      )}
                    </div>
                  </div>
                </div>

                <button
                  type="button"
                  className="cy-icon-btn"
                  aria-label={t("app.close")}
                  onClick={() => {
                    setSelectedRef(null);
                    setDetail(null);
                    setDetailError("");
                  }}
                >
                  <IconX size={15} />
                </button>
              </div>

              <div className="cy-plugin-detail-actions">
                {activeDetailSummary.installed ? (
                  <button
                    type="button"
                    className="cy-btn cy-btn-sm cy-btn-danger"
                    disabled={detailMutating}
                    onClick={() =>
                      void handleUninstallPlugin({
                        plugin: activeDetailSummary,
                        marketplaceName: selectedRef.marketplaceName,
                      })
                    }
                  >
                    {detailMutating ? (
                      <IconRefresh size={13} className="cy-spin" />
                    ) : (
                      <IconTrash size={13} />
                    )}
                    <span>
                      {detailMutating
                        ? t("plugins.uninstalling")
                        : t("plugins.uninstall")}
                    </span>
                  </button>
                ) : (
                  <button
                    type="button"
                    className="cy-btn cy-btn-sm cy-btn-primary"
                    disabled={
                      detailMutating ||
                      activeDetailSummary.installPolicy === "NOT_AVAILABLE" ||
                      activeDetailSummary.availability === "DISABLED_BY_ADMIN"
                    }
                    onClick={() =>
                      void handleInstallPlugin({
                        plugin: activeDetailSummary,
                        marketplaceName: selectedRef.marketplaceName,
                        marketplacePath: selectedRef.marketplacePath,
                      })
                    }
                  >
                    {detailMutating ? (
                      <IconRefresh size={13} className="cy-spin" />
                    ) : (
                      <IconDownload size={13} />
                    )}
                    <span>
                      {detailMutating
                        ? t("plugins.installing")
                        : t("plugins.install")}
                    </span>
                  </button>
                )}

                {detailWebsiteUrl && (
                  <button
                    type="button"
                    className="cy-btn cy-btn-sm"
                    onClick={() => void openSafeHttps(detailWebsiteUrl)}
                  >
                    <IconExternalLink size={12} />
                    <span>{t("plugins.openWebsite")}</span>
                  </button>
                )}

                <span className="cy-eco-chip cy-eco-chip-mono">
                  {selectedRef.marketplaceDisplayName}
                </span>
              </div>
            </div>

            <div className="cy-plugin-detail-body">
              {/* Description */}
              {(detail?.description ||
                activeDetailSummary.interface?.longDescription ||
                activeDetailSummary.interface?.shortDescription) && (
                <p className="cy-plugin-detail-desc">
                  {detail?.description ||
                    activeDetailSummary.interface?.longDescription ||
                    activeDetailSummary.interface?.shortDescription}
                </p>
              )}

              {/* Auth Policy Notice */}
              {activeDetailSummary.authPolicy === "ON_INSTALL" && (
                <div className="cy-alert cy-alert-warn">
                  <div className="cy-eco-alert-content">
                    <IconInfo size={14} />
                    <span>{t("plugins.authRequiredNotice")}</span>
                  </div>
                </div>
              )}

              {/* Capabilities & Keywords Pills */}
              {((activeDetailSummary.interface?.capabilities?.length ?? 0) > 0 ||
                (activeDetailSummary.keywords?.length ?? 0) > 0) && (
                <div className="cy-plugin-detail-pills">
                  {(activeDetailSummary.interface?.capabilities || []).map((cap) => (
                    <span key={`cap-${cap}`} className="cy-eco-chip cy-eco-chip-mint">
                      {cap}
                    </span>
                  ))}
                  {(activeDetailSummary.keywords || []).map((kw) => (
                    <span key={`kw-${kw}`} className="cy-eco-chip">
                      {kw}
                    </span>
                  ))}
                </div>
              )}

              {/* Loading / Error State for plugin/read */}
              {detailLoading && (
                <div className="cy-plugin-detail-list">
                  <div className="cy-skeleton" style={{ height: 52, width: "100%" }} />
                  <div className="cy-skeleton" style={{ height: 52, width: "100%" }} />
                </div>
              )}

              {detailError && !detailLoading && (
                <div className="cy-alert" role="alert">
                  <div className="cy-eco-alert-content">
                    <IconAlert size={14} />
                    <span>{detailError}</span>
                  </div>
                  <button
                    type="button"
                    className="cy-btn cy-btn-sm"
                    onClick={() => void loadPluginDetail(selectedRef)}
                  >
                    {t("app.retry")}
                  </button>
                </div>
              )}

              {/* Included Skills */}
              {detail && (detail.skills?.length ?? 0) > 0 && (
                <section className="cy-plugin-detail-section">
                  <h3 className="cy-plugin-detail-sec-title">
                    <IconBook size={13} />
                    <span>
                      {t("plugins.skillsIncluded", { count: detail.skills!.length })}
                    </span>
                  </h3>
                  <div className="cy-plugin-detail-list">
                    {detail.skills!.map((skill) => (
                      <div key={skill.name} className="cy-plugin-detail-item">
                        <div className="cy-plugin-detail-item-head">
                          <span className="cy-plugin-detail-item-name cy-mono">
                            <span
                              className="cy-status-dot"
                              data-tone={skill.enabled ? "done" : "idle"}
                            />
                            {skill.name}
                          </span>
                          <span
                            className="cy-pill"
                            data-tone={skill.enabled ? "done" : "idle"}
                          >
                            {skill.enabled
                              ? t("plugins.enabledBadge")
                              : t("plugins.disabledBadge")}
                          </span>
                        </div>
                        {(skill.shortDescription || skill.description) && (
                          <p className="cy-plugin-detail-item-desc">
                            {skill.shortDescription || skill.description}
                          </p>
                        )}
                      </div>
                    ))}
                  </div>
                </section>
              )}

              {/* Included Hooks */}
              {detail && (detail.hooks?.length ?? 0) > 0 && (
                <section className="cy-plugin-detail-section">
                  <h3 className="cy-plugin-detail-sec-title">
                    <IconZap size={13} />
                    <span>
                      {t("plugins.hooksIncluded", { count: detail.hooks!.length })}
                    </span>
                  </h3>
                  <div className="cy-plugin-detail-list">
                    {detail.hooks!.map((hook) => (
                      <div key={hook.key} className="cy-plugin-detail-item">
                        <div className="cy-plugin-detail-item-head">
                          <span className="cy-plugin-detail-item-name cy-mono">
                            {hook.key}
                          </span>
                          <span className="cy-eco-chip cy-eco-chip-accent">
                            {hook.eventName}
                          </span>
                        </div>
                      </div>
                    ))}
                  </div>
                </section>
              )}

              {/* Included MCP Servers */}
              {detail && (detail.mcpServers?.length ?? 0) > 0 && (
                <section className="cy-plugin-detail-section">
                  <h3 className="cy-plugin-detail-sec-title">
                    <IconPlug size={13} />
                    <span>
                      {t("plugins.mcpIncluded", { count: detail.mcpServers!.length })}
                    </span>
                  </h3>
                  <div className="cy-plugin-detail-pills">
                    {detail.mcpServers!.map((srv) => (
                      <span key={srv} className="cy-eco-chip cy-eco-chip-mono">
                        <IconPlug size={11} />
                        {srv}
                      </span>
                    ))}
                  </div>
                </section>
              )}

              {/* Included Apps */}
              {detail && (detail.apps?.length ?? 0) > 0 && (
                <section className="cy-plugin-detail-section">
                  <h3 className="cy-plugin-detail-sec-title">
                    <IconGlobe size={13} />
                    <span>
                      {t("plugins.appsIncluded", { count: detail.apps!.length })}
                    </span>
                  </h3>
                  <div className="cy-plugin-detail-list">
                    {detail.apps!.map((app) => (
                      <div key={app.id} className="cy-plugin-detail-item">
                        <div className="cy-plugin-detail-item-head">
                          <span className="cy-plugin-detail-item-name">
                            {app.name}
                          </span>
                          <div style={{ display: "inline-flex", gap: 6, alignItems: "center" }}>
                            {app.category && (
                              <span className="cy-eco-chip">{app.category}</span>
                            )}
                            {isHttpsUrl(app.installUrl) && (
                              <button
                                type="button"
                                className="cy-icon-btn"
                                title={t("plugins.openWebsite")}
                                aria-label={t("plugins.openWebsite")}
                                onClick={() => void openSafeHttps(app.installUrl!)}
                              >
                                <IconExternalLink size={13} />
                              </button>
                            )}
                          </div>
                        </div>
                        {app.description && (
                          <p className="cy-plugin-detail-item-desc">
                            {app.description}
                          </p>
                        )}
                      </div>
                    ))}
                  </div>
                </section>
              )}

              {/* Included Scheduled Tasks */}
              {detail && (detail.scheduledTasks?.length ?? 0) > 0 && (
                <section className="cy-plugin-detail-section">
                  <h3 className="cy-plugin-detail-sec-title">
                    <IconClock size={13} />
                    <span>
                      {t("plugins.schedulesIncluded", {
                        count: detail.scheduledTasks!.length,
                      })}
                    </span>
                  </h3>
                  <div className="cy-plugin-detail-list">
                    {detail.scheduledTasks!.map((task) => {
                      const scheduleTag = formatScheduleTag(task.schedule || {});
                      return (
                        <div key={task.key} className="cy-plugin-detail-item">
                          <div className="cy-plugin-detail-item-head">
                            <span className="cy-plugin-detail-item-name">
                              {task.name}
                            </span>
                            {scheduleTag && (
                              <span className="cy-eco-chip cy-eco-chip-mono">
                                {scheduleTag}
                              </span>
                            )}
                          </div>
                          {task.prompt && (
                            <p className="cy-plugin-detail-item-desc">
                              {task.prompt}
                            </p>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </section>
              )}
            </div>
          </aside>
        )}
      </div>
    </div>
  );
}
