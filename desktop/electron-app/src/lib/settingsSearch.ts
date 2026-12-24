import type { useI18n } from "../i18n";

export type SettingsSectionId = "account" | "models" | "cli" | "intensity" | "orchestration" |
  "architecture" | "prompts" | "general" | "permissions" | "projects" | "memory";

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
    item("permissions", t("settings.navPermissions"), "权限 沙箱 文件写入 只读 完全访问 规则 审批 sandbox shell permission full access read only policy"),
    item("architecture", t("settings.architecture.title"), "架构 上下文 压缩 检查点 阈值 保留历史 原生 模式 codex subwake mode architecture context compaction checkpoint threshold"),
    item("orchestration", t("settings.navOrchestration"), "多模型协同 任务分配 子代理 编排 分工 路由 orchestration multi model routing subagent"),
    item("intensity", t("settings.navIntensity"), "任务强度 精度 智能选择 推理 effort intensity precision reasoning"),
    item("models", t("v1.servicesTitle"), "供应商 服务商 发现模型 注册模型 接口 endpoint provider services base url discover", "providers"),
    item("models", t("models.customModelsTitle"), "api key apikey 密钥 自定义模型 接入 测试 连接 能力 探测 custom models connection probe capabilities", "api"),
    item("general", t("updates.title"), "应用更新 自动更新 版本 升级 更新策略 检查 下载 update version release download", "updates"),
    item("models", t("models.summarySectionTitle"), "摘要 总结 费用 自动更新 summary refresh pricing", "summary"),
    item("models", t("models.preferencesTitle"), "模型偏好 优先级 排序 preferred model ranking priority", "preference"),
    item("models", t("models.sourceChatgpt"), "chatgpt 订阅 登录 账号 账户 导入 配额 用量 额度 余额 限额 自动刷新 auth.json sign in account quota usage limits", "subscription"),
    item("models", t("settings.legacyModels"), "旧版模型 导入 迁移 legacy custom-models.json", "legacy"),
    item("cli", t("settings.navCli"), "cli desktop 桌面 应用 外部 连接 chatgpt claude antigravity acp codex"),
    item("general", t("settings.superSmoothLabel"), "超级丝滑 动效 动画 过渡 流畅 super smooth motion animations transitions", "smooth"),
    item("general", t("settings.christmasModeLabel"), "圣诞 下雪 雪花 积雪 christmas snow", "snow"),
    item("general", t("settings.shortcutsTitle"), "键盘 快捷键 快捷方式 keyboard hotkeys shortcuts", "shortcuts"),
    item("general", t("settings.coordinatorNameTitle"), "总控名称 改名 重命名 coordinator name rename", "coordinator"),
    item("general", t("settings.themeLabel"), "常规 外观 主题 配色 颜色 深色 浅色 亮色 暗色 棱镜 theme appearance prism color dark light", "theme"),
    item("general", t("settings.ui3dModeLabel"), "3D 2D 三维 空间 房间 spatial room", "room"),
    item("general", t("settings.languageLabel"), "语言 中文 英文 locale language chinese english", "language"),
    item("general", t("settings.uiScaleLabel"), "字体 字号 大小 界面缩放 font size zoom scale", "scale"),
    item("general", t("settings.chatStyleLabel"), "聊天气泡 对话样式 经典 原版 简洁 chat style bubbles classic minimal", "chat-style"),
    item("general", t("settings.accentColorLabel"), "主题颜色 强调色 自定义 主题色 颜色 配色 accent color colour tint", "accent"),
    item("general", t("settings.chatDensityLabel"), "消息密度 紧凑 聊天 间距 density spacing compact", "density"),
    item("general", t("settings.trayTitle"), "托盘 最小化 窗口 关闭 后台 tray minimize window", "tray"),
    item("general", t("settings.notificationPreviews"), "系统通知 桌面提示 隐私 预览 通知内容 notifications privacy preview", "notification"),
    item("general", t("settings.developerModeTitle"), "开发者模式 developer " + (developerMode ? "" : "提示词注入 prompt injection"), "developer"),
    ...(developerMode ? [item("prompts", t("settings.navPrompts"), "提示词注入 系统指令 prompt injection instructions")] : []),
    item("projects", t("settings.navProjects"), "项目管理 文件夹 删除 移除 工作区 钩子 projects workspace folders hooks"),
    item("projects", t("v1.harnessImportCardTitle"), "迁移 导入 对话 技能 MCP import migration harness", "imports"),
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
