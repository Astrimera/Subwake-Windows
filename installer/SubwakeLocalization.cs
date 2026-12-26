using System;
using System.Collections.Generic;
using System.Globalization;

internal sealed class InstallerLanguageOption
{
    public string Code { get; private set; }
    public string NativeName { get; private set; }
    public string FontFamily { get; private set; }

    public InstallerLanguageOption(string code, string nativeName, string fontFamily)
    {
        Code = code;
        NativeName = nativeName;
        FontFamily = fontFamily;
    }
}

internal static class SubwakeI18n
{
    internal const string DefaultFallbackCode = "en-US";

    private static readonly InstallerLanguageOption[] SupportedLanguages = new InstallerLanguageOption[]
    {
        new InstallerLanguageOption("zh-CN", "简体中文", "Segoe UI Variable Text, Segoe UI, Microsoft YaHei UI"),
        new InstallerLanguageOption("zh-TW", "繁體中文", "Segoe UI Variable Text, Segoe UI, Microsoft JhengHei UI"),
        new InstallerLanguageOption("en-US", "English", "Segoe UI Variable Text, Segoe UI, Microsoft YaHei UI"),
        new InstallerLanguageOption("ja-JP", "日本語", "Segoe UI Variable Text, Segoe UI, Yu Gothic UI, Meiryo UI"),
        new InstallerLanguageOption("ko-KR", "한국어", "Segoe UI Variable Text, Segoe UI, Malgun Gothic"),
        new InstallerLanguageOption("fr-FR", "Français", "Segoe UI Variable Text, Segoe UI"),
        new InstallerLanguageOption("de-DE", "Deutsch", "Segoe UI Variable Text, Segoe UI"),
        new InstallerLanguageOption("es-ES", "Español", "Segoe UI Variable Text, Segoe UI")
    };

    private static readonly Dictionary<string, Dictionary<string, string>> Catalog = BuildCatalog();
    private static string _currentCode = DetectSystemLanguage();

    internal static InstallerLanguageOption[] Languages
    {
        get { return SupportedLanguages; }
    }

    internal static string CurrentCode
    {
        get { return _currentCode; }
    }

    internal static InstallerLanguageOption CurrentLanguage
    {
        get { return FindOption(_currentCode); }
    }

    internal static string SystemDetectedCode
    {
        get { return DetectSystemLanguage(); }
    }

    internal static string DetectSystemLanguage()
    {
        string matched;

        // 1. Current user's active Windows Display Language (matches Windows Settings UI)
        if (CultureInfo.CurrentUICulture != null && TryNormalizeLanguage(CultureInfo.CurrentUICulture.Name, out matched))
        {
            return matched;
        }

        // 2. Remaining user-configured Windows Preferred UI Languages (in priority order)
        try
        {
            using (Microsoft.Win32.RegistryKey desktopKey = Microsoft.Win32.Registry.CurrentUser.OpenSubKey(@"Control Panel\Desktop"))
            {
                if (desktopKey != null)
                {
                    string[] preferred = desktopKey.GetValue("PreferredUILanguages") as string[];
                    if (preferred != null)
                    {
                        for (int i = 0; i < preferred.Length; i++)
                        {
                            if (TryNormalizeLanguage(preferred[i], out matched))
                            {
                                return matched;
                            }
                        }
                    }
                }
            }
        }
        catch { }

        // 3. Regional format & OS base install UI language fallbacks
        CultureInfo[] fallbacks = new CultureInfo[]
        {
            CultureInfo.CurrentCulture,
            CultureInfo.InstalledUICulture
        };
        for (int i = 0; i < fallbacks.Length; i++)
        {
            CultureInfo c = fallbacks[i];
            if (c != null && TryNormalizeLanguage(c.Name, out matched))
            {
                return matched;
            }
        }
        return DefaultFallbackCode;
    }

    internal static bool TryNormalizeLanguage(string raw, out string normalized)
    {
        normalized = DefaultFallbackCode;
        if (string.IsNullOrWhiteSpace(raw)) return false;

        string tag = raw.Trim().Replace('_', '-').ToLowerInvariant();
        if (tag == "auto" || tag == "system")
        {
            normalized = DetectSystemLanguage();
            return true;
        }

        if (tag == "zh" || tag.StartsWith("zh-"))
        {
            if (tag.Contains("hant") || tag.EndsWith("-tw") || tag.EndsWith("-hk") || tag.EndsWith("-mo")
                || tag.Contains("-tw-") || tag.Contains("-hk-") || tag.Contains("-mo-"))
            {
                normalized = "zh-TW";
            }
            else
            {
                normalized = "zh-CN";
            }
            return true;
        }
        if (tag == "en" || tag.StartsWith("en-"))
        {
            normalized = "en-US";
            return true;
        }
        if (tag == "ja" || tag.StartsWith("ja-") || tag == "jp")
        {
            normalized = "ja-JP";
            return true;
        }
        if (tag == "ko" || tag.StartsWith("ko-") || tag == "kr")
        {
            normalized = "ko-KR";
            return true;
        }
        if (tag == "fr" || tag.StartsWith("fr-"))
        {
            normalized = "fr-FR";
            return true;
        }
        if (tag == "de" || tag.StartsWith("de-"))
        {
            normalized = "de-DE";
            return true;
        }
        if (tag == "es" || tag.StartsWith("es-"))
        {
            normalized = "es-ES";
            return true;
        }
        return false;
    }

    internal static string SetLanguage(string rawCode)
    {
        string normalized;
        if (TryNormalizeLanguage(rawCode, out normalized))
        {
            _currentCode = normalized;
        }
        else
        {
            _currentCode = DetectSystemLanguage();
        }
        return _currentCode;
    }

    internal static InstallerLanguageOption FindOption(string code)
    {
        for (int i = 0; i < SupportedLanguages.Length; i++)
        {
            if (string.Equals(SupportedLanguages[i].Code, code, StringComparison.OrdinalIgnoreCase))
            {
                return SupportedLanguages[i];
            }
        }
        return SupportedLanguages[2]; // en-US
    }

    internal static string T(string key)
    {
        Dictionary<string, string> table;
        string value;
        if (Catalog.TryGetValue(_currentCode, out table) && table.TryGetValue(key, out value))
        {
            return value;
        }
        if (Catalog.TryGetValue(DefaultFallbackCode, out table) && table.TryGetValue(key, out value))
        {
            return value;
        }
        return key;
    }

    internal static string F(string key, params object[] args)
    {
        string template = T(key);
        if (args == null || args.Length == 0) return template;
        try
        {
            return string.Format(CultureInfo.InvariantCulture, template, args);
        }
        catch
        {
            return template;
        }
    }

