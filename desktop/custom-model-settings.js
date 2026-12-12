/* CodeY section in the desktop Configuration settings page. */
globalThis.CodeYCustomModels = globalThis.CodeYCustomModels || (() => {
  const components = new WeakMap();
  const request = (path, body) => window.codeyBridge.request({ path, body });
  const blank = { name: "", model: "", url: "", protocol: "", api_key: "", context_window: "32768",
    input_price: "", output_price: "", efforts: ["low", "medium", "high"], vision: false };
  const providers = [
    ["OpenAI", "https://api.openai.com/v1", "responses"],
    ["Anthropic", "https://api.anthropic.com/v1", "chat_completions"],
    ["Google Gemini", "https://generativelanguage.googleapis.com/v1beta/openai", "chat_completions"],
    ["DeepSeek", "https://api.deepseek.com/v1", "chat_completions"],
    ["xAI", "https://api.x.ai/v1", "chat_completions"],
    ["Mistral", "https://api.mistral.ai/v1", "chat_completions"],
    ["Kimi", "https://api.moonshot.ai/v1", "chat_completions"],
    ["Kimi Code", "https://api.kimi.ai/coding/v1", "responses"],
    ["MiniMax", "https://api.minimax.io/v1", "chat_completions"],
    ["Z.ai", "https://api.z.ai/api/paas/v4", "chat_completions"],
    ["Alibaba Cloud / Qwen", "https://dashscope-intl.aliyuncs.com/compatible-mode/v1", "chat_completions"],
    ["Groq", "https://api.groq.com/openai/v1", "chat_completions"],
    ["OpenRouter", "https://openrouter.ai/api/v1", "chat_completions"],
    ["Together AI", "https://api.together.xyz/v1", "chat_completions"],
  ];
  const levels = ["minimal", "low", "medium", "high", "xhigh", "max", "ultra"];
  const emptyPreferences = [null, null, null, null, null];

  function settingsComponent(requireNative) {
    const React = requireNative("zd8w");
    const h = React.createElement;
    const Button = requireNative("ygO2").$;
    const inputStyle = "w-full rounded-lg border border-default bg-surface px-3 py-2 text-sm text-default";
    return function CustomModels({ startAdding = false }) {
      const { queryClient } = requireNative("zTeN").gh(requireNative("OWtl").u);
      const [models, setModels] = React.useState(null);
      const [connection, setConnection] = React.useState(null);
      const [provider, setProvider] = React.useState("");
      const [draft, setDraft] = React.useState(blank);
      const [adding, setAdding] = React.useState(startAdding);
      const [editing, setEditing] = React.useState(null);
      const [savedModel, setSavedModel] = React.useState(null);
      const [removing, setRemoving] = React.useState(null);
      const [busy, setBusy] = React.useState(false);
      const [error, setError] = React.useState("");
      const [preferenceDraft, setPreferenceDraft] = React.useState(null);
      const [preferenceSaved, setPreferenceSaved] = React.useState(false);
      const savedPreferences = connection?.modelPreferences || emptyPreferences;
      const preferenceSlots = preferenceDraft || savedPreferences;
      const preferenceModels = (connection?.preferenceModels || []).filter((entry) =>
        entry.source !== "api" || models?.some((model) => model.id === entry.id));
      const preferencesChanged = preferenceSlots.some((id, index) => id !== savedPreferences[index]);
      const summaryModel = connection?.promptSummaryModel || "";
      React.useEffect(() => {
        let active = true;
        let timer;
        async function read() {
          try {
            const status = await request("/api/model-connections");
            if (!active) return;
            setConnection(status);
            setModels(status.models);
            if (status.chatgpt && connection?.loginPending) {
              await request("/api/model-connections", { apply: true });
              window.dispatchEvent(new Event("codey-model-connections"));
            } else if (status.loginPending) {
              timer = setTimeout(read, 1500);
            }
          } catch (failure) { if (active) setError(failure.message); }
        }
        void read();
        return () => { active = false; clearTimeout(timer); };
      }, [connection?.loginPending]);

      async function changeLogin(action) {
        await save("/api/model-connections/chatgpt", { action }, () =>
          setConnection((previous) => ({ ...previous, loginPending: action === "start" })));
      }
      function selectProvider(value) {
        setProvider(value);
        const preset = providers.find(([name]) => name === value);
        setDraft({ ...blank, url: preset?.[1] || "", protocol: preset?.[2] || "" });
        setError("");
      }
      function closeForm() {
        setAdding(false);
        setEditing(null);
        selectProvider("");
      }
      function openEditor(model) {
        setSavedModel(null);
        void save("/api/custom-models/details", { id: model.id }, (details) => {
          const suffix = details.protocol === "chat_completions" ? "/chat/completions" : "/responses";
          setDraft({ ...blank, name: details.name, model: details.model, api_key: details.api_key,
            protocol: details.protocol || "responses",
            url: details.url.endsWith(suffix) ? details.url.slice(0, -suffix.length) : details.url,
            context_window: String(details.context_window || blank.context_window),
            input_price: details.input_price == null ? "" : String(details.input_price),
            output_price: details.output_price == null ? "" : String(details.output_price),
            efforts: details.efforts || [], vision: details.vision === true });
          setAdding(false);
          setProvider("");
          setRemoving(null);
          setEditing(details.id);
        });
      }
      async function modelChanged() {
        void queryClient?.invalidateQueries({ queryKey: ["models", "list"] });
        window.dispatchEvent(new Event("codey-model-connections"));
        setConnection(await request("/api/model-connections", { apply: true }));
      }

      function update(key, value) { setDraft((previous) => ({ ...previous, [key]: value })); }
      async function save(path, body, onSaved) {
        setBusy(true);
        setError("");
        try {
          const result = await request(path, body);
          onSaved(result);
          if (path === "/api/custom-models/connect" || path === "/api/custom-models/remove" ||
              path === "/api/custom-models/update") await modelChanged();
        } catch (failure) { setError(failure.message); }
        finally { setBusy(false); }
      }
      function updatePreference(index, value) {
        setPreferenceSaved(false);
        setPreferenceDraft((previous) => (previous || savedPreferences).map((id, slot) => slot === index ? value : id));
      }
      async function savePreferences() {
        await save("/api/model-preferences", { preferences: preferenceSlots }, (result) => {
          setConnection((previous) => ({ ...previous, modelPreferences: result.modelPreferences }));
          setPreferenceDraft(null);
          setPreferenceSaved(true);
        });
      }
      function field(label, key, attributes = {}) {
        return h("label", { className: "flex min-w-0 flex-col gap-1 text-sm" }, label,
          h("input", { className: inputStyle, value: draft[key], onChange: (event) => update(key, event.target.value), ...attributes }));
      }
      const button = (text, fn, attributes = {}) => h(Button, { type: "button", color: "secondary", onClick: fn, disabled: busy, ...attributes }, text);
      const modelForm = (adding || editing) && h("form", { className: "flex flex-col gap-3 rounded-xl border border-default p-4", onSubmit: (event) => {
          event.preventDefault();
          const unitPrice = (value) => draft.model.trim() && value !== "" ? Number(value) : null;
          const settings = { ...draft, context_window: Number(draft.context_window),
            input_price: unitPrice(draft.input_price), output_price: unitPrice(draft.output_price) };
          if (editing) {
            void save("/api/custom-models/update", { id: editing, ...settings }, (updated) => {
              setModels((previous) => previous.map((item) => item.id === updated.id ? updated : item));
              setSavedModel(updated.id);
              closeForm();
            });
          } else {
            void save("/api/custom-models/connect", settings, (result) => {
              const added = Array.isArray(result) ? result : [result];
              setModels((previous) => [...(previous || []), ...added]);
              closeForm();
            });
          }
        } },
        !editing && h("label", { className: "flex min-w-0 flex-col gap-1 text-sm" }, "服务商",
          h("select", { className: inputStyle, value: provider, onChange: (event) => selectProvider(event.target.value) },
            h("option", { value: "" }, "自由配置"),
            ...providers.map(([name]) => h("option", { key: name, value: name }, name)))),
        h("label", { className: "flex min-w-0 flex-col gap-1 text-sm" }, "API 协议",
          h("select", { className: inputStyle, value: draft.protocol, onChange: (event) => update("protocol", event.target.value) },
            h("option", { value: "" }, "按完整端点判断，默认 Responses"),
            h("option", { value: "responses" }, "Responses"), h("option", { value: "chat_completions" }, "Chat Completions"))),
        field("API 地址", "url", { required: true, type: "url", placeholder: "https://api.example.com/v1", maxLength: 2048 }),
        field(editing || provider ? "API Key" : "API Key（接口无需认证时可留空）", "api_key",
          { type: editing ? "text" : "password", required: !editing && Boolean(provider),
            autoComplete: "off", spellCheck: false, maxLength: 4096 }),
        h("details", { className: "text-sm", open: editing ? true : undefined },
          h("summary", { className: "cursor-pointer text-secondary" }, "高级设置"),
          h("div", { className: "mt-3 flex flex-col gap-3" },
            field(editing ? "API 模型 ID" : "API 模型 ID（选填）", "model",
              { required: Boolean(editing), maxLength: 240, placeholder: editing ? "" : "留空时自动获取模型列表" }),
            draft.model.trim() && field("显示名称（选填）", "name", { maxLength: 120 }),
            field("上下文长度（Token）", "context_window", { required: true, type: "number", min: 1024, max: 10000000 }),
            draft.model.trim() && h("div", { className: "grid grid-cols-2 gap-3" },
              field("输入价（美元 / 百万 Token）", "input_price", { type: "number", min: 0, step: "any", placeholder: "选填" }),
              field("输出价（美元 / 百万 Token）", "output_price", { type: "number", min: 0, step: "any", placeholder: "选填" })),
            h("fieldset", { className: "flex flex-wrap gap-2" }, h("legend", { className: "mb-1" }, "支持的思考等级（选填）"),
              ...levels.map((level) => h("label", { key: level, className: "inline-flex items-center gap-1" },
                h("input", { type: "checkbox", checked: draft.efforts.includes(level), onChange: (event) =>
                  update("efforts", event.target.checked ? [...draft.efforts, level] : draft.efforts.filter((value) => value !== level)) }), level))),
            h("label", { className: "flex items-center gap-2" }, h("input", { type: "checkbox", checked: draft.vision,
              onChange: (event) => update("vision", event.target.checked) }), "支持图片输入"))),
        h("div", { className: "flex justify-end gap-2" }, button("取消", closeForm),
          button(editing ? (busy ? "保存中…" : "保存修改") : (busy ? "连接中…" : "连接并保存"),
            undefined, { type: "submit", color: "primary" })));
      return h("section", { className: "flex w-full flex-col gap-4", "aria-label": "配置模型" },
        h("div", { className: "flex items-start justify-between gap-3" },
          h("div", null, h("h2", { className: "text-base font-semibold" }, "配置模型"),
            h("p", { className: "mt-1 text-sm text-secondary" }, "连接 API 服务后，协调器可从可用模型中按任务选择。")),
          !adding && !editing && button("连接 API 服务", () => { setSavedModel(null); setAdding(true); })),
        h("section", { className: "flex flex-col gap-2 rounded-xl border border-default p-4" },
          h("label", { className: "flex min-w-0 flex-col gap-2 text-sm font-semibold" }, "对话摘要模型",
            h("select", { className: inputStyle + " font-normal", value: summaryModel, disabled: busy || !connection,
              "aria-describedby": "codey-summary-model-description",
              onChange: (event) => save("/api/prompt-summary-settings", { model_id: event.target.value || null }, (result) =>
                setConnection((previous) => ({ ...previous, promptSummaryModel: result.promptSummaryModel }))) },
            h("option", { value: "" }, "自动 · 最低已知费用"),
            summaryModel && !preferenceModels.some((entry) => entry.id === summaryModel) &&
              h("option", { value: summaryModel, disabled: true }, "当前不可用 · " + summaryModel),
            ...preferenceModels.map((entry) => h("option", { key: entry.id, value: entry.id }, entry.name)))),
          h("p", { id: "codey-summary-model-description", className: "text-xs text-secondary" },
            "按 API 单价和可用订阅额度估算。缺少价格时优先选轻量模型。")),
        h("section", { className: "flex flex-col gap-3 rounded-xl border border-default p-4", "aria-label": "偏好设置" },
          h("div", null, h("h3", { className: "text-sm font-semibold" }, "偏好设置"),
            h("p", { id: "codey-model-preferences-description", className: "mt-1 text-sm text-secondary" },
              "几个模型都能胜任时，协调器优先使用这里选的模型。1 最优先，最多选 5 个，可全部留空。")),
          !preferenceModels.length && connection && h("p", { className: "text-sm text-secondary" }, "连接模型后即可选择。"),
          h("div", { className: "flex flex-col gap-2" },
            ...preferenceSlots.map((id, index) => h("label",
              { key: index, className: "flex min-w-0 items-center gap-3 text-sm" },
              h("span", { className: "shrink-0 text-secondary" }, "优先 " + (index + 1)),
              h("select", { className: inputStyle, value: id ?? "", disabled: busy || !connection ||
                  (!preferenceModels.length && !id),
                "aria-describedby": "codey-model-preferences-description",
                onChange: (event) => updatePreference(index, event.target.value || null) },
              h("option", { value: "" }, "未设置"),
              id && !preferenceModels.some((entry) => entry.id === id) &&
                h("option", { value: id }, "当前不可用 · " + id),
              ...preferenceModels.map((entry) => h("option", {
                key: entry.id, value: entry.id,
                disabled: entry.id !== id && preferenceSlots.includes(entry.id),
              }, entry.name + (entry.source === "openai" && connection?.chatgpt ? " · ChatGPT 订阅" :
                entry.source === "openai" ? " · OpenAI" : " · API"))))))),
          h("div", { className: "flex items-center justify-end gap-3" },
            preferenceSaved && h("span", { role: "status", className: "text-xs text-secondary" }, "已保存"),
            button("保存偏好", savePreferences, { disabled: busy || !connection || !preferencesChanged }))),
        h("div", { className: "flex items-center justify-between gap-3 rounded-lg border border-default p-3" },
          h("div", null, h("div", { className: "text-sm font-medium" }, "ChatGPT 订阅"),
            h("p", { role: "status", className: "mt-1 text-xs text-secondary" },
              connection?.chatgpt ? "已连接" : connection?.loginPending ? "请在浏览器中完成授权" : "使用 ChatGPT 账号和订阅额度")),
          connection?.loginPending ? button("取消登录", () => changeLogin("cancel")) :
            !connection?.chatgpt && button("登录 ChatGPT", () => changeLogin("start"), { disabled: busy || !connection })),
        error && h("p", { role: "alert", className: "text-sm text-danger" }, error),
        models?.map((model) => h("div", { key: model.id, className: "flex flex-col gap-3 rounded-lg border border-default p-3" },
          h("div", { className: "flex items-center justify-between gap-3" },
          h("div", { className: "min-w-0" }, h("div", { className: "truncate text-sm font-medium" }, model.name),
            h("div", { className: "break-all text-xs text-secondary" }, (model.protocol === "chat_completions" ? "Chat Completions" : "Responses") + " · " + model.model + " · " + model.url)),
          removing === model.id ? h("div", { className: "flex shrink-0 items-center gap-2" },
            button("取消", () => setRemoving(null)),
            button("确认删除", () => save("/api/custom-models/remove", { id: model.id }, () => {
              setModels((previous) => previous.filter((entry) => entry.id !== model.id)); setRemoving(null);
            }))) : h("div", { className: "flex shrink-0 items-center gap-2" },
            button("查看 / 修改", () => openEditor(model), { disabled: busy || editing === model.id,
              "aria-label": "查看或修改 " + model.name }),
            button("删除", () => setRemoving(model.id), { disabled: busy || editing === model.id,
              "aria-label": "删除 " + model.name }))),
          savedModel === model.id && h("span", { role: "status", className: "text-xs text-secondary" }, "已保存修改"),
          editing === model.id && modelForm)),
        adding && modelForm);
    };
  }

  return { render(requireNative, props) {
    if (!components.has(requireNative)) components.set(requireNative, settingsComponent(requireNative));
    const React = requireNative("zd8w");
    return React.createElement(components.get(requireNative), props);
  } };
})();
