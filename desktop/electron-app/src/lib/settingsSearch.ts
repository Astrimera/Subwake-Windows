import type { useI18n } from "../i18n";

export type SettingsSectionId =
  | "account" | "models" | "subscription" | "services" | "cli"
  | "modelDefaults" | "intensity" | "orchestration" | "architecture" | "permissions" | "prompts"
  | "general" | "appearance" | "chat" | "motion" | "shortcuts" | "updates"
  | "projects" | "imports" | "memory" | "config" | "developer";

export interface SettingsTarget {
  section: SettingsSectionId;
  anchor?: string;
}

// Only index translated UI labels and fixed aliases. Do not copy model keys,
// imported paths, account names or prompt contents into the command palette.
export function settingsShortcuts(t: ReturnType<typeof useI18n>["t"], developerMode: boolean) {
  function item(section: SettingsSectionId, label: string, keywords: string, anchor?: string) {
    return { target: { section, anchor }, label, keywords };
  }
  return [
    item("permissions", t("v1.supervision"), "自动监督 审核 监督模型 审批 审查 命令 记录 auto supervision supervisor reviewer command approval", "supervision"),
    item("permissions", t("v1.cacheGuardTitle"), "缓存 命中率 监测 实时打断 定时汇报 总控 用量保护 cache hit rate guard interrupt daily report", "cache-guard"),
    item("permissions", t("settings.navPermissions"), "权限 沙箱 文件写入 只读 完全访问 规则 审批 sandbox shell permission full access read only policy"),
    item("architecture", t("settings.architecture.title"), "架构 上下文 压缩 账本 阈值 原生 模式 codex subwake beta v0.1 mode architecture context compaction threshold"),
    item("orchestration", t("settings.navOrchestration"), "多模型协同 任务分配 子代理 编排 分工 路由 orchestration multi model routing subagent"),
    item("intensity", t("settings.navIntensity"), "任务强度 精度 智能选择 推理 effort intensity precision reasoning"),
    item("general", t("settings.navGeneral"), "general"),
    item("appearance", t("settings.navAppearance"), "appearance"),
    item("chat", t("settings.navChat"), "chat"),
    item("motion", t("settings.navMotion"), "motion scenes"),
    item("modelDefaults", t("settings.navModelDefaults"), "model preferences"),
    item("services", t("v1.servicesTitle"), t("settings.navServices") + " 模型服务 供应商 服务商 发现模型 注册模型 接口 endpoint provider services base url discover", "providers"),
    item("models", t("models.customModelsTitle"), t("settings.navModels") + " 模型与 API key apikey 密钥 自定义模型 接入 测试 连接 能力 探测 custom models connection probe capabilities", "api"),
    item("updates", t("updates.title"), t("settings.navUpdates") + " 应用更新 自动更新 版本 升级 更新策略 检查 下载 update version release download", "updates"),
    item("modelDefaults", t("models.summarySectionTitle"), "摘要 总结 费用 自动更新 summary refresh pricing", "summary"),
    item("modelDefaults", t("models.preferencesTitle"), "模型偏好 优先级 排序 preferred model ranking priority", "preference"),
    item("subscription", t("models.sourceChatgpt"), t("settings.navSubscription") + " chatgpt 订阅 登录 账号 账户 授权 配额 用量 额度 限额 套餐 sign in account quota usage limits", "subscription"),
    item("modelDefaults", t("models.chatDefaultTitle"), "默认模型 对话默认 首选模型 default chat model", "chat-default"),
    item("cli", t("settings.navCli"), "cli desktop 桌面 应用 外部 连接 chatgpt claude antigravity acp codex"),
    item("motion", t("settings.superSmoothLabel"), "超级丝滑 动效 动画 场景 过渡 流畅 scenes super smooth motion animations transitions", "smooth"),
    item("motion", t("settings.christmasModeLabel"), "圣诞 下雪 雪花 积雪 christmas snow", "snow"),
    item("shortcuts", t("settings.shortcutsTitle"), t("settings.navShortcuts") + " 键盘 快捷键 快捷方式 keyboard hotkeys shortcuts", "shortcuts"),
    item("chat", t("settings.coordinatorNameTitle"), "总控名称 改名 重命名 coordinator name rename", "coordinator"),
    item("appearance", t("settings.themeLabel"), "外观 主题 配色 颜色 深色 浅色 亮色 暗色 棱镜 theme appearance prism color dark light", "theme"),
    item("motion", t("settings.ui3dModeLabel"), "3D 2D 三维 空间 房间 spatial room", "room"),
    item("general", t("settings.languageLabel"), "常规 语言 中文 英文 general locale language chinese english", "language"),
    item("appearance", t("settings.uiScaleLabel"), "字体 字号 大小 界面缩放 font size zoom scale", "scale"),
    item("chat", t("settings.chatStyleLabel"), "聊天气泡 对话样式 经典 原版 简洁 chat style bubbles classic minimal", "chat-style"),
    item("appearance", t("settings.accentColorLabel"), "主题颜色 强调色 自定义 主题色 颜色 配色 accent color colour tint", "accent"),
    item("chat", t("settings.chatDensityLabel"), "消息密度 紧凑 聊天 间距 density spacing compact", "density"),
    item("general", t("settings.trayTitle"), "托盘 最小化 窗口 关闭 后台 tray minimize window", "tray"),
    item("general", t("settings.notificationPreviews"), "系统通知 桌面提示 隐私 预览 通知内容 notifications privacy preview", "notification"),
    item("developer", t("settings.developerModeTitle"), t("settings.navDeveloper") + " 开发者模式 developer " + (developerMode ? "" : "提示词注入 prompt injection"), "developer"),
    ...(developerMode ? [item("prompts", t("settings.navPrompts"), "提示词注入 系统指令 prompt injection instructions")] : []),
    item("projects", t("settings.navProjects"), "项目管理 文件夹 删除 移除 工作区 钩子 projects workspace folders hooks"),
    item("imports", t("v1.harnessImportCardTitle"), t("settings.navImports") + " 迁移 导入 对话 技能 MCP import migration harness", "imports"),
    item("config", t("settings.navCodexConfig"), "config.toml 运行策略 旧版 Codex 配置 policy raw config editor", "config"),
    item("memory", t("settings.navMemory"), "记忆 诊断 后端 状态 版本 实验室 memory labs backend diagnostics version"),
  ];
}

type Shortcut = ReturnType<typeof settingsShortcuts>[number];

// Match whole phrases first. Allow "account quota" and pasted setting names
// with non-ASCII punctuation, without indexing any user-provided values.
export function findSettings(items: readonly Shortcut[], query: string): Shortcut[] {
  const normalize = (value: string) => value.normalize("NFKC").trim().toLowerCase();
  const phrase = normalize(query);
  if (!phrase) return [];
  const words = phrase.split(/\s+/);
  const hits: { item: Shortcut; score: number }[] = [];
  for (const item of items) {
    const label = normalize(item.label);
    const keywords = normalize(item.keywords);
    if (!words.every(word => label.includes(word) || keywords.includes(word))) continue;
    const score = label === phrase ? 0 : label.startsWith(phrase) ? 1 : label.includes(phrase) ? 2 :
      keywords.split(/\s+/).includes(phrase) ? 3 : keywords.includes(phrase) ? 4 : 5;
    hits.push({ item, score });
  }
  return hits.sort((a, b) => a.score - b.score).map(row => row.item);
}