    private static Dictionary<string, Dictionary<string, string>> BuildCatalog()
    {
        var all = new Dictionary<string, Dictionary<string, string>>(StringComparer.OrdinalIgnoreCase);

        all["zh-CN"] = new Dictionary<string, string>(StringComparer.Ordinal)
        {
            { "WindowTitle", "Subwake 安装程序" },
            { "TooltipMinimize", "最小化" },
            { "TooltipClose", "关闭" },
            { "TooltipLanguage", "切换语言" },
            { "WelcomeSubtitle", "开始前，请为你的AI助手起个名字" },
            { "NamePlaceholder", "输入AI助手名称（必填，如 阿醒、小舟、Nova）" },
            { "HintRequired", "必填项 · 安装后也可在设置中随时修改" },
            { "HintPreviewFmt", "安装后AI助手将统一使用「{0}」" },
            { "ErrNameEmpty", "请输入AI助手名称" },
            { "ErrNameTooLong", "名称不能超过 32 个字符" },
            { "ErrNameControlChar", "名称不能包含换行符或控制字符" },
            { "BtnNext", "下一步" },
            { "BtnBack", "上一步" },
            { "CodexTitle", "按 Codex 的方式续接对话？" },
            { "CodexAllow", "允许 Subwake 按 Codex 的方式标记对话" },
            { "CodexDetail", "使用 ChatGPT 订阅时，Subwake 会在发给 OpenAI 的请求头中加上对话编号。重启后继续聊天仍用同一编号，方便服务端复用缓存。发送的消息、附件和工具结果会消耗套餐额度，缓存不保证命中。" },
            { "CodexChoice", "仍用 Subwake 登录，不读取 Codex 凭据，也不改变账号权限。不勾选就按原方式使用。自定义 API 不受影响。重新运行安装程序可修改。" },
            { "BtnInstall", "立即安装" },
            { "ToggleAdvancedOpen", "自定义安装选项" },
            { "ToggleAdvancedClose", "收起自定义选项" },
            { "LabelInstallDir", "安装位置" },
            { "LabelDataDir", "数据目录" },
            { "RestoreDataPath", "恢复原目录" },
            { "ConfirmDataSwitchFmt", "要更换数据目录吗？已有会话仍保存在原位置，新目录不会自动导入历史。\n\n原目录  {0}\n新目录  {1}" },
            { "ConfirmMissingDataFmt", "在原数据目录中找不到数据库。继续安装可能会打开空白工作区。确认继续吗？\n\n{0}" },
            { "BadgeKeepData", "保留已有数据" },
            { "BtnChange", "更改" },
            { "ChkDesktop", "桌面快捷方式" },
            { "ChkStartMenu", "开始菜单" },
            { "ChkStartup", "开机自启" },
            { "BrowseInstallDir", "选择 Subwake 安装目录" },
            { "BrowseDataDir", "选择 Subwake 数据目录" },
            { "InstallingTitle", "正在安装 Subwake" },
            { "InstallingSubtitleDefault", "正在准备运行环境…" },
            { "InstallingSubtitleFmt", "正在为AI助手「{0}」准备运行环境…" },
            { "StagePrepare", "准备安装…" },
            { "StagePrepareEnv", "准备安装环境…" },
            { "StageStopOld", "关闭运行中的旧版服务…" },
            { "StageReadPayload", "读取安装资源…" },
            { "StageVerifyPayload", "校验安装包完整性…" },
            { "StagePrepareComponents", "准备应用组件…" },
            { "StageExtractRuntime", "正在释放桌面运行环境…" },
            { "StageConfigureCore", "正在配置本地核心服务…" },
            { "StageWriteConfigFmt", "写入AI助手「{0}」配置…" },
            { "StageCreateShortcuts", "创建快捷方式与系统入口…" },
            { "StageComplete", "安装完成" },
            { "DoneTitle", "安装完成" },
            { "DoneSubtitleDefault", "你的AI助手已准备就绪" },
            { "DoneSubtitleFmt", "你的AI助手「{0}」已准备就绪" },
            { "BtnLaunchNow", "立即启动 Subwake" },
            { "BtnFinishLater", "稍后启动" },
            { "ErrLaunchFailedFmt", "无法启动 Subwake: {0}" },
            { "ErrInstallFailedTitle", "Subwake 安装失败" },
            { "ErrInstallFailedFmt", "安装过程中出现错误：\r\n{0}" },
            { "ErrSilentNeedNameFmt", "静默安装必须通过 --coordinator-name 指定有效的AI助手名称：{0}" },
            { "ErrInstallFailedLogFmt", "安装失败: {0}" },
            { "ErrInstallDirEmpty", "安装目录不能为空。" },
            { "ErrDataDirEmpty", "数据目录不能为空。" },
            { "ErrArgMissingPid", "缺少有效的更新进程 ID" },
            { "ErrArgMissingValFmt", "缺少 {0} 参数值" },
            { "ErrArgUnknownFmt", "未知参数: {0}" },
            { "ErrArgInvalidLangFmt", "不支持的语言参数: {0}" },
            { "ErrPayloadTruncated", "安装包文件不完整（缺少载荷尾标）。" },
            { "ErrPayloadInvalidMagic", "安装包载荷校验失败，请重新构建安装包。" },
            { "ErrPayloadInvalidLength", "安装包载荷长度异常，文件可能已损坏。" },
            { "ErrPayloadEof", "读取安装载荷时提前到达文件末尾。" },
            { "ErrPayloadTrailerEof", "无法读取完整的安装包尾标。" },
            { "ErrZipPathTraversalFmt", "检测到非法压缩包路径: {0}" },
            { "ShortcutDescFmt", "Subwake · AI助手：{0}" },
            { "UninstallShortcutName", "卸载 Subwake.lnk" },
            { "UninstallShortcutDesc", "卸载 Subwake" },
            { "RegCommentFmt", "AI助手名称：{0}" },
            { "SampleAssistantName", "阿醒" },
            { "UpdVersionMismatch", "下载版本与安装包中的版本不一致。" },
            { "UpdUnknownInstall", "无法识别已有的 Subwake 安装。" },
            { "UpdProcessMismatch", "更新进程与现有安装目录不匹配。" },
            { "UpdWaitExitTimeout", "等待 Subwake 退出超时。" },
            { "UpdComplete", "Subwake 更新完成" },
            { "UpdFailedLogFmt", "更新失败: {0}" },
            { "UpdFailedTitle", "Subwake 更新失败" },
            { "UpdDataInsideApp", "数据目录位于需要替换的应用组件内，已保留原安装。" },
            { "UpdMissingComponentFmt", "安装包缺少组件: {0}" },
            { "UpdMissingAssets", "安装包缺少应用资源。" },
            { "UpdProcessesBusy", "仍有 Subwake 进程占用安装目录。" },
            { "UpdSymlinkComponentFmt", "无法更新已重定向的应用组件：{0}" },
            { "UpdRollbackFailedFmt", "无法完整恢复旧版，备份保留于 {0}" },
            { "UninstTitle", "卸载 Subwake" },
            { "UninstSubtitleDefault", "将移除安装目录下的程序文件与快捷方式。" },
            { "UninstSubtitleNamedFmt", "将移除 Subwake（AI助手：{0}）程序文件与快捷方式。" },
            { "UninstRemoveData", "同时删除本地对话历史与配置数据" },
            { "UninstCancel", "取消" },
            { "UninstConfirm", "确认卸载" },
            { "UninstRetained", "已保留无法确认归属的文件。请检查 {0}。" },
            { "UninstDoneMsg", "Subwake 已卸载完成。" },
            { "UninstErrorFmt", "卸载过程中出现错误：\r\n{0}" },
            { "UninstInvalidDirFmt", "当前目录不是有效的 Subwake 安装目录：{0}" }
        };

        all["zh-TW"] = new Dictionary<string, string>(StringComparer.Ordinal)
        {
            { "WindowTitle", "Subwake 安裝程式" },
            { "TooltipMinimize", "最小化" },
            { "TooltipClose", "關閉" },
            { "TooltipLanguage", "切換語言" },
            { "WelcomeSubtitle", "開始前，請為你的 AI 助手取個名字" },
            { "NamePlaceholder", "輸入 AI 助手名稱（必填，如 阿醒、小舟、Nova）" },
            { "HintRequired", "必填項目 · 安裝後也可於設定中隨時修改" },
            { "HintPreviewFmt", "安裝後 AI 助手將統一使用「{0}」" },
            { "ErrNameEmpty", "請輸入 AI 助手名稱" },
            { "ErrNameTooLong", "名稱不能超過 32 個字元" },
            { "ErrNameControlChar", "名稱不能包含換行符號或控制字元" },
            { "BtnNext", "下一步" },
            { "BtnBack", "上一步" },
            { "CodexTitle", "採用 Codex 的方式延續對話？" },
            { "CodexAllow", "允許 Subwake 以 Codex 的方式標記對話" },
            { "CodexDetail", "使用 ChatGPT 訂閱時，Subwake 會在傳送給 OpenAI 的請求標頭中加入對話編號。重新啟動後沿用同一編號，方便伺服器重用快取。訊息、附件與工具結果會消耗方案額度，不保證命中快取。" },
            { "CodexChoice", "仍用 Subwake 登入，不讀取 Codex 憑證，也不變更帳號權限。不勾選即可維持原有方式。自訂 API 不受影響。重新執行安裝程式可修改。" },
            { "BtnInstall", "立即安裝" },
            { "ToggleAdvancedOpen", "自訂安裝選項" },
            { "ToggleAdvancedClose", "收合自訂選項" },
            { "LabelInstallDir", "安裝位置" },
            { "LabelDataDir", "資料目錄" },
            { "RestoreDataPath", "還原原目錄" },
            { "ConfirmDataSwitchFmt", "要更換資料目錄嗎？既有對話仍保存在原位置，新目錄不會自動匯入歷史。\n\n原目錄  {0}\n新目錄  {1}" },
            { "ConfirmMissingDataFmt", "在原資料目錄中找不到資料庫。繼續安裝可能會開啟空白工作區。要繼續嗎？\n\n{0}" },
            { "BadgeKeepData", "保留現有資料" },
            { "BtnChange", "變更" },
            { "ChkDesktop", "桌面捷徑" },
            { "ChkStartMenu", "開始功能表" },
            { "ChkStartup", "開機自動啟動" },
            { "BrowseInstallDir", "選擇 Subwake 安裝目錄" },
            { "BrowseDataDir", "選擇 Subwake 資料目錄" },
            { "InstallingTitle", "正在安裝 Subwake" },
            { "InstallingSubtitleDefault", "正在準備執行環境…" },
            { "InstallingSubtitleFmt", "正在為 AI 助手「{0}」準備執行環境…" },
            { "StagePrepare", "準備安裝…" },
            { "StagePrepareEnv", "準備安裝環境…" },
            { "StageStopOld", "關閉執行中的舊版服務…" },
            { "StageReadPayload", "讀取安裝資源…" },
            { "StageVerifyPayload", "驗證安裝檔完整性…" },
            { "StagePrepareComponents", "準備應用程式元件…" },
            { "StageExtractRuntime", "正在解壓縮桌面執行環境…" },
            { "StageConfigureCore", "正在設定本機核心服務…" },
            { "StageWriteConfigFmt", "寫入 AI 助手「{0}」設定…" },
            { "StageCreateShortcuts", "建立捷徑與系統入口…" },
            { "StageComplete", "安裝完成" },
            { "DoneTitle", "安裝完成" },
            { "DoneSubtitleDefault", "你的 AI 助手已準備就緒" },
            { "DoneSubtitleFmt", "你的 AI 助手「{0}」已準備就緒" },
            { "BtnLaunchNow", "立即啟動 Subwake" },
            { "BtnFinishLater", "稍後啟動" },
            { "ErrLaunchFailedFmt", "無法啟動 Subwake: {0}" },
            { "ErrInstallFailedTitle", "Subwake 安裝失敗" },
            { "ErrInstallFailedFmt", "安裝過程中發生錯誤：\r\n{0}" },
            { "ErrSilentNeedNameFmt", "靜默安裝必須透過 --coordinator-name 指定有效的 AI 助手名稱：{0}" },
            { "ErrInstallFailedLogFmt", "安裝失敗: {0}" },
            { "ErrInstallDirEmpty", "安裝目錄不能為空。" },
            { "ErrDataDirEmpty", "資料目錄不能為空。" },
            { "ErrArgMissingPid", "缺少有效的更新處理程序 ID" },
            { "ErrArgMissingValFmt", "缺少 {0} 參數值" },
            { "ErrArgUnknownFmt", "未知參數: {0}" },
            { "ErrArgInvalidLangFmt", "不支援的語言參數: {0}" },
            { "ErrPayloadTruncated", "安裝檔不完整（缺少承載尾標）。" },
            { "ErrPayloadInvalidMagic", "安裝檔承載驗證失敗，請重新建置安裝檔。" },
            { "ErrPayloadInvalidLength", "安裝檔承載長度異常，檔案可能已損毀。" },
            { "ErrPayloadEof", "讀取安裝承載時提前到達檔案結尾。" },
            { "ErrPayloadTrailerEof", "無法讀取完整的安裝檔尾標。" },
            { "ErrZipPathTraversalFmt", "偵測到無效的壓縮檔路徑: {0}" },
            { "ShortcutDescFmt", "Subwake · AI 助手：{0}" },
            { "UninstallShortcutName", "解除安裝 Subwake.lnk" },
            { "UninstallShortcutDesc", "解除安裝 Subwake" },
            { "RegCommentFmt", "AI 助手名稱：{0}" },
            { "SampleAssistantName", "阿醒" },
            { "UpdVersionMismatch", "下載版本與安裝檔中的版本不一致。" },
            { "UpdUnknownInstall", "無法識別現有的 Subwake 安裝。" },
            { "UpdProcessMismatch", "更新處理程序與現有安裝目錄不相符。" },
            { "UpdWaitExitTimeout", "等待 Subwake 結束逾時。" },
            { "UpdComplete", "Subwake 更新完成" },
            { "UpdFailedLogFmt", "更新失敗: {0}" },
            { "UpdFailedTitle", "Subwake 更新失敗" },
            { "UpdDataInsideApp", "資料目錄位於需要替換的應用程式元件內，已保留原安裝。" },
            { "UpdMissingComponentFmt", "安裝檔缺少元件: {0}" },
            { "UpdMissingAssets", "安裝檔缺少應用程式資源。" },
            { "UpdProcessesBusy", "仍有 Subwake 處理程序佔用安裝目錄。" },
            { "UpdSymlinkComponentFmt", "無法更新已重新導向的應用程式元件：{0}" },
            { "UpdRollbackFailedFmt", "無法完整還原舊版，備份保留於 {0}" },
            { "UninstTitle", "解除安裝 Subwake" },
            { "UninstSubtitleDefault", "將移除安裝目錄下的程式檔案與捷徑。" },
            { "UninstSubtitleNamedFmt", "將移除 Subwake（AI 助手：{0}）程式檔案與捷徑。" },
            { "UninstRemoveData", "同時刪除本機對話紀錄與設定資料" },
            { "UninstCancel", "取消" },
            { "UninstConfirm", "確認解除安裝" },
            { "UninstRetained", "已保留無法確認歸屬的檔案。請檢查 {0}。" },
            { "UninstDoneMsg", "Subwake 已解除安裝完成。" },
            { "UninstErrorFmt", "解除安裝過程中發生錯誤：\r\n{0}" },
            { "UninstInvalidDirFmt", "目前目錄不是有效的 Subwake 安裝目錄：{0}" }
        };

        all["en-US"] = new Dictionary<string, string>(StringComparer.Ordinal)
        {
            { "WindowTitle", "Subwake Setup" },
            { "TooltipMinimize", "Minimize" },
            { "TooltipClose", "Close" },
            { "TooltipLanguage", "Language" },
            { "WelcomeSubtitle", "Before you begin, give your AI assistant a name" },
            { "NamePlaceholder", "AI assistant name (required, e.g. Nova, Atlas)" },
            { "HintRequired", "Required · You can rename it anytime in Settings" },
            { "HintPreviewFmt", "Your AI assistant will be named \"{0}\" across Subwake" },
            { "ErrNameEmpty", "Please enter a name for your AI assistant" },
            { "ErrNameTooLong", "Name cannot exceed 32 characters" },
            { "ErrNameControlChar", "Name cannot contain line breaks or control characters" },
            { "BtnNext", "Continue" },
            { "BtnBack", "Back" },
            { "CodexTitle", "Codex-style conversation IDs" },
            { "CodexAllow", "Allow Subwake to label conversations like Codex" },
            { "CodexDetail", "Subwake will include the same conversation ID in request headers sent to OpenAI, even after a restart. This can help reuse cached input. Messages, attachments and tool results count toward your ChatGPT plan. Cache hits are not guaranteed." },
            { "CodexChoice", "Subwake keeps its own login and permissions. No Codex credentials are read. Leave this off to keep standard requests. Custom APIs are unaffected. Run setup again to change this choice." },
            { "BtnInstall", "Install Now" },
            { "ToggleAdvancedOpen", "Custom install options" },
            { "ToggleAdvancedClose", "Hide custom options" },
            { "LabelInstallDir", "Install location" },
            { "LabelDataDir", "Data folder" },
            { "RestoreDataPath", "Restore path" },
            { "ConfirmDataSwitchFmt", "Switch data folders? Existing conversations will stay in their original location. They will not be imported automatically.\n\nPrevious  {0}\nNew  {1}" },
            { "ConfirmMissingDataFmt", "The previous database could not be found. Continuing may open an empty workspace. Continue?\n\n{0}" },
            { "BadgeKeepData", "Keep existing data" },
            { "BtnChange", "Change" },
            { "ChkDesktop", "Desktop shortcut" },
            { "ChkStartMenu", "Start menu" },
            { "ChkStartup", "Launch at login" },
            { "BrowseInstallDir", "Choose Subwake installation folder" },
            { "BrowseDataDir", "Choose Subwake data folder" },
            { "InstallingTitle", "Installing Subwake" },
            { "InstallingSubtitleDefault", "Preparing your environment…" },
            { "InstallingSubtitleFmt", "Preparing environment for \"{0}\"…" },
            { "StagePrepare", "Preparing installation…" },
            { "StagePrepareEnv", "Preparing environment…" },
            { "StageStopOld", "Closing running Subwake services…" },
            { "StageReadPayload", "Reading installer package…" },
            { "StageVerifyPayload", "Verifying installer package…" },
            { "StagePrepareComponents", "Preparing application components…" },
            { "StageExtractRuntime", "Extracting desktop runtime…" },
            { "StageConfigureCore", "Configuring local core service…" },
            { "StageWriteConfigFmt", "Saving configuration for \"{0}\"…" },
            { "StageCreateShortcuts", "Creating shortcuts & system entries…" },
            { "StageComplete", "Installation complete" },
            { "DoneTitle", "Installation Complete" },
            { "DoneSubtitleDefault", "Your AI assistant is ready" },
            { "DoneSubtitleFmt", "Your AI assistant \"{0}\" is ready to go" },
            { "BtnLaunchNow", "Launch Subwake" },
            { "BtnFinishLater", "Launch later" },
            { "ErrLaunchFailedFmt", "Could not launch Subwake: {0}" },
            { "ErrInstallFailedTitle", "Subwake Installation Failed" },
            { "ErrInstallFailedFmt", "An error occurred during installation:\r\n{0}" },
            { "ErrSilentNeedNameFmt", "Silent install requires a valid --coordinator-name: {0}" },
            { "ErrInstallFailedLogFmt", "Installation failed: {0}" },
            { "ErrInstallDirEmpty", "Installation folder cannot be empty." },
            { "ErrDataDirEmpty", "Data folder cannot be empty." },
            { "ErrArgMissingPid", "Missing a valid updater process ID" },
            { "ErrArgMissingValFmt", "Missing value for {0}" },
            { "ErrArgUnknownFmt", "Unknown argument: {0}" },
            { "ErrArgInvalidLangFmt", "Unsupported language argument: {0}" },
            { "ErrPayloadTruncated", "Installer file is incomplete (missing payload trailer)." },
            { "ErrPayloadInvalidMagic", "Installer payload signature check failed. Please rebuild." },
            { "ErrPayloadInvalidLength", "Installer payload size is invalid; the file may be corrupted." },
            { "ErrPayloadEof", "Unexpected end of file while reading installer payload." },
            { "ErrPayloadTrailerEof", "Could not read complete installer trailer." },
            { "ErrZipPathTraversalFmt", "Unsafe archive path detected: {0}" },
            { "ShortcutDescFmt", "Subwake · AI Assistant: {0}" },
            { "UninstallShortcutName", "Uninstall Subwake.lnk" },
            { "UninstallShortcutDesc", "Uninstall Subwake" },
            { "RegCommentFmt", "AI Assistant: {0}" },
            { "SampleAssistantName", "Nova" },
            { "UpdVersionMismatch", "Downloaded version does not match this installer package." },
            { "UpdUnknownInstall", "Could not recognize an existing Subwake installation." },
            { "UpdProcessMismatch", "Updater process does not match the installation folder." },
            { "UpdWaitExitTimeout", "Timed out waiting for Subwake to exit." },
            { "UpdComplete", "Subwake update complete" },
            { "UpdFailedLogFmt", "Update failed: {0}" },
            { "UpdFailedTitle", "Subwake Update Failed" },
            { "UpdDataInsideApp", "Data folder is inside an application component; existing install was preserved." },
            { "UpdMissingComponentFmt", "Installer package is missing component: {0}" },
            { "UpdMissingAssets", "Installer package is missing application assets." },
            { "UpdProcessesBusy", "Subwake processes are still using the installation folder." },
            { "UpdSymlinkComponentFmt", "Cannot update redirected application component: {0}" },
            { "UpdRollbackFailedFmt", "Could not fully restore previous version; backup kept at {0}" },
            { "UninstTitle", "Uninstall Subwake" },
            { "UninstSubtitleDefault", "Removes application files and shortcuts from the install folder." },
            { "UninstSubtitleNamedFmt", "Removes Subwake (AI Assistant: {0}) files and shortcuts." },
            { "UninstRemoveData", "Also delete local chat history and settings" },
            { "UninstCancel", "Cancel" },
            { "UninstConfirm", "Uninstall" },
            { "UninstRetained", "Some files could not be verified as belonging to Subwake and were kept. Check {0}." },
            { "UninstDoneMsg", "Subwake has been uninstalled." },
            { "UninstErrorFmt", "An error occurred during uninstallation:\r\n{0}" },
            { "UninstInvalidDirFmt", "Not a valid Subwake installation folder: {0}" }
        };

        all["ja-JP"] = new Dictionary<string, string>(StringComparer.Ordinal)
        {
            { "WindowTitle", "Subwake セットアップ" },
            { "TooltipMinimize", "最小化" },
            { "TooltipClose", "閉じる" },
            { "TooltipLanguage", "言語を切り替え" },
            { "WelcomeSubtitle", "始める前に、AIアシスタントの名前を決めましょう" },
            { "NamePlaceholder", "AIアシスタント名（必須・例：ノヴァ、ソラ）" },
            { "HintRequired", "必須 · インストール後も設定からいつでも変更できます" },
            { "HintPreviewFmt", "AIアシスタントは「{0}」として設定されます" },
            { "ErrNameEmpty", "AIアシスタントの名前を入力してください" },
            { "ErrNameTooLong", "名前は 32 文字以内で入力してください" },
            { "ErrNameControlChar", "改行や制御文字は使用できません" },
            { "BtnNext", "次へ" },
            { "BtnBack", "戻る" },
            { "CodexTitle", "Codex リクエスト互換モード" },
            { "CodexAllow", "Codex 方式のセッションルーティングを許可" },
            { "CodexDetail", "Subwake は会話、添付ファイル、ツールの結果を OpenAI に送る際、続きのリクエストを識別できるよう同じセッション ID を付けます。ChatGPT の利用枠を消費します。キャッシュの再利用はサーバー次第です。" },
            { "CodexChoice", "Subwake で別途ログインします。Codex の認証情報は読み取りません。オフでも通常のプランとカスタム API を使えます。再度セットアップを実行すると変更できます。" },
            { "BtnInstall", "今すぐインストール" },
            { "ToggleAdvancedOpen", "カスタムインストール設定" },
            { "ToggleAdvancedClose", "カスタム設定を閉じる" },
            { "LabelInstallDir", "インストール先" },
            { "LabelDataDir", "データ保存先" },
            { "RestoreDataPath", "元に戻す" },
            { "ConfirmDataSwitchFmt", "データフォルダーを変更しますか？以前の会話は元の場所に残り、自動で移行されません。\n\n変更前  {0}\n変更後  {1}" },
            { "ConfirmMissingDataFmt", "以前のデータベースが見つかりません。空のワークスペースが開く場合があります。続行しますか？\n\n{0}" },
            { "BadgeKeepData", "既存データを保持" },
            { "BtnChange", "変更" },
            { "ChkDesktop", "デスクトップ" },
            { "ChkStartMenu", "スタートメニュー" },
            { "ChkStartup", "自動起動" },
            { "BrowseInstallDir", "Subwake のインストール先を選択" },
            { "BrowseDataDir", "Subwake のデータフォルダを選択" },
            { "InstallingTitle", "Subwake をインストール中" },
            { "InstallingSubtitleDefault", "実行環境を準備しています…" },
            { "InstallingSubtitleFmt", "AIアシスタント「{0}」の環境を準備しています…" },
            { "StagePrepare", "インストールを準備しています…" },
            { "StagePrepareEnv", "環境を準備しています…" },
            { "StageStopOld", "実行中の旧サービスを終了しています…" },
            { "StageReadPayload", "インストールリソースを読み込んでいます…" },
            { "StageVerifyPayload", "インストーラーを検証しています…" },
            { "StagePrepareComponents", "アプリコンポーネントを準備しています…" },
            { "StageExtractRuntime", "デスクトップ環境を展開しています…" },
            { "StageConfigureCore", "ローカルコアサービスを設定しています…" },
            { "StageWriteConfigFmt", "「{0}」の設定を書き込んでいます…" },
            { "StageCreateShortcuts", "ショートカットとシステム登録を作成しています…" },
            { "StageComplete", "インストール完了" },
            { "DoneTitle", "インストール完了" },
            { "DoneSubtitleDefault", "AIアシスタントの準備が整いました" },
            { "DoneSubtitleFmt", "AIアシスタント「{0}」の準備が整いました" },
            { "BtnLaunchNow", "今すぐ Subwake を起動" },
            { "BtnFinishLater", "後で起動する" },
            { "ErrLaunchFailedFmt", "Subwake を起動できませんでした: {0}" },
            { "ErrInstallFailedTitle", "Subwake インストールエラー" },
            { "ErrInstallFailedFmt", "インストール中にエラーが発生しました：\r\n{0}" },
            { "ErrSilentNeedNameFmt", "サイレントインストールには有効な --coordinator-name が必要です：{0}" },
            { "ErrInstallFailedLogFmt", "インストール失敗: {0}" },
            { "ErrInstallDirEmpty", "インストール先フォルダを指定してください。" },
            { "ErrDataDirEmpty", "データフォルダを指定してください。" },
            { "ErrArgMissingPid", "有効な更新プロセス ID が指定されていません" },
            { "ErrArgMissingValFmt", "{0} の値が不足しています" },
            { "ErrArgUnknownFmt", "不明な引数: {0}" },
            { "ErrArgInvalidLangFmt", "未対応の言語指定です: {0}" },
            { "ErrPayloadTruncated", "インストーラーファイルが不完全です（末尾情報が見つかりません）。" },
            { "ErrPayloadInvalidMagic", "インストーラーの署名検証に失敗しました。" },
            { "ErrPayloadInvalidLength", "ペイロードサイズが不正です。ファイルが破損している可能性があります。" },
            { "ErrPayloadEof", "ペイロードの読み込み中に予期せず終端に到達しました。" },
            { "ErrPayloadTrailerEof", "インストーラーの末尾情報を読み込めませんでした。" },
            { "ErrZipPathTraversalFmt", "不正なアーカイブパスを検出しました: {0}" },
            { "ShortcutDescFmt", "Subwake · AIアシスタント：{0}" },
            { "UninstallShortcutName", "Subwake をアンインストール.lnk" },
            { "UninstallShortcutDesc", "Subwake をアンインストール" },
            { "RegCommentFmt", "AIアシスタント：{0}" },
            { "SampleAssistantName", "ノヴァ" },
            { "UpdVersionMismatch", "ダウンロードしたバージョンがインストーラーと一致しません。" },
            { "UpdUnknownInstall", "既存の Subwake インストールを認識できませんでした。" },
            { "UpdProcessMismatch", "更新プロセスが既存のインストール先と一致しません。" },
            { "UpdWaitExitTimeout", "Subwake の終了待機がタイムアウトしました。" },
            { "UpdComplete", "Subwake の更新が完了しました" },
            { "UpdFailedLogFmt", "更新失敗: {0}" },
            { "UpdFailedTitle", "Subwake 更新失敗" },
            { "UpdDataInsideApp", "データフォルダがアプリ内部にあるため、既存環境を保持しました。" },
            { "UpdMissingComponentFmt", "インストーラーに必要なファイルが不足しています: {0}" },
            { "UpdMissingAssets", "インストーラーにアセットが含まれていません。" },
            { "UpdProcessesBusy", "Subwake のプロセスがまだインストール先を使用中です。" },
            { "UpdSymlinkComponentFmt", "リダイレクトされたコンポーネントは更新できません: {0}" },
            { "UpdRollbackFailedFmt", "旧バージョンの完全な復元に失敗しました。バックアップ先: {0}" },
            { "UninstTitle", "Subwake をアンインストール" },
            { "UninstSubtitleDefault", "インストール先のプログラムとショートカットを削除します。" },
            { "UninstSubtitleNamedFmt", "Subwake（AIアシスタント：{0}）のプログラムとショートカットを削除します。" },
            { "UninstRemoveData", "ローカルのチャット履歴と設定データも削除する" },
            { "UninstCancel", "キャンセル" },
            { "UninstConfirm", "アンインストール" },
            { "UninstRetained", "Subwake のファイルと確認できないものは残しました。{0} をご確認ください。" },
            { "UninstDoneMsg", "Subwake のアンインストールが完了しました。" },
            { "UninstErrorFmt", "アンインストール中にエラーが発生しました：\r\n{0}" },
            { "UninstInvalidDirFmt", "有効な Subwake インストールフォルダではありません：{0}" }
        };

        all["ko-KR"] = new Dictionary<string, string>(StringComparer.Ordinal)
        {
            { "WindowTitle", "Subwake 설치 프로그램" },
            { "TooltipMinimize", "최소화" },
            { "TooltipClose", "닫기" },
            { "TooltipLanguage", "언어 변경" },
            { "WelcomeSubtitle", "시작하기 전에 AI 어시스턴트 이름을 지어주세요" },
            { "NamePlaceholder", "AI 어시스턴트 이름 (필수, 예: 노바, 아라)" },
            { "HintRequired", "필수 항목 · 설치 후 설정에서 언제든 변경 가능" },
            { "HintPreviewFmt", "설치 후 AI 어시스턴트 이름이 \"{0}\"으로 적용됩니다" },
            { "ErrNameEmpty", "AI 어시스턴트 이름을 입력해주세요" },
            { "ErrNameTooLong", "이름은 32자를 초과할 수 없습니다" },
            { "ErrNameControlChar", "줄바꿈이나 제어 문자는 포함할 수 없습니다" },
            { "BtnNext", "다음" },
            { "BtnBack", "뒤로" },
            { "CodexTitle", "Codex 요청 호환 모드" },
            { "CodexAllow", "Subwake에서 Codex 방식의 세션 라우팅 허용" },
            { "CodexDetail", "대화, 첨부 파일, 도구 결과를 OpenAI에 보낼 때 동일한 세션 ID를 포함하여 서버가 후속 요청을 구분하도록 돕습니다. ChatGPT 사용 한도가 차감되며 캐시 적중 여부는 서버에 따라 달라집니다." },
            { "CodexChoice", "Subwake에서 별도로 로그인합니다. Codex 로그인 파일은 읽지 않습니다. 꺼 두어도 일반 구독과 사용자 지정 API를 쓸 수 있습니다. 설치 프로그램을 다시 실행해 변경할 수 있습니다." },
            { "BtnInstall", "지금 설치" },
            { "ToggleAdvancedOpen", "사용자 지정 설치 옵션" },
            { "ToggleAdvancedClose", "사용자 지정 옵션 접기" },
            { "LabelInstallDir", "설치 위치" },
            { "LabelDataDir", "데이터 폴더" },
            { "RestoreDataPath", "경로 복원" },
            { "ConfirmDataSwitchFmt", "데이터 폴더를 변경하시겠습니까? 기존 대화는 원래 폴더에 남으며 자동으로 가져오지 않습니다.\n\n이전  {0}\n새 폴더  {1}" },
            { "ConfirmMissingDataFmt", "기존 데이터베이스를 찾을 수 없습니다. 빈 작업 공간이 열릴 수 있습니다. 계속하시겠습니까?\n\n{0}" },
            { "BadgeKeepData", "기존 데이터 유지" },
            { "BtnChange", "변경" },
            { "ChkDesktop", "바탕 화면 바로가기" },
            { "ChkStartMenu", "시작 메뉴" },
            { "ChkStartup", "자동 실행" },
            { "BrowseInstallDir", "Subwake 설치 폴더 선택" },
            { "BrowseDataDir", "Subwake 데이터 폴더 선택" },
            { "InstallingTitle", "Subwake 설치 중" },
            { "InstallingSubtitleDefault", "실행 환경을 준비하고 있습니다…" },
            { "InstallingSubtitleFmt", "AI 어시스턴트 \"{0}\" 환경을 준비하고 있습니다…" },
            { "StagePrepare", "설치 준비 중…" },
            { "StagePrepareEnv", "설치 환경 준비 중…" },
            { "StageStopOld", "실행 중인 이전 서비스 종료 중…" },
            { "StageReadPayload", "설치 리소스 읽는 중…" },
            { "StageVerifyPayload", "설치 패키지 무결성 확인 중…" },
            { "StagePrepareComponents", "앱 구성 요소 준비 중…" },
            { "StageExtractRuntime", "데스크톱 런타임 압축 해제 중…" },
            { "StageConfigureCore", "로컬 코어 서비스 구성 중…" },
            { "StageWriteConfigFmt", "\"{0}\" 구성 저장 중…" },
            { "StageCreateShortcuts", "바로가기 및 시스템 항목 생성 중…" },
            { "StageComplete", "설치 완료" },
            { "DoneTitle", "설치 완료" },
            { "DoneSubtitleDefault", "AI 어시스턴트가 준비되었습니다" },
            { "DoneSubtitleFmt", "AI 어시스턴트 \"{0}\"이(가) 준비되었습니다" },
            { "BtnLaunchNow", "지금 Subwake 시작" },
            { "BtnFinishLater", "나중에 시작" },
            { "ErrLaunchFailedFmt", "Subwake를 시작할 수 없습니다: {0}" },
            { "ErrInstallFailedTitle", "Subwake 설치 실패" },
            { "ErrInstallFailedFmt", "설치 중 오류가 발생했습니다:\r\n{0}" },
            { "ErrSilentNeedNameFmt", "자동 설치 시 유효한 --coordinator-name이 필요합니다: {0}" },
            { "ErrInstallFailedLogFmt", "설치 실패: {0}" },
            { "ErrInstallDirEmpty", "설치 폴더는 비워둘 수 없습니다." },
            { "ErrDataDirEmpty", "데이터 폴더는 비워둘 수 없습니다." },
            { "ErrArgMissingPid", "유효한 업데이트 프로세스 ID가 없습니다" },
            { "ErrArgMissingValFmt", "{0} 값이 누락되었습니다" },
            { "ErrArgUnknownFmt", "알 수 없는 인수: {0}" },
            { "ErrArgInvalidLangFmt", "지원하지 않는 언어 인수: {0}" },
            { "ErrPayloadTruncated", "설치 파일이 불완전합니다(페이로드 트레일러 누락)." },
            { "ErrPayloadInvalidMagic", "설치 파일 서명 확인에 실패했습니다." },
            { "ErrPayloadInvalidLength", "페이로드 크기가 올바르지 않습니다. 파일이 손상되었을 수 있습니다." },
            { "ErrPayloadEof", "설치 페이로드를 읽는 중 예기치 않게 파일 끝에 도달했습니다." },
            { "ErrPayloadTrailerEof", "설치 파일 트레일러를 읽을 수 없습니다." },
            { "ErrZipPathTraversalFmt", "안전하지 않은 압축 경로가 감지되었습니다: {0}" },
            { "ShortcutDescFmt", "Subwake · AI 어시스턴트: {0}" },
            { "UninstallShortcutName", "Subwake 제거.lnk" },
            { "UninstallShortcutDesc", "Subwake 제거" },
            { "RegCommentFmt", "AI 어시스턴트: {0}" },
            { "SampleAssistantName", "노바" },
            { "UpdVersionMismatch", "다운로드한 버전이 설치 패키지와 일치하지 않습니다." },
            { "UpdUnknownInstall", "기존 Subwake 설치를 확인할 수 없습니다." },
            { "UpdProcessMismatch", "업데이트 프로세스가 설치 폴더와 일치하지 않습니다." },
            { "UpdWaitExitTimeout", "Subwake 종료 대기 시간이 초과되었습니다." },
            { "UpdComplete", "Subwake 업데이트 완료" },
            { "UpdFailedLogFmt", "업데이트 실패: {0}" },
            { "UpdFailedTitle", "Subwake 업데이트 실패" },
            { "UpdDataInsideApp", "데이터 폴더가 앱 구성 요소 내부에 있어 기존 설치를 유지했습니다." },
            { "UpdMissingComponentFmt", "설치 패키지에 구성 요소가 누락되었습니다: {0}" },
            { "UpdMissingAssets", "설치 패키지에 앱 리소스가 누락되었습니다." },
            { "UpdProcessesBusy", "Subwake 프로세스가 여전히 설치 폴더를 사용 중입니다." },
            { "UpdSymlinkComponentFmt", "리디렉션된 구성 요소는 업데이트할 수 없습니다: {0}" },
            { "UpdRollbackFailedFmt", "이전 버전을 완전히 복원하지 못했습니다. 백업 위치: {0}" },
            { "UninstTitle", "Subwake 제거" },
            { "UninstSubtitleDefault", "설치 폴더의 프로그램 파일과 바로가기를 제거합니다." },
            { "UninstSubtitleNamedFmt", "Subwake(AI 어시스턴트: {0}) 파일과 바로가기를 제거합니다." },
            { "UninstRemoveData", "로컬 대화 기록 및 설정 데이터도 함께 삭제" },
            { "UninstCancel", "취소" },
            { "UninstConfirm", "제거" },
            { "UninstRetained", "Subwake 파일인지 확인할 수 없는 항목은 남겨 두었습니다. {0} 폴더를 확인하세요." },
            { "UninstDoneMsg", "Subwake 제거가 완료되었습니다." },
            { "UninstErrorFmt", "제거 중 오류가 발생했습니다:\r\n{0}" },
            { "UninstInvalidDirFmt", "유효한 Subwake 설치 폴더가 아닙니다: {0}" }
        };

        all["fr-FR"] = new Dictionary<string, string>(StringComparer.Ordinal)
        {
            { "WindowTitle", "Installation de Subwake" },
            { "TooltipMinimize", "Réduire" },
            { "TooltipClose", "Fermer" },
            { "TooltipLanguage", "Langue" },
            { "WelcomeSubtitle", "Avant de commencer, nommez votre assistant IA" },
            { "NamePlaceholder", "Nom de l'assistant IA (requis, ex. Nova, Atlas)" },
            { "HintRequired", "Requis · Modifiable à tout moment dans les paramètres" },
            { "HintPreviewFmt", "Votre assistant IA s'appellera « {0} » dans Subwake" },
            { "ErrNameEmpty", "Veuillez saisir un nom pour votre assistant IA" },
            { "ErrNameTooLong", "Le nom ne peut pas dépasser 32 caractères" },
            { "ErrNameControlChar", "Le nom ne peut pas contenir de sauts de ligne ni de caractères de contrôle" },
            { "BtnNext", "Continuer" },
            { "BtnBack", "Retour" },
            { "CodexTitle", "Compatibilité avec Codex" },
            { "CodexAllow", "Autoriser le routage de session de type Codex" },
            { "CodexDetail", "Subwake ajoutera un identifiant de session stable aux messages, fichiers et résultats d’outils envoyés à OpenAI pour relier les requêtes. Elles consomment votre quota ChatGPT. Le serveur décide de la réutilisation du cache." },
            { "CodexChoice", "Connectez-vous dans Subwake. Vos identifiants Codex restent privés. Sans cette option, l’abonnement standard et les API personnalisées restent disponibles. Relancez l’installation pour modifier ce choix." },
            { "BtnInstall", "Installer maintenant" },
            { "ToggleAdvancedOpen", "Options d'installation" },
            { "ToggleAdvancedClose", "Masquer les options" },
            { "LabelInstallDir", "Dossier d'installation" },
            { "LabelDataDir", "Dossier de données" },
            { "RestoreDataPath", "Rétablir" },
            { "ConfirmDataSwitchFmt", "Changer de dossier de données ? Les conversations resteront dans le dossier initial sans importation automatique.\n\nAncien  {0}\nNouveau  {1}" },
            { "ConfirmMissingDataFmt", "La base précédente est introuvable. Un espace de travail vide pourrait apparaître. Continuer ?\n\n{0}" },
            { "BadgeKeepData", "Données conservées" },
            { "BtnChange", "Modifier" },
            { "ChkDesktop", "Bureau" },
            { "ChkStartMenu", "Menu Démarrer" },
            { "ChkStartup", "Au démarrage" },
            { "BrowseInstallDir", "Choisir le dossier d'installation de Subwake" },
            { "BrowseDataDir", "Choisir le dossier de données de Subwake" },
            { "InstallingTitle", "Installation de Subwake" },
            { "InstallingSubtitleDefault", "Préparation de l'environnement…" },
            { "InstallingSubtitleFmt", "Préparation de l'environnement pour « {0} »…" },
            { "StagePrepare", "Préparation de l'installation…" },
            { "StagePrepareEnv", "Préparation de l'environnement…" },
            { "StageStopOld", "Fermeture des services Subwake actifs…" },
            { "StageReadPayload", "Lecture des ressources d'installation…" },
            { "StageVerifyPayload", "Vérification de l'intégrité du paquet…" },
            { "StagePrepareComponents", "Préparation des composants…" },
            { "StageExtractRuntime", "Extraction de l'environnement bureau…" },
            { "StageConfigureCore", "Configuration du service local…" },
            { "StageWriteConfigFmt", "Enregistrement de la configuration de « {0} »…" },
            { "StageCreateShortcuts", "Création des raccourcis…" },
            { "StageComplete", "Installation terminée" },
            { "DoneTitle", "Installation terminée" },
            { "DoneSubtitleDefault", "Votre assistant IA est prêt" },
            { "DoneSubtitleFmt", "Votre assistant IA « {0} » est prêt" },
            { "BtnLaunchNow", "Lancer Subwake" },
            { "BtnFinishLater", "Lancer plus tard" },
            { "ErrLaunchFailedFmt", "Impossible de lancer Subwake : {0}" },
            { "ErrInstallFailedTitle", "Échec de l'installation" },
            { "ErrInstallFailedFmt", "Une erreur est survenue lors de l'installation :\r\n{0}" },
            { "ErrSilentNeedNameFmt", "L'installation silencieuse nécessite un --coordinator-name valide : {0}" },
            { "ErrInstallFailedLogFmt", "Échec de l'installation : {0}" },
            { "ErrInstallDirEmpty", "Le dossier d'installation ne peut pas être vide." },
            { "ErrDataDirEmpty", "Le dossier de données ne peut pas être vide." },
            { "ErrArgMissingPid", "ID de processus de mise à jour invalide" },
            { "ErrArgMissingValFmt", "Valeur manquante pour {0}" },
            { "ErrArgUnknownFmt", "Argument inconnu : {0}" },
            { "ErrArgInvalidLangFmt", "Langue non prise en charge : {0}" },
            { "ErrPayloadTruncated", "Fichier d'installation incomplet (en-tête final manquant)." },
            { "ErrPayloadInvalidMagic", "Échec de la vérification de signature du paquet." },
            { "ErrPayloadInvalidLength", "Taille du paquet invalide ; le fichier est peut-être corrompu." },
            { "ErrPayloadEof", "Fin de fichier inattendue lors de la lecture du paquet." },
            { "ErrPayloadTrailerEof", "Impossible de lire la signature finale du paquet." },
            { "ErrZipPathTraversalFmt", "Chemin d'archive non sécurisé détecté : {0}" },
            { "ShortcutDescFmt", "Subwake · Assistant IA : {0}" },
            { "UninstallShortcutName", "Désinstaller Subwake.lnk" },
            { "UninstallShortcutDesc", "Désinstaller Subwake" },
            { "RegCommentFmt", "Assistant IA : {0}" },
            { "SampleAssistantName", "Nova" },
            { "UpdVersionMismatch", "La version téléchargée ne correspond pas à ce programme d'installation." },
            { "UpdUnknownInstall", "Installation Subwake existante introuvable." },
            { "UpdProcessMismatch", "Le processus de mise à jour ne correspond pas au dossier d'installation." },
            { "UpdWaitExitTimeout", "Délai d'attente dépassé pour la fermeture de Subwake." },
            { "UpdComplete", "Mise à jour de Subwake terminée" },
            { "UpdFailedLogFmt", "Échec de la mise à jour : {0}" },
            { "UpdFailedTitle", "Échec de la mise à jour Subwake" },
            { "UpdDataInsideApp", "Le dossier de données se trouve dans un composant applicatif ; l'installation a été préservée." },
            { "UpdMissingComponentFmt", "Composant manquant dans le paquet : {0}" },
            { "UpdMissingAssets", "Ressources applicatives manquantes dans le paquet." },
            { "UpdProcessesBusy", "Des processus Subwake utilisent encore le dossier d'installation." },
            { "UpdSymlinkComponentFmt", "Impossible de mettre à jour le composant redirigé : {0}" },
            { "UpdRollbackFailedFmt", "Restauration complète impossible ; sauvegarde conservée dans {0}" },
            { "UninstTitle", "Désinstaller Subwake" },
            { "UninstSubtitleDefault", "Supprime les fichiers de l'application et les raccourcis." },
            { "UninstSubtitleNamedFmt", "Supprime Subwake (Assistant IA : {0}) et ses raccourcis." },
            { "UninstRemoveData", "Supprimer aussi l'historique local et les paramètres" },
            { "UninstCancel", "Annuler" },
            { "UninstConfirm", "Désinstaller" },
            { "UninstRetained", "Certains fichiers n’ont pas pu être attribués à Subwake et ont été conservés. Vérifiez {0}." },
            { "UninstDoneMsg", "Subwake a été désinstallé." },
            { "UninstErrorFmt", "Une erreur est survenue lors de la désinstallation :\r\n{0}" },
            { "UninstInvalidDirFmt", "Dossier d'installation Subwake invalide : {0}" }
        };

        all["de-DE"] = new Dictionary<string, string>(StringComparer.Ordinal)
        {
            { "WindowTitle", "Subwake Setup" },
            { "TooltipMinimize", "Minimieren" },
            { "TooltipClose", "Schließen" },
            { "TooltipLanguage", "Sprache" },
            { "WelcomeSubtitle", "Gib deinem KI-Assistenten vor dem Start einen Namen" },
            { "NamePlaceholder", "Name des KI-Assistenten (erforderlich, z. B. Nova)" },
            { "HintRequired", "Erforderlich · Jederzeit in den Einstellungen änderbar" },
            { "HintPreviewFmt", "Dein KI-Assistent heißt in Subwake „{0}“" },
            { "ErrNameEmpty", "Bitte gib einen Namen für deinen KI-Assistenten ein" },
            { "ErrNameTooLong", "Der Name darf maximal 32 Zeichen lang sein" },
            { "ErrNameControlChar", "Der Name darf keine Zeilenumbrüche oder Steuerzeichen enthalten" },
            { "BtnNext", "Weiter" },
            { "BtnBack", "Zurück" },
            { "CodexTitle", "Codex-Kompatibilität" },
            { "CodexAllow", "Sitzungsrouting wie in Codex erlauben" },
            { "CodexDetail", "Subwake sendet Nachrichten, Anhänge und Tool-Ergebnisse mit einer festen Sitzungs-ID an OpenAI. So erkennt der Server Folgeanfragen. Anfragen verbrauchen ChatGPT-Kontingent. Der Server entscheidet über die Cache-Nutzung." },
            { "CodexChoice", "Melden Sie sich in Subwake separat an. Codex-Zugangsdaten bleiben unberührt. Das Standardabo und eigene APIs sind auch ohne diese Option verfügbar. Sie können die Wahl im Setup ändern." },
            { "BtnInstall", "Jetzt installieren" },
            { "ToggleAdvancedOpen", "Installationsoptionen" },
            { "ToggleAdvancedClose", "Optionen ausblenden" },
            { "LabelInstallDir", "Installationsordner" },
            { "LabelDataDir", "Datenordner" },
            { "RestoreDataPath", "Zurücksetzen" },
            { "ConfirmDataSwitchFmt", "Datenordner wechseln? Vorhandene Unterhaltungen bleiben am bisherigen Ort und werden nicht automatisch importiert.\n\nBisher  {0}\nNeu  {1}" },
            { "ConfirmMissingDataFmt", "Die bisherige Datenbank wurde nicht gefunden. Es könnte ein leerer Arbeitsbereich geöffnet werden. Fortfahren?\n\n{0}" },
            { "BadgeKeepData", "Daten behalten" },
            { "BtnChange", "Ändern" },
            { "ChkDesktop", "Desktop-Symbol" },
            { "ChkStartMenu", "Startmenü" },
            { "ChkStartup", "Autostart" },
            { "BrowseInstallDir", "Installationsordner für Subwake wählen" },
            { "BrowseDataDir", "Datenordner für Subwake wählen" },
            { "InstallingTitle", "Subwake wird installiert" },
            { "InstallingSubtitleDefault", "Umgebung wird vorbereitet…" },
            { "InstallingSubtitleFmt", "Umgebung für „{0}“ wird vorbereitet…" },
            { "StagePrepare", "Installation wird vorbereitet…" },
            { "StagePrepareEnv", "Umgebung wird vorbereitet…" },
            { "StageStopOld", "Laufende Subwake-Dienste werden beendet…" },
            { "StageReadPayload", "Installationspaket wird gelesen…" },
            { "StageVerifyPayload", "Installationspaket wird überprüft…" },
            { "StagePrepareComponents", "Komponenten werden vorbereitet…" },
            { "StageExtractRuntime", "Desktop-Laufzeit wird entpackt…" },
            { "StageConfigureCore", "Lokaler Kerndienst wird eingerichtet…" },
            { "StageWriteConfigFmt", "Konfiguration für „{0}“ wird gespeichert…" },
            { "StageCreateShortcuts", "Verknüpfungen werden erstellt…" },
            { "StageComplete", "Installation abgeschlossen" },
            { "DoneTitle", "Installation abgeschlossen" },
            { "DoneSubtitleDefault", "Dein KI-Assistent ist einsatzbereit" },
            { "DoneSubtitleFmt", "Dein KI-Assistent „{0}“ ist einsatzbereit" },
            { "BtnLaunchNow", "Subwake jetzt starten" },
            { "BtnFinishLater", "Später starten" },
            { "ErrLaunchFailedFmt", "Subwake konnte nicht gestartet werden: {0}" },
            { "ErrInstallFailedTitle", "Subwake-Installation fehlgeschlagen" },
            { "ErrInstallFailedFmt", "Bei der Installation ist ein Fehler aufgetreten:\r\n{0}" },
            { "ErrSilentNeedNameFmt", "Die stille Installation erfordert ein gültiges --coordinator-name: {0}" },
            { "ErrInstallFailedLogFmt", "Installation fehlgeschlagen: {0}" },
            { "ErrInstallDirEmpty", "Der Installationsordner darf nicht leer sein." },
            { "ErrDataDirEmpty", "Der Datenordner darf nicht leer sein." },
            { "ErrArgMissingPid", "Ungültige Update-Prozess-ID" },
            { "ErrArgMissingValFmt", "Fehlender Wert für {0}" },
            { "ErrArgUnknownFmt", "Unbekannter Parameter: {0}" },
            { "ErrArgInvalidLangFmt", "Nicht unterstützte Sprache: {0}" },
            { "ErrPayloadTruncated", "Installationsdatei ist unvollständig (Signatur fehlt)." },
            { "ErrPayloadInvalidMagic", "Paket-Signaturprüfung fehlgeschlagen." },
            { "ErrPayloadInvalidLength", "Ungültige Paketgröße; Datei ist möglicherweise beschädigt." },
            { "ErrPayloadEof", "Unerwartetes Dateiende beim Lesen des Pakets." },
            { "ErrPayloadTrailerEof", "Paket-Trailer konnte nicht vollständig gelesen werden." },
            { "ErrZipPathTraversalFmt", "Unsicherer Archivpfad erkannt: {0}" },
            { "ShortcutDescFmt", "Subwake · KI-Assistent: {0}" },
            { "UninstallShortcutName", "Subwake deinstallieren.lnk" },
            { "UninstallShortcutDesc", "Subwake deinstallieren" },
            { "RegCommentFmt", "KI-Assistent: {0}" },
            { "SampleAssistantName", "Nova" },
            { "UpdVersionMismatch", "Die heruntergeladene Version passt nicht zu diesem Installer." },
            { "UpdUnknownInstall", "Bestehende Subwake-Installation nicht erkannt." },
            { "UpdProcessMismatch", "Update-Prozess stimmt nicht mit dem Installationsordner überein." },
            { "UpdWaitExitTimeout", "Zeitüberschreitung beim Warten auf das Beenden von Subwake." },
            { "UpdComplete", "Subwake-Update abgeschlossen" },
            { "UpdFailedLogFmt", "Update fehlgeschlagen: {0}" },
            { "UpdFailedTitle", "Subwake-Update fehlgeschlagen" },
            { "UpdDataInsideApp", "Der Datenordner liegt innerhalb einer App-Komponente; bestehende Installation wurde behalten." },
            { "UpdMissingComponentFmt", "Komponente fehlt im Installationspaket: {0}" },
            { "UpdMissingAssets", "App-Ressourcen fehlen im Installationspaket." },
            { "UpdProcessesBusy", "Subwake-Prozesse verwenden den Installationsordner noch." },
            { "UpdSymlinkComponentFmt", "Umgeleitete Komponente kann nicht aktualisiert werden: {0}" },
            { "UpdRollbackFailedFmt", "Vorherige Version konnte nicht vollständig wiederhergestellt werden; Sicherung in {0}" },
            { "UninstTitle", "Subwake deinstallieren" },
            { "UninstSubtitleDefault", "Entfernt Programmdateien und Verknüpfungen aus dem Installationsordner." },
            { "UninstSubtitleNamedFmt", "Entfernt Subwake (KI-Assistent: {0}) und zugehörige Verknüpfungen." },
            { "UninstRemoveData", "Auch lokalen Chatverlauf und Einstellungen löschen" },
            { "UninstCancel", "Abbrechen" },
            { "UninstConfirm", "Deinstallieren" },
            { "UninstRetained", "Dateien, die Subwake nicht eindeutig zugeordnet werden konnten, wurden beibehalten. Bitte prüfen Sie {0}." },
            { "UninstDoneMsg", "Subwake wurde deinstalliert." },
            { "UninstErrorFmt", "Bei der Deinstallation ist ein Fehler aufgetreten:\r\n{0}" },
            { "UninstInvalidDirFmt", "Kein gültiger Subwake-Installationsordner: {0}" }
        };

        all["es-ES"] = new Dictionary<string, string>(StringComparer.Ordinal)
        {
            { "WindowTitle", "Instalador de Subwake" },
            { "TooltipMinimize", "Minimizar" },
            { "TooltipClose", "Cerrar" },
            { "TooltipLanguage", "Idioma" },
            { "WelcomeSubtitle", "Antes de empezar, ponle un nombre a tu asistente de IA" },
            { "NamePlaceholder", "Nombre del asistente de IA (obligatorio, ej. Nova)" },
            { "HintRequired", "Obligatorio · Puedes cambiarlo luego en Ajustes" },
            { "HintPreviewFmt", "Tu asistente de IA se llamará «{0}» en Subwake" },
            { "ErrNameEmpty", "Introduce un nombre para tu asistente de IA" },
            { "ErrNameTooLong", "El nombre no puede superar los 32 caracteres" },
            { "ErrNameControlChar", "El nombre no puede incluir saltos de línea ni caracteres de control" },
            { "BtnNext", "Continuar" },
            { "BtnBack", "Atrás" },
            { "CodexTitle", "Compatibilidad con Codex" },
            { "CodexAllow", "Permitir el enrutamiento de sesiones al estilo Codex" },
            { "CodexDetail", "Subwake añadirá un identificador de sesión estable a los mensajes, archivos y resultados de herramientas enviados a OpenAI para enlazar solicitudes. Se consumirá tu cuota de ChatGPT. La caché depende del servidor." },
            { "CodexChoice", "Inicia sesión en Subwake. No se leen tus credenciales de Codex. Sin esta opción puedes usar la suscripción estándar y tus propias API. Vuelve a ejecutar el instalador para cambiar la opción." },
            { "BtnInstall", "Instalar ahora" },
            { "ToggleAdvancedOpen", "Opciones de instalación" },
            { "ToggleAdvancedClose", "Ocultar opciones" },
            { "LabelInstallDir", "Carpeta de instalación" },
            { "LabelDataDir", "Carpeta de datos" },
            { "RestoreDataPath", "Restaurar" },
            { "ConfirmDataSwitchFmt", "¿Cambiar la carpeta de datos? Las conversaciones se conservarán en la ubicación anterior sin importarse automáticamente.\n\nAnterior  {0}\nNueva  {1}" },
            { "ConfirmMissingDataFmt", "No se encontró la base de datos anterior. Podría abrirse un espacio de trabajo vacío. ¿Continuar?\n\n{0}" },
            { "BadgeKeepData", "Conservar datos" },
            { "BtnChange", "Cambiar" },
            { "ChkDesktop", "Escritorio" },
            { "ChkStartMenu", "Menú Inicio" },
            { "ChkStartup", "Al iniciar sesión" },
            { "BrowseInstallDir", "Seleccionar carpeta de instalación de Subwake" },
            { "BrowseDataDir", "Seleccionar carpeta de datos de Subwake" },
            { "InstallingTitle", "Instalando Subwake" },
            { "InstallingSubtitleDefault", "Preparando el entorno…" },
            { "InstallingSubtitleFmt", "Preparando el entorno para «{0}»…" },
            { "StagePrepare", "Preparando instalación…" },
            { "StagePrepareEnv", "Preparando entorno…" },
            { "StageStopOld", "Cerrando servicios activos de Subwake…" },
            { "StageReadPayload", "Leyendo paquete de instalación…" },
            { "StageVerifyPayload", "Verificando integridad del instalador…" },
            { "StagePrepareComponents", "Preparando componentes…" },
            { "StageExtractRuntime", "Extrayendo entorno de escritorio…" },
            { "StageConfigureCore", "Configurando servicio local…" },
            { "StageWriteConfigFmt", "Guardando configuración de «{0}»…" },
            { "StageCreateShortcuts", "Creando accesos directos…" },
            { "StageComplete", "Instalación completada" },
            { "DoneTitle", "Instalación completada" },
            { "DoneSubtitleDefault", "Tu asistente de IA está listo" },
            { "DoneSubtitleFmt", "Tu asistente de IA «{0}» está listo" },
            { "BtnLaunchNow", "Abrir Subwake ahora" },
            { "BtnFinishLater", "Abrir más tarde" },
            { "ErrLaunchFailedFmt", "No se pudo iniciar Subwake: {0}" },
            { "ErrInstallFailedTitle", "Error de instalación" },
            { "ErrInstallFailedFmt", "Ocurrió un error durante la instalación:\r\n{0}" },
            { "ErrSilentNeedNameFmt", "La instalación silenciosa requiere un --coordinator-name válido: {0}" },
            { "ErrInstallFailedLogFmt", "Error de instalación: {0}" },
            { "ErrInstallDirEmpty", "La carpeta de instalación no puede estar vacía." },
            { "ErrDataDirEmpty", "La carpeta de datos no puede estar vacía." },
            { "ErrArgMissingPid", "Falta un ID de proceso de actualización válido" },
            { "ErrArgMissingValFmt", "Falta el valor para {0}" },
            { "ErrArgUnknownFmt", "Argumento desconocido: {0}" },
            { "ErrArgInvalidLangFmt", "Idioma no compatible: {0}" },
            { "ErrPayloadTruncated", "El instalador está incompleto (falta la firma final)." },
            { "ErrPayloadInvalidMagic", "Error al verificar la firma del paquete." },
            { "ErrPayloadInvalidLength", "Tamaño de paquete no válido; el archivo podría estar dañado." },
            { "ErrPayloadEof", "Fin de archivo inesperado al leer el paquete." },
            { "ErrPayloadTrailerEof", "No se pudo leer la firma final del instalador." },
            { "ErrZipPathTraversalFmt", "Se detectó una ruta de archivo no segura: {0}" },
            { "ShortcutDescFmt", "Subwake · Asistente de IA: {0}" },
            { "UninstallShortcutName", "Desinstalar Subwake.lnk" },
            { "UninstallShortcutDesc", "Desinstalar Subwake" },
            { "RegCommentFmt", "Asistente de IA: {0}" },
            { "SampleAssistantName", "Nova" },
            { "UpdVersionMismatch", "La versión descargada no coincide con este instalador." },
            { "UpdUnknownInstall", "No se pudo reconocer una instalación existente de Subwake." },
            { "UpdProcessMismatch", "El proceso de actualización no coincide con la carpeta instalada." },
            { "UpdWaitExitTimeout", "Tiempo de espera agotado al cerrar Subwake." },
            { "UpdComplete", "Actualización de Subwake completada" },
            { "UpdFailedLogFmt", "Error de actualización: {0}" },
            { "UpdFailedTitle", "Error al actualizar Subwake" },
            { "UpdDataInsideApp", "La carpeta de datos está dentro de un componente de la app; se conservó la instalación." },
            { "UpdMissingComponentFmt", "Falta un componente en el paquete: {0}" },
            { "UpdMissingAssets", "Faltan recursos de la aplicación en el paquete." },
            { "UpdProcessesBusy", "Aún hay procesos de Subwake usando la carpeta de instalación." },
            { "UpdSymlinkComponentFmt", "No se puede actualizar un componente redirigido: {0}" },
            { "UpdRollbackFailedFmt", "No se pudo restaurar la versión anterior; copia guardada en {0}" },
            { "UninstTitle", "Desinstalar Subwake" },
            { "UninstSubtitleDefault", "Elimina los archivos de la aplicación y los accesos directos." },
            { "UninstSubtitleNamedFmt", "Elimina Subwake (Asistente de IA: {0}) y sus accesos directos." },
            { "UninstRemoveData", "Eliminar también el historial local y la configuración" },
            { "UninstCancel", "Cancelar" },
            { "UninstConfirm", "Desinstalar" },
            { "UninstRetained", "Se conservaron los archivos que no se pudieron identificar como propios de Subwake. Revisa {0}." },
            { "UninstDoneMsg", "Subwake se ha desinstalado correctamente." },
            { "UninstErrorFmt", "Ocurrió un error durante la desinstalación:\r\n{0}" },
            { "UninstInvalidDirFmt", "No es una carpeta de instalación válida de Subwake: {0}" }
        };

        return all;
    }
}
