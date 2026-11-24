/* Native Dot components with CodeY's durable coordinator as their data source. */
globalThis.CodeYDot = globalThis.CodeYDot || (() => {
  console.info("CodeYDot native integration 1");
  const cache = new WeakMap();
  const sessionListeners = new Set();
  const sidebarBoundaries = new WeakMap();
  let boundNativeRequire;
  const entryId = "codey:coordinator";
  const route = "/dots/home?codey=1";
  // apply-branding.py swaps these placeholders for the SVG markup in assets/.
  const logoSmall = "__CODEY_LOGO_SMALL__";
  const logoLarge = "__CODEY_LOGO_LARGE__";
  const logo = (createElement, markup, props = {}) => createElement("span", { ...props,
    className: ["cy-logo", props.className].filter(Boolean).join(" "), "aria-hidden": true,
    dangerouslySetInnerHTML: { __html: markup } });
  const labels = { idle: "空闲", model: "正在处理", tool: "执行中", waiting_agents: "等待执行代理",
    waiting_user: "等待回复", completed: "已完成", interrupted: "已中断", failed: "失败",
    pending: "等待依赖", ready: "可执行", running: "进行中", cancelled: "已取消" };
  const activeAgentStatuses = new Set(["model", "tool", "waiting_agents", "waiting_user", "inProgress", "running", "pendingInit", "starting", "queued", "recovering"]);
  const api = (path, body) => window.codeyBridge.request({ path, body });
  const taskIntensities = { light: "轻度", basic: "基础", standard: "标准", deep: "深入", very_high: "超高", extreme: "极致" };
  const waitingStyles = `
    [role="dialog"]:has([data-codey-history]) { width:min(880px,calc(100vw - 32px)); max-width:calc(100vw - 32px); }
    .codey-reply-waiting { display:inline-flex; align-items:center; gap:8px; vertical-align:middle; }
    .codey-reply-dots { display:inline-flex; align-items:center; gap:4px; height:16px; }
    .codey-reply-dots > span { width:5px; height:5px; border-radius:50%; background:currentColor;
      opacity:.4; animation:codey-reply-pulse 1.2s linear infinite; }
    .codey-reply-dots > span:nth-child(2) { animation-delay:160ms; }
    .codey-reply-dots > span:nth-child(3) { animation-delay:320ms; }
    .cy-chat-process > summary { cursor:pointer; color:var(--cy-muted); font-size:13px; }
    .cy-chat-process > summary:focus-visible { outline:2px solid var(--cy-accent); outline-offset:3px; }
    .cy-chat-process-body { display:grid; gap:8px; margin-top:8px; padding-left:12px;
      border-left:1px solid var(--cy-border); }
    [data-codey-dot], [data-codey-sidebar] {
      --cy-text: var(--color-text); --cy-muted: var(--color-text-secondary);
      --cy-border: var(--color-border); --cy-surface: var(--color-surface);
      --cy-soft: color-mix(in oklab, var(--color-text) 3.5%, transparent);
      --cy-softer: color-mix(in oklab, var(--color-text) 6%, transparent);
      --cy-accent: light-dark(#4f46e5, #a5b4fc);
      --cy-active: light-dark(#4f46e5, #818cf8); --cy-done: light-dark(#059669, #34d399);
      --cy-warn: light-dark(#d97706, #fbbf24); --cy-error: light-dark(#dc2626, #f87171); --cy-idle: var(--color-text-secondary);
      --cy-shadow: 0 1px 2px rgb(0 0 0 / .04), 0 4px 16px -6px rgb(0 0 0 / .08);
    }
    .codey-session-meta { display:inline-flex; align-items:center; gap:6px; flex-shrink:0; }
    .codey-session-status { display:inline-flex; align-items:center; gap:5px; white-space:nowrap; font-size:11.5px; color:var(--cy-muted); }
    .codey-session-status[data-running="true"]::before { content:""; width:6px; height:6px; border-radius:50%;
      background:var(--cy-active); box-shadow:0 0 0 3px color-mix(in oklab, var(--cy-active) 18%, transparent); animation:codey-breathe 2s ease-in-out infinite; }
    .codey-session-unread { min-width:18px; padding:0 5px; border-radius:9px; background:var(--cy-text); color:var(--cy-surface);
      font-size:11px; font-weight:600; line-height:18px; text-align:center; font-variant-numeric:tabular-nums; }
    .cy-brand { display:flex; align-items:center; gap:10px; font-weight:600; letter-spacing:-.01em; }
    .cy-logo { display:inline-flex; flex-shrink:0; color:inherit; }
    .cy-logo > svg { width:100%; height:100%; display:block; }
    .cy-brand .cy-logo { width:22px; height:22px; }
    .cy-input { width:100%; height:34px; border:1px solid transparent; border-radius:9px; background:var(--cy-softer);
      padding:0 12px; font-size:13px; color:var(--cy-text); outline:none; transition:background .15s, border-color .15s, box-shadow .15s; }
    .cy-input::placeholder { color:var(--cy-muted); }
    .cy-input:focus { background:var(--cy-surface); border-color:var(--cy-border); box-shadow:0 0 0 3px color-mix(in oklab, var(--cy-accent) 16%, transparent); }
    textarea.cy-input, input.cy-input.cy-tall { height:auto; padding:9px 12px; }
    .cy-header { display:flex; align-items:center; justify-content:space-between; gap:16px; padding:14px 24px;
      border-bottom:1px solid var(--cy-border); background:color-mix(in oklab, var(--cy-surface) 85%, transparent); backdrop-filter:blur(12px); }
    .cy-title { font-size:15px; font-weight:600; letter-spacing:-.015em; line-height:20px; }
    .cy-subtitle { display:flex; align-items:center; gap:6px; margin-top:2px; font-size:12px; color:var(--cy-muted); }
    .cy-toolbar { display:flex; align-items:center; gap:2px; padding:3px; border-radius:11px; background:var(--cy-soft); border:1px solid var(--cy-border); }
    .cy-toolbar button { height:28px; border-radius:8px; font-size:12.5px; }
    .cy-dot { display:inline-block; flex-shrink:0; width:7px; height:7px; border-radius:50%; background:var(--cy-idle); }
    [data-tone="active"] > .cy-dot, .cy-dot[data-tone="active"] { background:var(--cy-active); animation:codey-breathe 2s ease-in-out infinite; }
    [data-tone="done"] > .cy-dot, .cy-dot[data-tone="done"] { background:var(--cy-done); }
    [data-tone="warn"] > .cy-dot, .cy-dot[data-tone="warn"] { background:var(--cy-warn); }
    [data-tone="error"] > .cy-dot, .cy-dot[data-tone="error"] { background:var(--cy-error); }
    .cy-pill { display:inline-flex; align-items:center; gap:6px; flex-shrink:0; height:22px; padding:0 9px; border-radius:11px;
      font-size:11.5px; font-weight:500; color:var(--cy-muted); background:var(--cy-soft); white-space:nowrap; }
    .cy-pill[data-tone="active"] { color:var(--cy-active); background:color-mix(in oklab, var(--cy-active) 10%, transparent); }
    .cy-pill[data-tone="done"] { color:var(--cy-done); background:color-mix(in oklab, var(--cy-done) 10%, transparent); }
    .cy-pill[data-tone="warn"] { color:var(--cy-warn); background:color-mix(in oklab, var(--cy-warn) 12%, transparent); }
    .cy-pill[data-tone="error"] { color:var(--cy-error); background:color-mix(in oklab, var(--cy-error) 10%, transparent); }
    .cy-empty { max-width:420px; margin:0 auto; padding:72px 16px 32px; text-align:center; }
    .cy-empty .cy-logo { display:block; width:64px; height:64px; margin:0 auto 20px; color:var(--cy-text); }
    .cy-empty h2 { font-size:22px; font-weight:600; letter-spacing:-.025em; color:var(--cy-text); margin-bottom:8px; }
    .cy-empty p { font-size:13.5px; line-height:1.6; color:var(--cy-muted); }
    .cy-alert { display:flex; align-items:center; gap:10px; margin:12px 0; padding:10px 14px; border-radius:12px; font-size:13px;
      color:var(--cy-text); border:1px solid color-mix(in oklab, var(--cy-error) 28%, transparent); background:color-mix(in oklab, var(--cy-error) 6%, transparent); }
    .cy-alert::before { content:""; width:6px; height:6px; flex-shrink:0; border-radius:50%; background:var(--cy-error); }
    .cy-card { border:1px solid var(--cy-border); border-radius:14px; background:var(--cy-surface); box-shadow:var(--cy-shadow); }
    .cy-request { margin:16px 0; padding:16px 18px; border-left:3px solid var(--cy-accent); font-size:13px; }
    .cy-request strong { display:block; font-size:13.5px; font-weight:600; margin-bottom:2px; }
    .cy-request pre { margin:12px 0; padding:10px 12px; border-radius:10px; background:var(--cy-soft); font-size:12px; line-height:1.55; }
    .cy-aside { width:320px; flex-shrink:0; display:flex; flex-direction:column; min-height:0; border-left:1px solid var(--cy-border);
      background:light-dark(color-mix(in oklab, var(--cy-surface) 97%, #000), color-mix(in oklab, var(--cy-surface) 96%, #fff)); }
    .cy-aside[data-mode="expanded"] { width:min(62%, 880px); }
    .cy-aside-head { padding:18px 18px 14px; border-bottom:1px solid var(--cy-border); }
    .cy-aside-controls { display:flex; align-items:center; gap:2px; margin:-4px -6px -4px 0; }
    .cy-icon-button { display:inline-flex; align-items:center; justify-content:center; width:28px; height:28px; border-radius:8px;
      color:var(--cy-muted); transition:background .15s, color .15s; }
    .cy-icon-button:hover { background:var(--cy-softer); color:var(--cy-text); }
    .cy-architecture { display:flex; flex-direction:column; gap:18px; }
    .cy-plan-steps { position:relative; display:flex; flex-direction:column; gap:12px; margin-top:8px; padding-left:14px; }
    .cy-plan-steps::before { content:""; position:absolute; left:4px; top:8px; bottom:8px; width:1px; background:var(--cy-border); }
    .cy-plan-step { position:relative; }
    .cy-plan-step::before { content:""; position:absolute; left:-13px; top:6px; width:7px; height:7px; border-radius:50%;
      background:var(--cy-surface); border:1.5px solid color-mix(in oklab, var(--cy-text) 30%, transparent); }
    .cy-plan-step-label { min-height:14px; margin-bottom:6px; font-size:11px; font-weight:600; color:var(--cy-muted); }
    .cy-plan-step-tags { display:flex; flex-direction:column; gap:8px; }
    .cy-architecture[data-wide="true"] .cy-plan-step-tags { display:grid; align-items:start;
      grid-template-columns:repeat(auto-fill, minmax(min(240px, 100%), 1fr)); }
    .cy-task {
      border:1px solid var(--cy-border); border-left:3px solid var(--cy-idle); border-radius:12px; background:var(--cy-surface);
      box-shadow:var(--cy-shadow); transition:border-color .15s, box-shadow .15s; }
    .cy-task:hover, .cy-task[data-open="true"] { border-color:color-mix(in oklab, var(--cy-text) 18%, transparent); }
    .cy-task[data-tone="active"] { border-left-color:var(--cy-active); }
    .cy-task[data-tone="done"] { border-left-color:var(--cy-done); }
    .cy-task[data-tone="warn"] { border-left-color:var(--cy-warn); }
    .cy-task[data-tone="error"] { border-left-color:var(--cy-error); }
    .cy-task-tag { display:flex; flex-direction:column; align-items:stretch; gap:6px; width:100%; padding:10px 12px;
      border-radius:inherit; text-align:left; }
    .cy-task-tag:focus-visible { outline:2px solid var(--cy-accent); outline-offset:2px; }
    .cy-task-chevron { width:7px; height:7px; flex-shrink:0; margin:0 2px 3px; border:solid var(--cy-muted);
      border-width:0 1.5px 1.5px 0; transform:rotate(45deg); transition:transform 200ms cubic-bezier(.23,1,.32,1); }
    .cy-task[data-open="true"] .cy-task-chevron { transform:translateY(3px) rotate(225deg); }
    .cy-task-disclosure { display:grid; grid-template-rows:0fr; opacity:0;
      transition:grid-template-rows 200ms cubic-bezier(.23,1,.32,1), opacity 160ms ease-out; }
    .cy-task[data-open="true"] .cy-task-disclosure { grid-template-rows:1fr; opacity:1; }
    .cy-task-disclosure > div { min-height:0; overflow:hidden; }
    .cy-task-tag-head { display:flex; align-items:center; gap:8px; min-width:0; }
    .cy-task-tag-title { flex:1; min-width:0; font-size:13px; font-weight:550; line-height:18px; color:var(--cy-text); overflow-wrap:anywhere; }
    .cy-task-tag-summary { font-size:12px; line-height:1.5; color:var(--cy-muted); display:-webkit-box; -webkit-line-clamp:2; -webkit-box-orient:vertical; overflow:hidden; }
    .cy-task-tag-agent { align-self:flex-start; max-width:100%; padding:2px 8px; border-radius:6px; font-size:11px; font-weight:500;
      overflow:hidden; text-overflow:ellipsis; white-space:nowrap; color:var(--cy-muted); background:var(--cy-soft); }
    .cy-task-tag-agent[data-subagent="true"] { color:var(--cy-accent); background:color-mix(in oklab, var(--cy-accent) 10%, transparent); }
    .cy-task-tag-depends { font-size:11px; color:var(--cy-muted); overflow-wrap:anywhere; }
    .cy-task-detail { margin:0 12px; padding:11px 0 12px; border-top:1px solid var(--cy-border); font-size:12.5px; }
    .cy-eyebrow { font-size:11px; font-weight:600; text-transform:uppercase; letter-spacing:.08em; color:var(--cy-muted); }
    .cy-path { display:block; margin-top:6px; font-family:ui-monospace,"Cascadia Code",Consolas,monospace; font-size:11.5px;
      color:var(--cy-muted); overflow:hidden; text-overflow:ellipsis; white-space:nowrap; direction:rtl; text-align:left; }
    .cy-segment { display:grid; grid-auto-flow:column; grid-auto-columns:1fr; gap:2px; margin-top:14px; padding:3px; border-radius:10px; background:var(--cy-softer); }
    .cy-segment button { height:28px; border-radius:7px; font-size:12.5px; font-weight:500; color:var(--cy-muted); transition:background .15s, color .15s, box-shadow .15s; }
    .cy-segment button[aria-selected="true"] { background:var(--cy-surface); color:var(--cy-text); box-shadow:0 1px 2px rgb(0 0 0 / .08), 0 0 0 .5px var(--cy-border); }
    .cy-aside-body { flex:1; min-height:0; overflow-y:auto; padding:14px 14px 24px; display:flex; flex-direction:column; gap:10px; }
    .cy-group-label { display:flex; align-items:center; justify-content:space-between; padding:6px 4px 2px; font-size:11px; font-weight:600;
      text-transform:uppercase; letter-spacing:.07em; color:var(--cy-muted); cursor:default; list-style:none; }
    summary.cy-group-label { cursor:pointer; }
    summary.cy-group-label::-webkit-details-marker { display:none; }
    .cy-count { font-variant-numeric:tabular-nums; font-weight:500; letter-spacing:0; }
    .cy-item { padding:12px 14px; font-size:12.5px; transition:border-color .15s, box-shadow .15s; }
    .cy-item + .cy-item { margin-top:8px; }
    .cy-item:hover { border-color:color-mix(in oklab, var(--cy-text) 16%, transparent); }
    .cy-item > summary { display:flex; align-items:center; gap:10px; cursor:pointer; list-style:none; }
    .cy-item > summary::-webkit-details-marker { display:none; }
    details.cy-item[data-tone] > summary::before { content:""; width:7px; height:7px; flex-shrink:0; border-radius:50%; background:var(--cy-idle); }
    details.cy-item[data-tone="active"] > summary::before { background:var(--cy-active); animation:codey-breathe 2s ease-in-out infinite; }
    details.cy-item[data-tone="done"] > summary::before { background:var(--cy-done); }
    details.cy-item[data-tone="warn"] > summary::before { background:var(--cy-warn); }
    details.cy-item[data-tone="error"] > summary::before { background:var(--cy-error); }
    details.cy-item > summary::after { content:""; width:6px; height:6px; margin-left:auto; flex-shrink:0; border-right:1.5px solid var(--cy-muted);
      border-bottom:1.5px solid var(--cy-muted); transform:rotate(-45deg); transition:transform .15s; }
    details.cy-item[open] > summary::after { transform:rotate(45deg); }
    .cy-item-title { flex:1; min-width:0; font-size:13px; font-weight:550; line-height:18px; overflow-wrap:anywhere; color:var(--cy-text); }
    .cy-item-meta { margin-top:6px; font-size:11.5px; color:var(--cy-muted); overflow-wrap:anywhere; }
    .cy-field { margin-top:12px; }
    .cy-field-label { font-size:10.5px; font-weight:600; text-transform:uppercase; letter-spacing:.07em; color:var(--cy-muted); margin-bottom:4px; }
    .cy-field-value { font-size:12.5px; line-height:1.6; white-space:pre-wrap; overflow-wrap:anywhere; color:var(--cy-text); }
    .cy-chip { display:inline-flex; max-width:100%; margin:8px 6px 0 0; }
    .cy-log { position:relative; padding:0 4px 0 18px; }
    .cy-log::before { content:""; position:absolute; left:5px; top:6px; bottom:6px; width:1px; background:var(--cy-border); }
    .cy-log-item { position:relative; padding:6px 0 10px; font-size:12px; }
    .cy-log-item::before { content:""; position:absolute; left:-16px; top:11px; width:7px; height:7px; border-radius:50%;
      background:var(--cy-surface); border:1.5px solid color-mix(in oklab, var(--cy-text) 30%, transparent); }
    .cy-log-item time { font-size:11px; color:var(--cy-muted); font-variant-numeric:tabular-nums; }
    .cy-log-item p { margin-top:2px; line-height:1.55; white-space:pre-wrap; overflow-wrap:anywhere; }
    .cy-aside-empty { margin:40px 12px; text-align:center; font-size:12.5px; line-height:1.6; color:var(--cy-muted); }
    .cy-aside-empty::before { content:""; display:block; width:36px; height:36px; margin:0 auto 12px; border-radius:10px;
      border:1.5px dashed color-mix(in oklab, var(--cy-text) 22%, transparent); }
    .cy-attachment { padding:8px; border-radius:12px; }
    .cy-attachment img { border-radius:8px; }
    .cy-composer { margin:0 auto; width:100%; max-width:820px; padding:0 24px 18px; }
    /* The desktop stylesheet only contains classes its own bundle uses, so dialog height
       limits are defined here rather than as arbitrary utility classes. */
    .cy-dialog-scroll { max-height:min(80vh, calc(100vh - 120px)); overflow-y:auto; overscroll-behavior:contain; }
    .cy-composer-context { display:flex; align-items:center; gap:6px; margin:0 4px 8px; font-size:12px; color:var(--cy-muted); }
    .cy-composer-context > span { min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
    .cy-row-action { display:inline-flex; align-items:center; justify-content:center; width:24px; height:24px; border-radius:6px;
      color:var(--cy-muted); opacity:.7; transition:background .15s, color .15s, opacity .15s; }
    .cy-row-action:hover { opacity:1; color:var(--cy-text); background:var(--cy-softer); }

    .cy-composer-pickers { display:flex; align-items:center; gap:5px; min-width:0; }
    .cy-composer-picker { position:relative; min-width:0; }
    .cy-composer-picker-trigger { display:flex; align-items:center; gap:5px; min-height:31px; max-width:100%;
      border-radius:10px; padding:0 8px; white-space:nowrap; font-size:12px; color:var(--cy-text); }
    .cy-composer-picker-trigger:hover, .cy-composer-picker-trigger[aria-expanded="true"] { background:var(--cy-softer); }
    .cy-composer-picker-current { max-width:126px; overflow:hidden; text-overflow:ellipsis; color:var(--cy-muted); }
    .cy-composer-picker-arrow { width:5px; height:5px; flex:none; margin:0 1px 3px 2px;
      border-right:1.4px solid var(--cy-muted); border-bottom:1.4px solid var(--cy-muted); transform:rotate(45deg); }
    .cy-composer-options { position:absolute; bottom:calc(100% + 8px); right:0; z-index:40; padding:5px;
      width:min(260px,calc(100vw - 40px)); max-height:270px; overflow:auto; border:1px solid var(--cy-border);
      background:var(--cy-surface); border-radius:12px; box-shadow:var(--cy-shadow); color:var(--cy-text); }
    .cy-composer-options[data-kind="strength"] { width:136px; }
    .cy-composer-option { display:flex; align-items:center; justify-content:space-between; gap:9px; width:100%;
      padding:6px 8px; min-height:31px; border-radius:7px; text-align:left; font-size:12.5px; }
    .cy-composer-option:hover, .cy-composer-option[aria-pressed="true"] { background:var(--cy-softer); }
    .cy-composer-option-name { min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
    .cy-composer-option-source { flex:none; color:var(--cy-muted); font-size:11px; }
    @media (max-width:740px) {
      .cy-composer-picker-current { max-width:75px; }
      .cy-composer-picker-trigger { gap:4px; padding:0 5px; }
    }
    @media (max-width:510px) {
      .cy-composer-picker[data-kind="model"] .cy-composer-picker-current { display:none; }
    }
    @keyframes codey-breathe { 0%,100% { opacity:1; } 50% { opacity:.45; } }
    @keyframes codey-reply-pulse { 0%,60%,100% { opacity:.4; } 30% { opacity:1; } }
    @media (prefers-reduced-motion:reduce) {
      .cy-task-disclosure, .cy-task-chevron { transition:none; }
      .codey-reply-dots > span { animation-name:codey-reply-pulse-reduced; animation-duration:2s; }
      .cy-dot, .codey-session-status::before { animation:none !important; }
      @keyframes codey-reply-pulse-reduced { 0%,100% { opacity:.65; } 50% { opacity:.85; } }
    }
  `;

  function replyActivity(view) {
    const session = view?.sessions.find((item) => item.id === view.selected);
    if (!session || session.paused || session.error || session.status === "waiting_user" ||
        view.runtime !== "running" || view.requests?.length)
      return null;
    if (view.inbox?.some((message) => message.status === "uncertain")) return "正在核对消息送达情况";
    if (view.activity?.retrying) return "模型连接中断，正在重试" + (view.activity.retries ? "（第 " + view.activity.retries + " 次）" : "");
    if (view.activity?.stalled) return "模型暂未返回新内容，已等待 " + view.activity.silent_seconds + " 秒";
    if (view.inbox?.some((message) => message.status === "queued")) return "等待回复";
    if (session.status === "model" && view.awaitingReplySince) {
      const seconds = Math.max(0, Math.floor(Date.now() / 1000 - view.awaitingReplySince));
      return seconds >= 15 ? "正在思考，已等待 " + seconds + " 秒" : "消息已收到，正在思考";
    }
    return { model: "正在思考", tool: "正在执行", running: "正在处理", waiting_agents: "等待执行代理" }[session.status] || null;
  }

  function mergeCoordinatorState(previous, snapshot) {
    if (snapshot.full !== false || previous?.selected !== snapshot.selected) return snapshot;
    if (!snapshot.messages?.length) return { ...previous, ...snapshot, messages: previous?.messages || [] };
    const messages = new Map((previous?.messages || []).map((message) => [message.id, message]));
    for (const message of snapshot.messages || []) messages.set(message.id, message);
    return { ...previous, ...snapshot, messages: [...messages.values()].sort((left, right) => left.created - right.created).slice(-500) };
  }

  function isProcessMessage(message) {
    return message.role === "progress" || (message.role === "assistant" && message.phase === "commentary");
  }

  function groupConversationMessages(messages) {
    const groups = [];
    for (const message of messages) {
      const previous = groups.at(-1);
      if (isProcessMessage(message) && previous && isProcessMessage(previous[0])) {
        previous.push(message);
      } else {
        groups.push([message]);
      }
    }
    return groups;
  }

  function mergeHistoryResults(previous, incoming) {
    return [...new Map([...previous, ...incoming].map((entry) => [entry.thread.id, entry])).values()]
      .sort((left, right) => (right.thread.updatedAt || 0) - (left.thread.updatedAt || 0) || right.thread.id.localeCompare(left.thread.id));
  }

  function sessionActivity(session) {
    if (session.paused) return session.running ? "代理运行中" : "已暂停";
    if (session.status === "waiting_user") return "等待输入";
    if (session.running || activeAgentStatuses.has(session.status)) return "运行中";
    if (session.error) return "出错";
    if (session.pending_count) return "待处理";
    return labels[session.status] || "空闲";
  }

  function statusTone(value) {
    if (["completed", "ready"].includes(value)) return "done";
    if (["failed", "error"].includes(value)) return "error";
    if (["waiting_user", "interrupted", "pending"].includes(value)) return "warn";
    if (activeAgentStatuses.has(value)) return "active";
    return "idle";
  }

  function groupAgents(agents) {
    return { running: agents.filter((agent) => activeAgentStatuses.has(agent.status)),
      ended: agents.filter((agent) => !activeAgentStatuses.has(agent.status)) };
  }

  function messageDisplayText(text) {
    return text.replace(/^\s*\[\[(?:qq|codey)-(?:image|file):.+?\]\]\s*$/gm, "")
      .replace(/(!?)\[([^\]\n]*)\]\((<[^>\n]+>|(?:[^()\n]|\([^()\n]*\))+)\)/g, (match, image, label, address) => {
        const path = address.replace(/^<|>$/g, "");
        return /^(?:[a-zA-Z]:[\\/]|\/|file:)/.test(path) ? image ? "" : label : match;
      });
  }

  function watchReadReceipt(session) {
    if (!session || !session.message_sequence || session.message_sequence <= session.last_read_sequence) return;
    let active = true;
    let pending = false;
    let acknowledged = false;
    let retry;
    function acknowledge() {
      if (!active || pending || acknowledged || document.visibilityState !== "visible" || !document.hasFocus()) return;
      pending = true;
      api("/api/coordinator/read", { session_id: session.id, through_sequence: session.message_sequence }).then(() => {
        acknowledged = true;
      }).catch(() => {
        if (active) retry = setTimeout(acknowledge, 1500);
      }).finally(() => { pending = false; });
    }
    document.addEventListener("visibilitychange", acknowledge);
    window.addEventListener("focus", acknowledge);
    acknowledge();
    return () => {
      active = false;
      clearTimeout(retry);
      document.removeEventListener("visibilitychange", acknowledge);
      window.removeEventListener("focus", acknowledge);
    };
  }

  function destinations(items, navigate, location, dotId, nativeRequire) {
    if (typeof nativeRequire === "function") boundNativeRequire = nativeRequire;
    // Treat the native dots home route as CodeY too, so the app can launch directly into this workspace.
    const selected = location.pathname === "/dots/home";
    const result = items.filter((item) => item.id !== entryId).map((item) =>
      selected && item.id === dotId ? { ...item, isCurrentDestination: false } : item);
    const index = result.findIndex((item) => item.id === dotId);
    const dot = result[index];
    const icon = nativeRequire ? (props) => logo(nativeRequire("zd8w").createElement, logoSmall,
      { ...props, style: { width: 20, height: 20, ...props?.style } }) : dot?.icon;
    result.splice(index < 0 ? 0 : index + 1, 0, {
      id: entryId, label: "Your Codey", icon, largeIcon: nativeRequire ? icon : dot?.largeIcon,
      visibleByDefault: true, canReorder: false, alwaysNavigate: true,
      newTabPath: route, hasUnreadActivity: false,
      isCurrentDestination: selected, onSelect: () => navigate(route),
    });
    return result;
  }

  function classify(native, items) {
    const entry = items.find((item) => item.id === entryId);
    return { ...native,
      standalonePrimaryDestinations: [...native.standalonePrimaryDestinations.filter((item) => item.id !== entryId), ...(entry ? [entry] : [])],
      exploreDestinations: native.exploreDestinations.filter((item) => item.id !== entryId),
    };
  }

  function sessionSelection(React) {
    const [selected, update] = React.useState(() => localStorage.getItem("codey-dot-session") || "");
    React.useEffect(() => {
      sessionListeners.add(update);
      return () => sessionListeners.delete(update);
    }, []);
    return [selected, (identifier) => {
      localStorage.setItem("codey-dot-session", identifier);
      update(identifier);
      for (const listener of sessionListeners) if (listener !== update) listener(identifier);
    }];
  }

  // Where the next new chat starts: a loose chat, or a chat inside one project.
  // Shared by the sidebar and the page, which are separate React trees.
  const targetListeners = new Set();
  function readDraftTarget() {
    try {
      const value = JSON.parse(localStorage.getItem("codey-dot-target") || "null");
      if (value?.kind === "project" && (value.projectId || value.cwd)) return value;
    } catch (_) { }
    return { kind: "loose" };
  }
  function draftTarget(React) {
    const [target, update] = React.useState(readDraftTarget);
    React.useEffect(() => {
      targetListeners.add(update);
      return () => targetListeners.delete(update);
    }, []);
    return target;
  }
  function selectSession(identifier) {
    localStorage.setItem("codey-dot-session", identifier);
    for (const listener of sessionListeners) listener(identifier);
  }
  function startChat(target) {
    const value = target?.kind === "project" ? { kind: "project", projectId: target.projectId || null,
      cwd: target.cwd || "", label: target.label || pathName(target.cwd || "") } : { kind: "loose" };
    localStorage.setItem("codey-dot-target", JSON.stringify(value));
    for (const listener of targetListeners) listener(value);
    selectSession("new");
  }

  function normalizePath(path) {
    return String(path || "").replace(/^\\\\\?\\/, "").replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  }

  // Projects come from the desktop's project list first (so a project without chats still
  // shows), then from folders that only appear as chat directories. Chats in a loose
  // workspace are listed apart from every project. Pinned chats are listed once, on top.
  function groupSessions(sessions, { projects = [], looseRoots = [] } = {}) {
    const recent = sessions.filter((session) => session.scope !== "global")
      .sort((left, right) => (right.updated || right.created) - (left.updated || left.created));
    const loose = new Set(looseRoots.filter(Boolean).map(normalizePath));
    const groups = new Map();
    const owners = [];
    for (const project of projects) {
      const roots = (project.roots || []).map(normalizePath).filter(Boolean);
      const group = { id: "project:" + project.projectId, projectId: project.projectId, label: project.label || pathName(project.roots?.[0] || ""),
        cwd: project.roots?.[0] || "", sessions: [] };
      groups.set(group.id, group);
      for (const root of roots) owners.push([root, group]);
    }
    owners.sort((left, right) => right[0].length - left[0].length);
    const looseSessions = [];
    for (const session of recent) {
      if (session.pinned) continue;
      const key = normalizePath(session.cwd);
      if (loose.has(key)) { looseSessions.push(session); continue; }
      let group = owners.find(([root]) => key === root || key.startsWith(root + "/"))?.[1];
      if (!group) {
        group = groups.get("dir:" + key);
        if (!group) {
          group = { id: "dir:" + key, projectId: null, label: pathName(session.cwd), cwd: session.cwd, sessions: [] };
          groups.set(group.id, group);
        }
      }
      group.sessions.push(session);
    }
    return { pinned: recent.filter((session) => session.pinned), projects: [...groups.values()], loose: looseSessions };
  }

  // Lay the task board out as plans (one per request) split into dependency steps.
  // A task's step is one past the deepest task it waits on inside the same plan.
  function taskArchitecture(tasks, agents, models, rootId) {
    const byId = new Map(tasks.map((task) => [task.id, task]));
    const depth = new Map();
    function stepOf(task, trail = new Set()) {
      if (depth.has(task.id)) return depth.get(task.id);
      if (trail.has(task.id)) return 0;
      trail.add(task.id);
      const parents = (task.depends_on || []).map((id) => byId.get(id)).filter(Boolean);
      const value = parents.length ? 1 + Math.max(...parents.map((parent) => stepOf(parent, trail))) : 0;
      depth.set(task.id, value);
      return value;
    }
    const plans = new Map();
    for (const task of [...tasks].sort((left, right) => (left.created_at || 0) - (right.created_at || 0))) {
      const key = task.request_id || "plan";
      if (!plans.has(key)) plans.set(key, { id: key, created: task.created_at || 0, steps: [], total: 0, done: 0 });
      const plan = plans.get(key);
      const agent = task.owner && task.owner !== rootId ? agents.find((entry) => entry.thread_id === task.owner) : null;
      const model = agent && models.find((entry) => entry.id === agent.model);
      const step = stepOf(task);
      (plan.steps[step] ||= []).push({
        id: task.id, title: task.title || "未命名任务", state: task.state || task.status,
        summary: (task.result || task.instructions || "").replace(/\s+/g, " ").trim().slice(0, 140),
        depends: (task.depends_on || []).map((id) => byId.get(id)?.title || id),
        subagent: agent ? { name: agent.name || "执行代理", status: agent.status,
          model: [model?.displayName || agent.model || "模型未记录", agent.reasoningEffort || model?.defaultReasoningEffort].filter(Boolean).join(" · ") } : null,
        task,
      });
      plan.total += 1;
      if ((task.state || task.status) === "completed") plan.done += 1;
    }
    return [...plans.values()].map((plan) => ({ ...plan, steps: plan.steps.filter(Boolean) }));
  }

  // Line icons on a 20-unit grid, drawn like the native sidebar glyphs (1.5 stroke, round caps).
  const sidebarIconPaths = {
    compose: ["M9.5 3.5H5.5a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h9a2 2 0 0 0 2-2v-4", "M14.6 2.9a1.6 1.6 0 0 1 2.3 2.3L10.5 11.6 7.5 12.5l.9-3z"],
    search: ["M9 15.5a6.5 6.5 0 1 0 0-13 6.5 6.5 0 0 0 0 13Z", "m17.5 17.5-3.9-3.9"],
    history: ["M3 10a7 7 0 1 0 2.1-5", "M3 3.5V7h3.5", "M10 6.5V10l2.5 1.5"],
    globe: ["M10 17.5a7.5 7.5 0 1 0 0-15 7.5 7.5 0 0 0 0 15Z", "M2.5 10h15", "M10 2.5c2 2.2 3 4.7 3 7.5s-1 5.3-3 7.5c-2-2.2-3-4.7-3-7.5s1-5.3 3-7.5Z"],
    folder: ["M2.5 6a2 2 0 0 1 2-2h3.2l1.8 2h6a2 2 0 0 1 2 2v6.5a2 2 0 0 1-2 2h-11a2 2 0 0 1-2-2Z"],
    folderOpen: ["M2.5 14.5V6a2 2 0 0 1 2-2h3.2l1.8 2h5.5a2 2 0 0 1 2 2v1", "M2.5 14.5 4.6 9.6A1.5 1.5 0 0 1 6 8.7h11l-2.3 6a1.5 1.5 0 0 1-1.4 1H4a1.5 1.5 0 0 1-1.5-1.2Z"],
    models: ["M10 2.5 16.5 6v8L10 17.5 3.5 14V6Z", "M3.5 6 10 9.5 16.5 6", "M10 9.5v8"],
    folderPlus: ["M2.5 6a2 2 0 0 1 2-2h3.2l1.8 2h6a2 2 0 0 1 2 2v6.5a2 2 0 0 1-2 2h-11a2 2 0 0 1-2-2Z", "M10 9v5", "M7.5 11.5h5"],
    plus: ["M10 4.5v11", "M4.5 10h11"],
    chat: ["M4 4.5h12a1.5 1.5 0 0 1 1.5 1.5v7a1.5 1.5 0 0 1-1.5 1.5H9l-3.5 2.5V14.5H4A1.5 1.5 0 0 1 2.5 13V6A1.5 1.5 0 0 1 4 4.5Z"],
  };

  const asidePanelIconPaths = {
    expand: ["M12 3.5h4.5V8", "M8 16.5H3.5V12", "m16.5 3.5-5 5", "m3.5 16.5 5-5"],
    restore: ["M16.5 8H12V3.5", "M3.5 12H8v4.5", "m12 8 4.5-4.5", "M8 12l-4.5 4.5"],
    collapse: ["M4.5 3.5h11a1 1 0 0 1 1 1v11a1 1 0 0 1-1 1h-11a1 1 0 0 1-1-1v-11a1 1 0 0 1 1-1Z", "M12.5 3.5v13", "m7 8 2 2-2 2"],
  };

  function asidePanelIcon(h, name) {
    return h("svg", { viewBox: "0 0 20 20", width: 16, height: 16, fill: "none", stroke: "currentColor", strokeWidth: 1.5,
      strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": true },
    ...asidePanelIconPaths[name].map((d, index) => h("path", { key: index, d })));
  }

  function sidebarIcon(h, name) {
    return h("svg", { viewBox: "0 0 20 20", fill: "none", stroke: "currentColor", strokeWidth: 1.5,
      strokeLinecap: "round", strokeLinejoin: "round", className: "icon-xs", "aria-hidden": true },
    ...sidebarIconPaths[name].map((d, index) => h("path", { key: index, d })));
  }

  // The sidebar and the page are separate React trees; dialogs open through a window event.
  function openDialog(name) {
    window.dispatchEvent(new CustomEvent("codey-open-dialog", { detail: name }));
  }

  function sidebar(nativeRequire, { items, panel }) {
    if (!items.some((item) => item.id === entryId && item.isCurrentDestination)) return panel;
    nativeRequire = nativeRequire || boundNativeRequire;
    const React = nativeRequire("zd8w");
    let Boundary = sidebarBoundaries.get(nativeRequire);
    if (!Boundary) {
      Boundary = class extends React.Component {
        state = { error: null };
        static getDerivedStateFromError(error) { return { error }; }
        componentDidCatch(error) { console.error("CodeYDot sidebar error " + (error.stack || error.message)); }
        render() {
          return this.state.error ? React.createElement("p", { role: "alert", className: "p-4 text-sm" },
            "CodeY 侧栏加载失败，请重新打开 CodeY。") : this.props.children;
        }
      };
      sidebarBoundaries.set(nativeRequire, Boundary);
    }
    const content = React.createElement(Boundary, {}, React.createElement(components(nativeRequire).Sidebar));
    if (!panel) return React.createElement("div", { className: "flex min-h-0 w-[260px] flex-col sidebar-navigation", "data-codey-sidebar": true }, content);
    const children = React.Children.toArray(panel.props.children);
    const provider = children.at(-1);
    children[children.length - 1] = React.cloneElement(provider, {}, content);
    return React.cloneElement(panel, { "data-codey-sidebar": true }, ...children);
  }

  function components(nativeRequire) {
    if (cache.has(nativeRequire)) return cache.get(nativeRequire);
    const React = nativeRequire("zd8w");
    const h = React.createElement;
    const Button = nativeRequire("ygO2").$;
    const Dialog = nativeRequire("JNtf").lG;
    const SvgEditor = globalThis.CodeYSvgEditor?.create(React, api);
    // Load the same chunk group as the native CodexComposerAdapter. The
    // workspace may be the first page to need the composer on a cold start.
    const composerChunks = [
      225245, 4317, 209288, 34417, 42793, 16389, 679632, 870386, 656640, 39017,
      608446, 434155, 680877, 751719, 104066, 309406, 634303, 467342, 19052,
      439229, 417016, 654400,
    ];
    const NativeComposer = React.lazy(async () => {
      await Promise.all(composerChunks.map((chunk) => nativeRequire.e(chunk)));
      nativeRequire("itX7");
      return { default: ComposerBinding };
    });
    const button = (text, onClick, props = {}) => h(Button, { color: "ghostSecondary", type: "button", onClick, ...props }, text);
    const inputClass = "cy-input cy-tall";

    function WaitingReply({ label }) {
      return h("span", { className: "codey-reply-waiting text-secondary text-sm", role: "status", "aria-label": label || "正在回复" },
        h("span", { className: "codey-reply-dots", "aria-hidden": true }, h("span"), h("span"), h("span")),
        label && h("span", { "aria-hidden": true }, label));
    }

    // The desktop's own local projects, with their root folders. Read the same way the
    // native composer reads them; an empty list keeps the sidebar working without them.
    let projectReadFailed = false;
    function useNativeProjects() {
      try {
        const hooks = nativeRequire("zTeN");
        const list = hooks.Ul(nativeRequire("woUV").x) || [];
        const app = hooks.gh(nativeRequire("OWtl").u);
        const rootsAtom = nativeRequire("ndjw").g;
        return list.filter((item) => item.projectKind === "local").map((item) => {
          let roots = [];
          try { roots = app.get(rootsAtom, { type: "local", projectId: item.projectId }) || []; } catch (_) { }
          return { projectId: item.projectId, label: item.label, roots };
        });
      } catch (error) {
        if (!projectReadFailed) { projectReadFailed = true; console.error?.("CodeYDot native projects unavailable " + (error.stack || error.message)); }
        return [];
      }
    }

    function Sidebar() {
      const NativeSection = nativeRequire("D8ee").s;
      const NativeRow = nativeRequire("b5fQ").jl;
      const [selected, setSelected] = sessionSelection(React);
      const [state, setState] = React.useState({ sessions: [] });
      const [failure, setFailure] = React.useState("");
      const [query, setQuery] = React.useState("");
      const [collapsed, setCollapsed] = React.useState(() => {
        try { return JSON.parse(localStorage.getItem("codey-sidebar-collapsed") || "{}"); } catch (_) { return {}; }
      });
      const [renaming, setRenaming] = React.useState(null);
      const [title, setTitle] = React.useState("");
      const [summaryId, setSummaryId] = React.useState(null);
      const [summaryRequest, setSummaryRequest] = React.useState(null);
      const [summaryFailure, setSummaryFailure] = React.useState(null);
      const [searching, setSearching] = React.useState(false);
      const [showAll, setShowAll] = React.useState({});
      const [looseRoots, setLooseRoots] = React.useState([]);
      const target = draftTarget(React);
      const pendingProject = React.useRef(false);
      const nativeProjects = useNativeProjects();
      React.useEffect(() => {
        let active = true;
        const refresh = () => api("/api/model-connections").then((value) => {
          if (active) setLooseRoots([value.looseWorkspace, value.workspace].filter(Boolean));
        }).catch(() => {});
        refresh();
        window.addEventListener("codey-model-connections", refresh);
        return () => { active = false; window.removeEventListener("codey-model-connections", refresh); };
      }, []);
      React.useEffect(() => {
        let bus;
        try { bus = nativeRequire("TL6G").O1; } catch (_) { return undefined; }
        if (!bus?.subscribe) return undefined;
        // The desktop answers the folder picker with one of these two messages.
        const added = (message) => {
          if (!pendingProject.current) return;
          pendingProject.current = false;
          const value = message?.root !== undefined || message?.projectId !== undefined ? message : message?.data || {};
          startChat({ kind: "project", projectId: value.projectId || value.selectedProjectId || null,
            cwd: value.root || "", label: pathName(value.root || "") });
        };
        const canceled = () => { pendingProject.current = false; };
        const offAdded = bus.subscribe("workspace-root-option-added", added);
        const offCanceled = bus.subscribe("workspace-root-option-add-canceled", canceled);
        return () => { offAdded?.(); offCanceled?.(); };
      }, []);
      function createProject() {
        try {
          pendingProject.current = true;
          // openInNewChat:false keeps the desktop from navigating away from CodeY afterwards.
          nativeRequire("TL6G").O1.dispatchMessage("electron-add-new-workspace-root-option", { openInNewChat: false });
          setFailure("");
        } catch (error) {
          pendingProject.current = false;
          setFailure("无法打开文件夹选择：" + error.message);
        }
      }
      React.useEffect(() => {
        let active = true;
        let revision = -1;
        async function poll() {
          while (active) {
            try {
              const snapshot = await api("/api/coordinator/sessions?after=" + revision);
              if (!active) return;
              revision = snapshot.revision;
              setState(snapshot);
              setFailure("");
            } catch (error) {
              if (!active) return;
              setFailure(error.message);
              await new Promise((resolve) => setTimeout(resolve, 1500));
            }
          }
        }
        poll();
        return () => { active = false; };
      }, []);
      function toggle(key) {
        const next = { ...collapsed, [key]: !collapsed[key] };
        setCollapsed(next);
        localStorage.setItem("codey-sidebar-collapsed", JSON.stringify(next));
      }
      async function update(session, settings) {
        try {
          await api("/api/coordinator/settings", { session_id: session.id, ...settings });
          setState((previous) => ({ ...previous, sessions: previous.sessions.map((item) => item.id === session.id ? { ...item, ...settings } : item) }));
          setFailure("");
          return true;
        } catch (error) { setFailure(error.message); return false; }
      }
      async function openGlobal() {
        try {
          const result = await api("/api/coordinator/global", {});
          setSelected(result.id);
          setFailure("");
        } catch (error) { setFailure(error.message); }
      }
      async function requestSummary(sessionId, retry = false) {
        const request = { sessionId };
        setSummaryRequest(request);
        setSummaryFailure(null);
        try {
          await api("/api/coordinator/summary", { session_id: sessionId, retry });
        } catch (error) {
          setSummaryFailure({ sessionId, message: error.message });
        } finally {
          setSummaryRequest((pending) => pending === request ? null : pending);
        }
      }
      function row(session, group) {
        const message = (id, text) => nativeRequire("Qgfj").zR({ id, defaultMessage: text });
        const items = [{ id: "pin", message: message(session.pinned ? "codey.sidebar.unpin" : "codey.sidebar.pin", session.pinned ? "取消置顶" : "置顶"),
          onSelect: () => update(session, { pinned: !session.pinned }) },
        { id: "rename", message: message("codey.sidebar.rename", "重命名"),
          onSelect: () => { setRenaming(session); setTitle(session.title); } },
        { id: "summary", message: message("codey.sidebar.summary", "对话摘要"),
          onSelect: () => { setSummaryId(session.id); void requestSummary(session.id); } },
        { id: "pause", message: message(session.paused ? "codey.sidebar.resume" : "codey.sidebar.pause", session.paused ? "继续协调" : "暂停协调"),
          onSelect: () => update(session, { paused: !session.paused }) }];
        return h(nativeRequire("rmk3").t, { key: group + session.id, items },
          h(NativeRow, { label: session.title, title: (session.scope === "global" ? "跨项目协调 · QQ" : session.cwd) + " · " + sessionActivity(session) + (session.unread_count ? " · " + session.unread_count + " 条新消息" : ""), isActive: selected === session.id,
            onClick: () => setSelected(session.id), "data-codey-session": session.id,
            trailing: h("span", { className: "codey-session-meta" },
              h("span", { className: "codey-session-status text-secondary", "data-running": !!session.running }, sessionActivity(session)),
              session.unread_count > 0 && h("span", { className: "codey-session-unread", "aria-label": session.unread_count + " 条新消息" }, session.unread_count),
              h(nativeRequire("V5ob").c6, { triggerAriaLabel: "Chat actions", getContextMenuItems: () => items })) }));
      }
      function section(key, label, children) {
        return h(NativeSection, { key, sectionKey: "codey:" + key, heading: label, label,
          collapsed: !!collapsed[key], onCollapsedChange: () => toggle(key) }, children);
      }
      const matches = state.sessions.filter((session) => (session.title + " " + session.cwd).toLowerCase().includes(query.toLowerCase()));
      const groups = groupSessions(matches, { projects: nativeProjects, looseRoots });
      const projectGroups = query ? groups.projects.filter((project) => project.sessions.length) : groups.projects;
      const global = state.sessions.find((session) => session.scope === "global");
      const summarySession = state.sessions.find((session) => session.id === summaryId);
      const summary = summarySession?.prompt_summary;
      const summaryBusy = summaryRequest?.sessionId === summaryId || ["pending", "running"].includes(summary?.status);
      const summaryError = summaryFailure?.sessionId === summaryId ? summaryFailure.message : summary?.error;
      const drafting = selected === "new";
      const action = (key, label, icon, onClick, props = {}) => h(NativeRow, { key, label, icon: sidebarIcon(h, icon), onClick, "data-codey-action": key, ...props });
      const more = (key, total, limit) => {
        const all = !!showAll[key];
        return total > limit && h(NativeRow, { label: all ? "收起" : "显示更多（" + (total - limit) + "）",
          className: "text-secondary", onClick: () => setShowAll({ ...showAll, [key]: !all }) });
      };
      const projectRows = (project) => {
        const open = !collapsed[project.id];
        const visible = showAll[project.id] ? project.sessions : project.sessions.slice(0, 5);
        const isTarget = drafting && target.kind === "project" && (project.projectId && target.projectId ?
          target.projectId === project.projectId : normalizePath(target.cwd) === normalizePath(project.cwd));
        const begin = () => startChat({ kind: "project", projectId: project.projectId, cwd: project.cwd, label: project.label });
        return h(React.Fragment, { key: project.id },
          h(NativeRow, { label: project.label, title: project.cwd, icon: sidebarIcon(h, open ? "folderOpen" : "folder"),
            onClick: () => toggle(project.id), "aria-expanded": open, "data-codey-project": project.id,
            interactiveTrailing: h("button", { type: "button", className: "cy-row-action", "data-codey-project-new": project.id,
              title: "在 " + project.label + " 中新建对话", "aria-label": "在 " + project.label + " 中新建对话",
              onClick: (event) => { event.stopPropagation(); begin(); } }, sidebarIcon(h, "plus")) }),
          open && h("div", { className: "ps-4" },
            isTarget && h(NativeRow, { label: "新对话", icon: sidebarIcon(h, "compose"), isActive: true, "data-codey-draft": project.id }),
            visible.map((session) => row(session, project.id)),
            more(project.id, project.sessions.length, 5),
            !project.sessions.length && !isTarget && h(NativeRow, { label: "还没有对话", className: "text-secondary", onClick: begin })));
      };
      return h(React.Fragment, null,
        h("div", { className: "flex flex-col gap-px px-2 pt-3 pb-2", "data-codey-actions": true },
          action("new", "新对话", "compose", () => startChat({ kind: "loose" }),
            { title: "不属于任何项目的对话", isActive: drafting && target.kind === "loose" }),
          action("project", "新建项目", "folderPlus", createProject, { title: "选择一个本机文件夹作为项目" }),
          action("search", "搜索", "search", () => { setSearching(!searching); if (searching) setQuery(""); }, { isActive: searching }),
          action("history", "历史对话", "history", () => openDialog("threads"))),
        searching && h("div", { className: "px-3 pb-2" }, h("input", { className: "cy-input", type: "search", value: query, autoFocus: true,
          placeholder: "搜索对话", "aria-label": "搜索 CodeY 对话", onChange: (event) => setQuery(event.target.value),
          onKeyDown: (event) => { if (event.key === "Escape") { setQuery(""); setSearching(false); } } })),
        h("div", { className: "flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto pb-3" },
          h("div", { className: "px-2", "data-codey-global": true },
            global ? row(global, "global") : h(NativeRow, { label: "顶层 CodeY", title: "跨项目协调 · QQ", icon: sidebarIcon(h, "globe"), onClick: openGlobal })),
          groups.pinned.length > 0 && section("pinned", "置顶", groups.pinned.map((session) => row(session, "pinned"))),
          section("projects", "项目", projectGroups.length ? projectGroups.map(projectRows) :
            h(NativeRow, { label: query ? "没有匹配的对话" : "还没有项目", disabled: true })),
          groups.loose.length > 0 && section("loose", "对话", [
            ...(showAll.loose ? groups.loose : groups.loose.slice(0, 8)).map((session) => row(session, "loose")),
            more("loose", groups.loose.length, 8)]),
          failure && h("div", { className: "mx-3" }, h("p", { className: "cy-alert", role: "alert" }, failure))),
        h("div", { className: "flex flex-col gap-px border-t border-default px-2 py-2", "data-codey-footer": true },
          action("models", "模型与连接", "models", () => openDialog("models"))),
        h(Dialog, { open: !!renaming, onOpenChange: (open) => { if (!open) setRenaming(null); }, size: "compact", showDialogClose: true },
          h("form", { className: "p-5", onSubmit: async (event) => { event.preventDefault(); if (await update(renaming, { title: title.trim() })) setRenaming(null); } },
            h("label", { className: "mb-3 block text-sm font-medium" }, "重命名对话", h("input", { className: inputClass + " mt-2", value: title, required: true, maxLength: 120,
              autoFocus: true, onChange: (event) => setTitle(event.target.value) })), button("保存", undefined, { type: "submit", color: "primary" }))),
        h(Dialog, { open: !!summarySession, onOpenChange: (open) => { if (!open) setSummaryId(null); },
          size: "compact", showDialogClose: true },
        summarySession && h("section", { className: "flex flex-col gap-3 p-5", "aria-label": "对话摘要" },
          h("div", null, h("h2", { className: "text-base font-semibold" }, "对话摘要"),
            h("p", { className: "mt-1 break-words text-xs text-secondary" }, summarySession.title)),
          h("div", { "aria-live": "polite", className: "flex flex-col gap-2" },
            summary?.text && h("p", { className: "whitespace-pre-wrap break-words text-sm leading-relaxed" }, summary.text),
            summaryBusy && h("p", { className: "text-xs text-secondary" }, "正在更新摘要…"),
            !summaryBusy && !summary?.text && !summaryError && h("p", { className: "text-sm text-secondary" }, "提交提示词后生成摘要。"),
            summary?.model && h("p", { className: "text-xs text-secondary" }, summary.model)),
          summaryError && !summaryBusy && h("div", { className: "flex flex-col items-start gap-2" },
            h("p", { className: "cy-alert", role: "alert" }, summaryError),
            button("重试", () => requestSummary(summaryId, true))))));
    }

    function ComposerChoices({ models, model, intensity, onModel, onIntensity }) {
      const [opened, setOpened] = React.useState(null);
      const panel = React.useRef(null);
      const trigger = React.useRef(null);
      const id = React.useId();
      React.useEffect(() => {
        if (!opened) return;
        const close = (event) => {
          if (!panel.current?.contains(event.target)) setOpened(null);
        };
        document.addEventListener("pointerdown", close);
        return () => document.removeEventListener("pointerdown", close);
      }, [opened]);
      const current = models.find((entry) => entry.id === model);
      function renderPicker(kind, label, value, options, select) {
        return h("div", { className: "cy-composer-picker", "data-kind": kind },
          h("button", { type: "button", className: "cy-composer-picker-trigger", "aria-label": label,
            title: label + " · " + value, "aria-expanded": opened === kind, "aria-controls": id + kind,
            onClick: (event) => { trigger.current = event.currentTarget; setOpened(opened === kind ? null : kind); } },
          h("span", null, label), h("span", { className: "cy-composer-picker-current" }, value),
          h("span", { className: "cy-composer-picker-arrow", "aria-hidden": true })),
          opened === kind && h("div", { id: id + kind, role: "group", "aria-label": label,
            className: "cy-composer-options", "data-kind": kind },
            options.length ? options.map((entry) => h("button", { key: entry.id, type: "button",
              className: "cy-composer-option", title: entry.name,
              "aria-pressed": entry.id === (kind === "model" ? model : intensity),
              onClick: () => { select(entry.id); setOpened(null); trigger.current?.focus(); } },
            h("span", { className: "cy-composer-option-name" }, entry.name),
            entry.source && h("span", { className: "cy-composer-option-source" }, entry.source === "api" ? "API" : "OpenAI")))
            : h("div", { className: "cy-composer-option text-secondary" }, "没有其他可用模型")));
      }
      return h("div", { className: "cy-composer-pickers", ref: panel, onKeyDown: (event) => {
        if (event.key === "Escape" && opened) { event.stopPropagation(); setOpened(null); trigger.current?.focus(); }
      } },
      renderPicker("model", "Coordinator 模型", current?.name || model || "默认", models, onModel),
      renderPicker("strength", "任务强度", taskIntensities[intensity],
        Object.entries(taskIntensities).map(([key, name]) => ({ id: key, name })), onIntensity));
    }

    // The chat's directory comes from where it was started (a sidebar project, or a loose
    // chat), never from a picker in the composer, so the composer has no project control.
    function ComposerBinding({ session, cwd, projectId, onSubmit, onSettings, onCreateSession, onProjectError, modelOptions, placeholderText = "给 CodeY 发消息…" }) {
      const hooks = nativeRequire("zTeN");
      const scope = hooks.gh(nativeRequire("Sd8U").PR);
      const projectRoots = nativeRequire("ndjw").g;
      const projects = hooks.Ul(nativeRequire("woUV").x);
      const [pickedModel, setRequestedModel] = React.useState(null);
      const requestedModel = modelOptions ? pickedModel : null;
      const [requestedIntensity, setRequestedIntensity] = React.useState(null);
      const taskIntensity = requestedIntensity || session?.task_intensity || "standard";
      const initialDirectory = nativeRequire("DBCl").Np8(session?.cwd || cwd);
      const savedProject = !projectId && projects.find((item) => item.projectKind === "local" &&
        scope.get(projectRoots, { type: "local", projectId: item.projectId }).some((root) => nativeRequire("DBCl").Np8(root) === initialDirectory));
      const project = projectId ? { type: "local", projectId } : savedProject ? { type: "local", projectId: savedProject.projectId } : null;
      const roots = hooks._U(projectRoots, project);
      const directory = session?.thread_id || session?.scope === "global" ? session.cwd : roots[0] || cwd;
      const { activeMode } = nativeRequire("V7vi").c(null);
      const modelControl = nativeRequire("o8WW").a(null);
      const { serviceTierSettings } = nativeRequire("uizX").k(null);
      const permissions = nativeRequire("iS3i").Ap({ conversationId: null, hostId: "local" });
      const configuration = nativeRequire("iS3i").Fc({ conversationId: null, hostId: "local" });
      const settingsQueue = React.useRef(Promise.resolve());
      const restoredModel = React.useRef(null);
      const mountedSession = React.useRef(null);
      const callbacks = React.useRef({ onSubmit, onSettings, onCreateSession });
      callbacks.current = { onSubmit, onSettings, onCreateSession };
      const selection = { cwd: directory, model: requestedModel || activeMode?.settings.model,
        effort: !requestedModel || requestedModel === activeMode?.settings.model ? activeMode?.settings.reasoning_effort : null,
        serviceTier: serviceTierSettings.serviceTierForRequest };
      function chooseModel(model) {
        if (model === (restoredModel.current?.model || selection.model)) return;
        restoredModel.current = null;
        setRequestedModel(model);
        settingsQueue.current = settingsQueue.current.catch(() => {})
          .then(() => modelControl.setModelAndReasoningEffort(model, null, { persistAsDefault: false }));
        settingsQueue.current.catch((failure) => onProjectError(failure.message));
      }
      if (configuration.resolvedConfig) {
        const policy = nativeRequire("DBCl").$5i(permissions.agentMode, [directory], configuration.resolvedConfig, permissions.permissionProfileId);
        if (policy) {
          selection.approvalPolicy = policy.approvalPolicy;
          selection.sandboxPolicy = policy.sandboxPolicy;
          if (policy.approvalsReviewer) selection.approvalsReviewer = policy.approvalsReviewer;
        }
      }
      const selectionKey = JSON.stringify(selection);
      React.useEffect(() => {
        if (!session?.model || mountedSession.current === session.id) return;
        mountedSession.current = session.id;
        const saved = { model: session.model, effort: session.effort || null };
        restoredModel.current = saved;
        settingsQueue.current = modelControl.setModelAndReasoningEffort(saved.model, saved.effort, { persistAsDefault: false });
        settingsQueue.current.catch((failure) => onProjectError(failure.message));
      }, [session?.id, session?.model]);
      React.useEffect(() => {
        if (!session || !selection.model) return;
        if (restoredModel.current) {
          const saved = restoredModel.current;
          if (selection.model === saved.model && (!saved.effort || selection.effort === saved.effort))
            restoredModel.current = null;
          return;
        }
        const sessionId = session.id;
        const update = callbacks.current.onSettings;
        settingsQueue.current = settingsQueue.current.catch(() => {}).then(() => update(JSON.parse(selectionKey), sessionId));
        settingsQueue.current.catch(() => {});
      }, [session?.id, selectionKey]);
      async function submit(context, selectedDirectory, _unused, executionOptions) {
        if (executionOptions?.hostId && executionOptions.hostId !== "local")
          throw new Error("当前协调服务运行于本机，请选择 This computer。");
        const target = session || await callbacks.current.onCreateSession(selectedDirectory || directory);
        // onSubmit applies the current settings again before sending. A past
        // picker failure must not prevent that retry.
        await settingsQueue.current.catch(() => {});
        const chosen = restoredModel.current ? { ...selection, ...restoredModel.current } : selection;
        const policy = executionOptions?.permissions || permissions;
        const selectedCwd = target.scope === "global" ? target.cwd : selectedDirectory || target.cwd;
        const prepared = await nativeRequire("e1yv").l({ scope, context,
          prompt: nativeRequire("xKli").kv(context), workspaceRoots: target.scope === "global" ? [target.cwd] : context.workspaceRoots?.length ? context.workspaceRoots : [selectedDirectory || target.cwd],
          cwd: selectedCwd, hostId: "local", threadCreationHostId: "local",
          agentMode: policy.agentMode, permissionProfileId: policy.permissionProfileId,
          permissionSelection: policy.permissionSelection, shouldSendPermissionOverrides: policy.shouldSendPermissionOverrides,
          collaborationMode: { ...activeMode, settings: { ...activeMode?.settings,
            model: chosen.model, reasoning_effort: chosen.effort } }, serviceTier: chosen.serviceTier, workspaceKind: "project" });
        const native = nativeRequire("QX7Q").k(prepared);
        return callbacks.current.onSubmit(context, native, { ...chosen, cwd: native.cwd,
          model: prepared.collaborationMode?.settings.model || chosen.model,
          effort: chosen.effort === null ? null : prepared.reasoningEffort || chosen.effort,
          ...(modelOptions && { task_intensity: taskIntensity }),
          ...(native.permissionsConfig ? { approvalPolicy: native.permissionsConfig.approvalPolicy, sandboxPolicy: native.permissionsConfig.sandboxPolicy } : {}) }, target.id);
      }
      return h(nativeRequire("itX7").CodexComposerAdapter, { codeySubmit: submit, defaultCwd: directory, placeholderText,
        ...(modelOptions && { modelPicker: h(ComposerChoices, { models: modelOptions,
          model: requestedModel || restoredModel.current?.model || (!mountedSession.current && session?.model) || selection.model,
          intensity: taskIntensity, onModel: chooseModel, onIntensity: setRequestedIntensity }) }),
        selectedProject: project, onProjectChange: () => {},
        showUtilityBar: false, showWorkspaceDropdownInUtilityBar: false,
        hideRunLocationDropdownOverride: true, hideSecondaryControls: false, hideModeControls: false,
        composerLayoutMode: "multiline", surfacePlacement: { kind: "home", isCodexHome: true, chromeMode: "standalone" } });
    }

    function Page() {
      const Messaging = nativeRequire("LGSs").C;
      const routeScope = nativeRequire("zTeN").gh(nativeRequire("Oj9r").GD);
      const [state, setState] = React.useState(null);
      const [selected, setSelected] = sessionSelection(React);
      const [operationError, setError] = React.useState("");
      const [dialog, setDialog] = React.useState(null);
      const [connections, setConnections] = React.useState(null);
      React.useEffect(() => {
        let active = true;
        function refresh() {
          api("/api/model-connections").then((state) => { if (active) setConnections(state); })
            .catch((failure) => { if (active) setError(failure.message); });
        }
        refresh();
        window.addEventListener("codey-model-connections", refresh);
        return () => { active = false; window.removeEventListener("codey-model-connections", refresh); };
      }, []);
      React.useEffect(() => {
        const open = (event) => setDialog(event.detail);
        window.addEventListener("codey-open-dialog", open);
        return () => window.removeEventListener("codey-open-dialog", open);
      }, []);
      const [asideMode, storeAsideMode] = React.useState(() => {
        const saved = localStorage.getItem("codey-aside-mode");
        return ["collapsed", "normal", "expanded"].includes(saved) ? saved : "normal";
      });
      function setAsideMode(mode) { localStorage.setItem("codey-aside-mode", mode); storeAsideMode(mode); }
      const target = draftTarget(React);
      const looseWorkspace = connections?.looseWorkspace || connections?.workspace || "";
      // A new chat runs in the project it was started from, otherwise in the loose workspace.
      const workspace = target.kind === "project" && target.cwd ? target.cwd : looseWorkspace;
      const draftProjectId = target.kind === "project" ? target.projectId || null : null;
      const [artifact, setArtifact] = React.useState(null);
      const [svgDocument, setSvgDocument] = React.useState(null);
      // null until the user picks a tab: then the panel follows what the session actually has.
      const [chosenTab, setPanelTab] = React.useState(null);
      const [pollError, setPollError] = React.useState("");
      const error = operationError || pollError;
      const pending = React.useRef(null);
      const composerValue = React.useMemo(() => ({ kind: "new", entrypoint: "home", routeConversationId: null,
        browserTabMentionConversationId: null, homeDraftKey: "codey:" + (selected || "new") }), [selected]);
      const composerRoute = React.useMemo(() => ({ ...routeScope.value, routeKind: "home", pathname: "/", routeTemplate: "/",
        conversationId: null, orbitId: undefined, persistentWorkspace: null,
        state: { homeDraftKey: "codey:" + (selected || "new") } }), [routeScope.value, selected]);
      const session = state?.sessions.find((item) => item.id === selected);
      const view = state?.selected === selected ? state : null;
      const rootId = session?.thread_id;
      const workers = (view?.agents || []).filter((agent) => agent.thread_id !== rootId);

      React.useEffect(() => {
        if (view && !dialog && artifact === null && svgDocument === null) return watchReadReceipt(session);
      }, [view?.selected, session?.message_sequence, session?.last_read_sequence, dialog, artifact, svgDocument]);

      React.useEffect(() => {
        let active = true;
        let revision = -1;
        let base = "";
        async function poll() {
          while (active) {
            try {
              const snapshot = await api("/api/coordinator/state?session=" + encodeURIComponent(selected) + "&after=" + revision + "&base=" + base);
              if (!active) return;
              revision = snapshot.revision;
              base = snapshot.stateToken || "";
              setState((previous) => mergeCoordinatorState(previous, snapshot));
              setPollError("");
              if (!selected && snapshot.selected) setSelected(snapshot.selected);
            } catch (failure) {
              if (!active) return;
              setPollError(failure.message);
              await new Promise((resolve) => setTimeout(resolve, 1500));
            }
          }
        }
        poll();
        return () => { active = false; };
      }, [selected]);

      async function operation(path, body) {
        try { const result = await api(path, body); setError(""); return result; }
        catch (failure) { setError(failure.message); throw failure; }
      }
      async function submitNative(context, prepared, settings, target) {
        console.info("CodeYDot native submission received");
        await operation("/api/coordinator/settings", { session_id: target, ...settings });
        const text = context.prompt || "[附件与上下文]";
        const nativeInput = { input: prepared.input, attachments: prepared.attachments, responseItems: prepared.responseItems,
          taskIntensity: settings.task_intensity, additionalContext: prepared.additionalContext, disabledPluginIds: prepared.disabledPluginIds,
          additionalDeveloperInstructions: prepared.additionalDeveloperInstructions };
        const identity = JSON.stringify([target, nativeInput.input, nativeInput.attachments, nativeInput.additionalContext, nativeInput.taskIntensity]);
        if (!pending.current || pending.current.identity !== identity)
          pending.current = { id: crypto.randomUUID(), session_id: target, text, context: nativeInput, identity };
        await operation("/api/coordinator/message", { id: pending.current.id, session_id: target,
          text: pending.current.text, context: pending.current.context });
        pending.current = null;
        return { messageResult: { status: "accepted" } };
      }
      async function createSession(directory = workspace) {
        if (!directory) throw new Error("还没有可用的工作目录，请稍候或从侧栏选择项目。");
        const result = await operation("/api/coordinator/session", { cwd: directory });
        setSelected(result.id);
        return { id: result.id, cwd: directory };
      }
      function safely(path, body) { operation(path, body).catch(() => {}); }
      function status(value) { return labels[value] || value || "等待状态"; }
      const headerTone = session?.paused ? "warn" : replyActivity(view) ? "active" : statusTone(session?.status);
      const heading = h("div", { className: "cy-header" },
        h("div", { className: "min-w-0" }, h("div", { className: "cy-title truncate" }, session?.title || "Your Codey"),
          h("div", { className: "cy-subtitle", role: "status", "data-tone": headerTone }, h("span", { className: "cy-dot" }),
            h("span", { className: "truncate" }, session?.paused ? "协调已暂停" : replyActivity(view) || (session ? status(session.status) : "协调代理")))),
        asideMode === "collapsed" && button("显示工作区", () => setAsideMode("normal"), { "data-codey-aside-open": true }));
      const activity = !error && replyActivity(view);
      const visibleMessages = (view?.messages || []).filter((message) => message.role !== "worker" &&
        (message.role !== "assistant" || message.text.trim()));
      const lastMessage = visibleMessages.at(-1);
      const streamingId = lastMessage?.role === "assistant" && lastMessage.status === "streaming" ? lastMessage.id : null;
      const groups = new Map(groupConversationMessages(visibleMessages).map((group) => [group[0].id, group]));
      const messages = [...groups.values()].map(([message]) => ({
        id: message.id, role: "user", self: message.role === "user", text: message.text,
        senderAeonId: message.role === "user" ? undefined : "codey",
        preview: message.text, attachments: [], reactions: [], senderId: message.role === "user" ? "user" : "codey",
        senderName: "CodeY", createdAt: new Date(message.created * 1000).toISOString(),
        deliveryState: message.status === "failed" ? "failed" : ["queued", "uncertain"].includes(message.status) ? "pending" : "delivered", storageConfirmed: true,
      }));
      const waitingId = "codey:waiting:" + selected;
      if (activity && !streamingId) messages.push({
        id: waitingId, role: "user", self: false, text: activity, preview: activity,
        senderAeonId: "codey", senderId: "codey", senderName: "CodeY", attachments: [], reactions: [],
        createdAt: new Date((visibleMessages.at(-1)?.created || session.created) * 1000 + 1).toISOString(),
        deliveryState: "delivered", storageConfirmed: true,
      });
      function renderMessageContent(message, text = message.text) {
        return h(React.Fragment, { key: message.id },
          h(nativeRequire("B8Ce").J, { text: messageDisplayText(text), markdown: message.role !== "user" }),
          h(MessageFiles, { sessionId: selected, message, operation: api, onPreview: setArtifact,
            onSvg: SvgEditor ? setSvgDocument : undefined }));
      }
      function renderConversationMessage(message, text) {
        if (message.id === waitingId) return h(WaitingReply, { label: activity });
        const group = groups.get(message.id);
        if (!group) return null;
        const showWaiting = activity && group.at(-1).id === streamingId;
        if (!isProcessMessage(group[0])) {
          return h(React.Fragment, null, renderMessageContent(group[0], text), showWaiting && h(WaitingReply, {}));
        }
        const latestProgress = group.findLast((entry) => entry.role === "progress");
        return h(React.Fragment, null,
          h("details", { className: "cy-chat-process" },
            h("summary", null, latestProgress?.text || "过程信息"),
            h("div", { className: "cy-chat-process-body" }, group.map((entry) => renderMessageContent(entry)))),
          showWaiting && h(WaitingReply, {}));
      }
      const requestForms = (view?.requests || []).map((request) => h(Request, { key: request.id, request, operation }));
      const notice = h(React.Fragment, null,
        !messages.length && h("div", { className: "cy-empty" },
          logo(h, logoLarge),
          h("h2", null, "有什么需要我来跟进？"),
          h("p", null, "告诉我目标，我会拆分任务、派发执行代理并验收结果。执行期间可以随时补充要求。")),
        (error || session?.error) && h("p", { className: "cy-alert", role: "alert" }, error || session.error),
        (view?.inbox || []).filter((message) => message.status === "error" && message.kind === "user").map((message) =>
          h("div", { key: message.id, className: "cy-alert justify-between", role: "alert" },
            h("span", { className: "flex-1" }, "消息发送失败 · " + message.error),
            button("重试发送", () => safely("/api/coordinator/retry", { session_id: selected, id: message.id })))),
        requestForms);
      const where = session?.scope === "global" ? "跨项目协调 · QQ" : session?.cwd || workspace;
      const tasks = view?.tasks || [];
      const models = (view?.models || []).filter((model) =>
        !connections || connections.openai || connections.models.some((entry) => entry.id === model.id));
      const plans = taskArchitecture(tasks, view?.agents || [], models, rootId);
      const openOutput = async (output) => {
        if (SvgEditor && /\.svg$/i.test(output.path)) {
          setSvgDocument({ session_id: selected, path: output.path });
          return;
        }
        try { const value = await operation("/api/coordinator/artifact?session=" + encodeURIComponent(selected) + "&path=" + encodeURIComponent(output.path)); if (!value.opened) setArtifact(value); }
        catch (_) { }
      };
      const tabs = [["tasks", "任务架构"], ["agents", "执行代理"], ["events", "执行记录"]];
      const panelTab = chosenTab || (!plans.length && workers.length ? "agents" : "tasks");
      const asideBody = () => {
        if (panelTab === "events") return view?.events?.length ? h("div", { className: "cy-log" }, view.events.map((item) => h("div", { key: item.seq, className: "cy-log-item" },
          h("time", null, new Date(item.created * 1000).toLocaleTimeString()), h("p", null, item.text)))) :
          h("p", { className: "cy-aside-empty" }, "执行过程会按时间记录在这里");
        if (panelTab === "agents") return workers.length ? h(AgentGroups, { key: selected, agents: workers, models,
          interrupt: (agent) => safely("/api/rpc", { method: "turn/interrupt", params: { threadId: agent.thread_id, turnId: agent.turn_id } }) }) :
          h("p", { className: "cy-aside-empty" }, "派发的执行代理会显示在这里");
        return plans.length ? h(TaskArchitecture, { key: selected, plans, status, openOutput, wide: asideMode === "expanded" }) :
          h("p", { className: "cy-aside-empty" }, "协调代理拆分任务后，任务结构会显示在这里");
      };
      const right = asideMode === "collapsed" ? null : h("aside", { className: "cy-aside", "data-mode": asideMode, "aria-label": "CodeY 工作区" },
        h("div", { className: "cy-aside-head" },
          h("div", { className: "flex items-center justify-between gap-2" },
            h("div", { className: "cy-eyebrow" }, "工作区"),
            h("div", { className: "cy-aside-controls" },
              h("button", { type: "button", className: "cy-icon-button", "data-codey-aside-expand": true,
                title: asideMode === "expanded" ? "还原工作区" : "放大工作区", "aria-label": asideMode === "expanded" ? "还原工作区" : "放大工作区",
                onClick: () => setAsideMode(asideMode === "expanded" ? "normal" : "expanded") },
                asidePanelIcon(h, asideMode === "expanded" ? "restore" : "expand")),
              h("button", { type: "button", className: "cy-icon-button", "data-codey-aside-collapse": true,
                title: "折叠工作区", "aria-label": "折叠工作区", onClick: () => setAsideMode("collapsed") }, asidePanelIcon(h, "collapse")))),
          h("span", { className: "cy-path", title: where }, "‎" + where),
          h("div", { className: "cy-segment", role: "tablist" }, tabs.map(([key, label]) =>
            button(label, () => setPanelTab(key), { key, role: "tab", "aria-selected": panelTab === key })))),
        h("div", { className: "cy-aside-body" }, asideBody()));
      return h("div", { className: "flex h-full min-h-0 w-full bg-surface text-default", "data-codey-dot": "true" },
        h("style", null, waitingStyles),
        h("section", { className: "flex h-full min-h-0 min-w-0 flex-1 flex-col" }, h("div", { className: "min-h-0 flex-1" }, h(Messaging, { key: selected || "new", active: true, header: heading,
          initialMessages: messages, statusContent: notice, showEmptyState: false,
          colorScheme: { outgoingMessage: { background: "light-dark(#1f1f23, #ececf1)", foreground: "light-dark(#fafafa, #18181b)" },
            sendButton: { background: "light-dark(#1f1f23, #ececf1)", foreground: "light-dark(#fafafa, #18181b)" } },
          renderMessageText: renderConversationMessage,
          })), connections?.ready ? h("div", { className: "cy-composer" }, h(React.Suspense, { fallback: null },
            h(nativeRequire("zTeN").Ui, { scope: nativeRequire("Oj9r").GD, value: composerRoute },
            h(nativeRequire("zTeN").Ui, { scope: nativeRequire("Sd8U").PR, value: composerValue },
              !session && h("div", { className: "cy-composer-context", "data-codey-target": target.kind, title: workspace },
                sidebarIcon(h, target.kind === "project" ? "folderOpen" : "chat"),
                h("span", null, target.kind === "project" ? "新对话 · 项目 " + (target.label || pathName(workspace)) : "新对话 · 不属于任何项目")),
              h(NativeComposer, { key: (selected || "new") + ":" + (session ? "" : workspace), session, cwd: workspace, projectId: session ? null : draftProjectId,
                onSubmit: submitNative,
                modelOptions: connections.preferenceModels || [], onCreateSession: createSession, onProjectError: setError,
                onSettings: (settings, sessionId) => operation("/api/coordinator/settings", { session_id: sessionId, ...settings }) })))))
          : h("div", { className: "cy-composer flex items-center justify-between gap-3" },
              h("span", { className: "text-sm text-secondary" }, connections ? "配置至少一个模型后即可发送消息。" : "正在读取模型连接…"),
              button("配置模型", () => setDialog("models"), { color: "primary" }))), right,
        h(Dialog, { open: dialog === "threads", onOpenChange: (open) => { if (!open) setDialog(null); }, size: "large", showDialogClose: true },
          dialog === "threads" && h(HistoryPanel, { routeScope })),
        h(Dialog, { open: dialog === "models", onOpenChange: (open) => { if (!open) setDialog(null); }, size: "large", showDialogClose: true },
          dialog === "models" && h("div", { className: "cy-dialog-scroll p-6", "data-codey-models-dialog": true },
            globalThis.CodeYCustomModels.render(nativeRequire))),
        svgDocument && SvgEditor && h(SvgEditor, { key: JSON.stringify(svgDocument),
          document: svgDocument, onClose: () => setSvgDocument(null) }),
        h(Dialog, { open: artifact !== null, onOpenChange: (open) => { if (!open) setArtifact(null); }, showDialogClose: true },
          h("div", { className: "p-6" }, h("h2", { className: "mb-4 font-semibold" }, artifact?.name || (artifact?.path && pathName(artifact.path))),
            artifact?.image_url ? h("img", { src: artifact.image_url, alt: artifact.name || "图片", style: { maxHeight: "75vh", maxWidth: "100%", objectFit: "contain" } }) :
              h("pre", { className: "cy-dialog-scroll whitespace-pre-wrap text-xs", style: { maxHeight: "min(65vh, calc(100vh - 200px))" } }, artifact?.text))));
    }

    function MessageFiles({ sessionId, message, operation, onPreview, onSvg }) {
      // An empty wrapper would still add its top margin and push the text off-centre in the bubble.
      if (!message?.attachments?.length) return null;
      return h("div", { className: "mt-2 flex flex-col gap-2" }, message.attachments.map((attachment) =>
        h(Attachment, { key: attachment.index, attachment, sessionId, messageId: message.id, operation, onPreview, onSvg })));
    }

    function Attachment({ attachment, sessionId, messageId, operation, onPreview, onSvg }) {
      const [media, setMedia] = React.useState(null);
      const [failure, setFailure] = React.useState("");
      const host = React.useRef(null);
      const body = { session_id: sessionId, message_id: messageId, index: attachment.index };
      React.useEffect(() => {
        if (attachment.kind !== "image") return;
        let active = true;
        let loading = false;
        const load = () => {
          if (loading) return;
          loading = true;
          operation("/api/coordinator/media", body).then((value) => { if (active) setMedia(value); })
            .catch((error) => { if (active) setFailure(error.message); });
        };
        const observer = typeof IntersectionObserver === "undefined" ? null : new IntersectionObserver((entries) => {
          if (entries.some((entry) => entry.isIntersecting)) { observer.disconnect(); load(); }
        }, { rootMargin: "200px" });
        if (observer && host.current) observer.observe(host.current); else load();
        return () => { active = false; observer?.disconnect(); };
      }, [sessionId, messageId, attachment.index, attachment.kind]);
      return h("div", { ref: host, "data-codey-attachment": attachment.kind, className: "cy-card cy-attachment" },
        media?.image_url && h("button", { type: "button", onClick: () => onPreview(media), "aria-label": "放大 " + attachment.name },
          h("img", { src: media.image_url, alt: attachment.name, style: { display: "block", maxWidth: "100%", maxHeight: 280, objectFit: "contain", borderRadius: 6 } })),
        attachment.kind === "image" && !media && !failure && h("div", { className: "p-3 text-xs text-secondary" }, "图片加载中…"),
        button(attachment.name, () => {
          if (attachment.kind === "svg" && onSvg) onSvg(body);
          else operation("/api/coordinator/open", body).catch((error) => setFailure(error.message));
        }, { className: "max-w-full truncate", title: attachment.kind === "svg" ? "浏览 SVG" : "打开文件" }),
        failure && h("p", { className: "text-xs text-secondary", role: "status" }, failure));
    }

    function TaskArchitecture({ plans, status, openOutput, wide }) {
      const [focused, setFocused] = React.useState(null);
      function card(node, planId) {
        const tone = statusTone(node.state);
        const identity = planId + ":" + node.id;
        const open = focused === identity;
        const detailId = "codey-task-detail-" + identity;
        return h("article", { key: node.id, className: "cy-task", "data-tone": tone, "data-open": open },
          h("button", { type: "button", className: "cy-task-tag", "data-codey-task": node.id,
            "aria-expanded": open, "aria-controls": detailId, onClick: () => setFocused(open ? null : identity) },
            h("span", { className: "cy-task-tag-head" },
              h("span", { className: "cy-dot", "data-tone": tone }),
              h("span", { className: "cy-task-tag-title" }, node.title),
              h("span", { className: "cy-pill", "data-tone": tone }, status(node.state)),
              h("span", { className: "cy-task-chevron", "aria-hidden": true })),
            node.summary && h("span", { className: "cy-task-tag-summary" }, node.summary),
            h("span", { className: "cy-task-tag-agent", "data-subagent": node.subagent ? "true" : "false" },
              node.subagent ? "子代理 · " + node.subagent.model : "无子代理"),
            node.depends.length > 0 && h("span", { className: "cy-task-tag-depends" }, "依赖 · " + node.depends.join("、"))),
          h("div", { id: detailId, className: "cy-task-disclosure", inert: !open, "aria-hidden": !open },
            h("div", null, detail(node))));
      }
      function detail(node) {
        const task = node.task;
        return h("div", { className: "cy-task-detail" },
          h("div", { className: "cy-field-label" }, "任务说明"),
          h("p", { className: "cy-field-value" }, task.instructions || "未记录"),
          (task.checks || []).length > 0 && h("div", { className: "cy-field" }, h("div", { className: "cy-field-label" }, "验收"),
            h("pre", { className: "cy-field-value text-xs text-secondary" }, task.checks.join("\n"))),
          task.result && h("div", { className: "cy-field" }, h("div", { className: "cy-field-label" }, "结果"), h("p", { className: "cy-field-value" }, task.result)),
          node.subagent && h("p", { className: "cy-item-meta" }, node.subagent.name + " · " + (labels[node.subagent.status] || node.subagent.status || "等待状态")),
          (task.outputs || []).map((output) => button(pathName(output.path), () => openOutput(output),
            { key: output.path, color: "outline", className: "cy-chip truncate", title: output.path })));
      }
      return h("div", { className: "cy-architecture", "data-wide": wide ? "true" : "false" }, plans.map((plan, index) =>
        h("section", { key: plan.id, className: "cy-plan", "data-codey-plan": plan.id },
          h("div", { className: "cy-group-label" }, h("span", null, plans.length > 1 ? "计划 " + (index + 1) : "任务结构"),
            h("span", { className: "cy-count" }, plan.done + " / " + plan.total)),
          h("div", { className: "cy-plan-steps" }, plan.steps.map((nodes, step) =>
            h("div", { key: step, className: "cy-plan-step", "data-codey-step": step },
              h("div", { className: "cy-plan-step-label" }, plan.steps.length > 1 ? "第 " + (step + 1) + " 步" + (nodes.length > 1 ? " · 并行 " + nodes.length : "") : (nodes.length > 1 ? "并行 " + nodes.length : "")),
              h("div", { className: "cy-plan-step-tags" }, nodes.map((node) => card(node, plan.id)))))))));
    }

    function AgentGroups({ agents, models, interrupt }) {
      const groups = groupAgents(agents);
      function agentRow(agent) {
        const model = models.find((entry) => entry.id === agent.model);
        const modelName = model?.displayName || agent.model || "未记录";
        const effort = agent.reasoningEffort
          ? { value: agent.reasoningEffort, fallback: false }
          : model?.defaultReasoningEffort
            ? { value: model.defaultReasoningEffort, fallback: true }
            : null;
        const taskName = agent.name?.split("/").filter(Boolean).at(-1);
        const section = (label, value) => value && h("div", { className: "cy-field" },
          h("p", { className: "cy-field-label" }, label),
          h("p", { className: "cy-field-value" }, value));
        const tone = statusTone(agent.status);
        return h("details", { key: agent.thread_id, className: "cy-card cy-item", "data-codey-agent": agent.thread_id, "data-tone": tone },
          h("summary", { className: "cy-item-title", title: labels[agent.status] || agent.status }, agent.name || "执行代理"),
          h("div", { className: "pt-1" },
            h("div", { className: "mt-2 flex flex-wrap items-center gap-2" },
              h("span", { className: "cy-pill", "data-tone": tone }, h("span", { className: "cy-dot", "data-tone": tone }), labels[agent.status] || agent.status || "等待状态"),
              h("span", { className: "min-w-0 text-xs text-secondary", style: { overflowWrap: "anywhere" }, title: agent.model, "data-codey-agent-model": true },
                "模型 · " + modelName),
              effort && h("span", { className: "cy-pill", "data-codey-agent-effort": true, "data-effort-source": effort.fallback ? "default" : "recorded" },
                "思考强度 · " + effort.value + (effort.fallback ? "（默认）" : ""))),
            section(agent.task_summary ? "任务概要" : "任务名称", agent.task_summary || taskName || "未记录"),
            section("最近推理摘要", agent.reasoning_summary),
            section("最近回复", agent.latest_reply),
            agent.activity && h("p", { className: "cy-item-meta" }, agent.activity),
            agent.error && h("p", { className: "cy-alert", role: "alert" }, agent.error),
            agent.turn_id && activeAgentStatuses.has(agent.status) && h("div", { className: "mt-3 flex justify-end" },
              button("中断", () => interrupt(agent), { color: "outline" }))));
      }
      return h(React.Fragment, null,
        groups.running.length > 0 && h("section", { "data-codey-agent-group": "running" },
          h("h3", { className: "cy-group-label" }, h("span", null, "运行中"), h("span", { className: "cy-count" }, groups.running.length)),
          h("div", { className: "mt-2" }, groups.running.map(agentRow))),
        groups.ended.length > 0 && h("details", { "data-codey-agent-group": "ended" },
          h("summary", { className: "cy-group-label" }, h("span", null, "已结束"), h("span", { className: "cy-count" }, groups.ended.length)),
          h("div", { className: "mt-2" }, groups.ended.map(agentRow))));
    }

    function HistoryPanel({ routeScope }) {
      const operation = api;
      const [query, setQuery] = React.useState("");
      const [project, setProject] = React.useState("");
      const [archived, setArchived] = React.useState(false);
      const [results, setResults] = React.useState(null);
      const [target, setTarget] = React.useState(null);
      const [detail, setDetail] = React.useState(null);
      const [olderTurns, setOlderTurns] = React.useState([]);
      const [olderCursor, setOlderCursor] = React.useState();
      const [failure, setFailure] = React.useState("");
      const [loading, setLoading] = React.useState(false);
      const [receipt, setReceipt] = React.useState(null);
      const pending = React.useRef(null);
      const searchVersion = React.useRef(0);
      React.useEffect(() => {
        const version = ++searchVersion.current;
        setResults(null);
        setLoading(true);
        let timer;
        async function search(cursor) {
          try {
            const value = await operation("/api/history/search", { query, project, archived, cursor });
            if (searchVersion.current !== version) return;
            setResults((previous) => ({ ...value, data: cursor ? mergeHistoryResults(previous?.data || [], value.data) : value.data }));
            setFailure("");
            setLoading(false);
            if (value.pending && value.nextCursor) timer = setTimeout(() => search(value.nextCursor), value.retryAfterMs || 1000);
          } catch (error) {
            if (searchVersion.current === version) { setFailure(error.message); setLoading(false); }
          }
        }
        timer = setTimeout(() => search(), 250);
        return () => { clearTimeout(timer); ++searchVersion.current; };
      }, [query, project, archived]);
      React.useEffect(() => {
        if (!target) return;
        let active = true;
        let timer;
        async function refresh() {
          try {
            const value = await operation("/api/history/read", { thread_id: target.id });
            if (active) { setDetail(value); setFailure(""); }
          } catch (error) { if (active) setFailure(error.message); }
          if (active) timer = setTimeout(refresh, 1800);
        }
        setDetail(null);
        setOlderTurns([]);
        setOlderCursor(undefined);
        setReceipt(null);
        refresh();
        return () => { active = false; clearTimeout(timer); };
      }, [target?.id]);
      async function moreResults() {
        setLoading(true);
        const version = searchVersion.current;
        try {
          const next = await operation("/api/history/search", { query, project, archived, cursor: results.nextCursor });
          if (searchVersion.current === version) setResults((current) => ({ ...next, data: mergeHistoryResults(current.data, next.data) }));
        } catch (error) { if (searchVersion.current === version) setFailure(error.message); }
        finally { if (searchVersion.current === version) setLoading(false); }
      }
      async function send(context, prepared, settings) {
        const body = { thread_id: target.id, text: context.prompt || "[附件与上下文]",
          model: settings.model, effort: settings.effort, options: settings,
          context: { input: prepared.input, attachments: prepared.attachments, responseItems: prepared.responseItems,
            additionalContext: prepared.additionalContext, disabledPluginIds: prepared.disabledPluginIds,
            additionalDeveloperInstructions: prepared.additionalDeveloperInstructions } };
        const identity = JSON.stringify(body);
        if (!pending.current || pending.current.identity !== identity)
          pending.current = { identity, id: crypto.randomUUID() };
        const result = await operation("/api/history/send", { ...body, id: pending.current.id });
        setReceipt(result);
        if (result.status !== "delivered") throw new Error("消息送达状态待确认，请用相同内容重试以核对回执。");
        pending.current = null;
        setFailure("");
        return { messageResult: { status: "accepted" } };
      }
      async function loadOlder() {
        try {
          const page = await operation("/api/history/read", { thread_id: target.id,
            cursor: olderCursor === undefined ? detail.nextCursor : olderCursor });
          setOlderTurns((previous) => [...page.turns, ...previous]);
          setOlderCursor(page.nextCursor);
        } catch (error) { setFailure(error.message); }
      }
      const turns = [...new Map([...olderTurns, ...(detail?.turns || [])].map((turn) => [turn.id, turn])).values()];
      const messages = turns.flatMap((turn) => (turn.items || []).filter((item) =>
        ["userMessage", "agentMessage"].includes(item.type)).map((item) => ({ id: item.id,
          user: item.type === "userMessage", text: item.text || (item.content || []).map((part) => part.text || "[附件]").join("\n") })));
      const draft = "codey-history:" + (target?.id || "search");
      const scope = { ...routeScope.value, routeKind: "home", pathname: "/", routeTemplate: "/", conversationId: null,
        state: { homeDraftKey: draft } };
      const composer = { kind: "new", entrypoint: "home", routeConversationId: null,
        browserTabMentionConversationId: null, homeDraftKey: draft };
      return h("section", { className: "flex min-h-0 flex-col p-5", style: { maxHeight: "85vh", overflow: "hidden" },
        "aria-label": "历史对话", "data-codey-history": true },
        h("div", { className: "mb-4 flex items-center gap-3 pr-8" },
          target && button("返回搜索", () => { setTarget(null); pending.current = null; }),
          h("h2", { className: "min-w-0 truncate font-semibold" }, target ? target.name || target.preview || target.id : "历史对话")),
        !target ? h(React.Fragment, null,
          h("input", { className: inputClass + " mb-2", value: project, placeholder: "项目名或项目目录，可留空",
            "aria-label": "按项目搜索", onChange: (event) => setProject(event.target.value) }),
          h("input", { className: inputClass, value: query, placeholder: "搜索标题或消息内容", autoFocus: true,
            "aria-label": "搜索历史对话", onChange: (event) => setQuery(event.target.value) }),
          h("label", { className: "my-3 flex items-center gap-2 text-sm text-secondary" },
            h("input", { type: "checkbox", checked: archived, style: { appearance: "auto", width: 14, height: 14 },
              onChange: (event) => setArchived(event.target.checked) }), "已归档对话"),
          h("div", { className: "overflow-y-auto", style: { minHeight: 160, flex: "1 1 auto" }, role: "list", "aria-busy": loading },
            results?.data.map(({ thread, snippet }) => button(h("div", { className: "min-w-0 text-left" },
              h("div", { className: "truncate text-sm font-medium" }, thread.name || thread.preview || thread.id),
              h("div", { className: "truncate text-xs text-secondary" }, thread.cwd),
              snippet && h("div", { className: "mt-1 line-clamp-2 text-xs text-secondary" }, snippet)),
              () => setTarget(thread), { key: thread.id, className: "mb-1 h-auto w-full justify-start rounded-xl px-3 py-3", role: "listitem" })),
            !loading && results?.data.length === 0 && h("p", { className: "py-8 text-center text-sm text-secondary" }, "没有匹配的对话")),
          results?.nextCursor && !results.pending && button("加载更多", moreResults, { disabled: loading }),
          results?.pending && h(WaitingReply, { label: "正在检索消息内容" }),
          loading && h(WaitingReply, { label: "正在搜索" })) : h(React.Fragment, null,
          h("p", { className: "mb-3 truncate text-xs text-secondary", title: target.id }, target.cwd + " · " + target.id),
          h("div", { className: "flex-1 space-y-3 overflow-y-auto pr-1", style: { minHeight: 128 }, role: "log", "aria-label": "对话消息" },
            (olderCursor === undefined ? detail?.nextCursor : olderCursor) && button("更早的消息", loadOlder),
            messages.map((message) => h("div", { key: message.id, className: "rounded-xl px-3 py-2 text-sm " +
              (message.user ? "ml-10 bg-[var(--cy-softer)]" : "mr-10") },
              h(nativeRequire("B8Ce").J, { text: message.text, markdown: !message.user }))),
            detail?.turns.at(-1)?.status === "inProgress" && h(WaitingReply, { label: "正在回复" })),
          detail?.requests.map((request) => h(Request, { key: request.id, request,
            operation: (_path, body) => operation("/api/history/reply", { ...body, thread_id: target.id }) })),
          receipt?.status === "delivered" && h("p", { className: "my-2 text-xs text-secondary", role: "status" }, "已发送到原对话"),
          (detail?.thread?.canAcceptDirectInput ?? target.canAcceptDirectInput) === false ?
            h("p", { className: "mt-4 text-sm text-secondary", role: "status" }, "该对话由原生执行代理管理，当前支持查看历史。") :
          h("div", { className: "mt-4" }, h(React.Suspense, { fallback: null },
            h(nativeRequire("zTeN").Ui, { scope: nativeRequire("Oj9r").GD, value: scope },
            h(nativeRequire("zTeN").Ui, { scope: nativeRequire("Sd8U").PR, value: composer },
              h(NativeComposer, { key: target.id, session: { id: target.id, thread_id: target.id, cwd: target.cwd },
                cwd: target.cwd, placeholderText: "发消息到原对话…", onSubmit: send, onSettings: async () => {},
                onProjectError: setFailure, onCreateSession: async () => { throw new Error("请选择历史对话"); } })))))),
        failure && h("p", { className: "mt-3 text-sm", role: "alert" }, failure));
    }

    function Request({ request, operation }) {
      const [answers, setAnswers] = React.useState({});
      const [busy, setBusy] = React.useState(false);
      const questions = request.params.questions || [];
      async function reply(decision) {
        setBusy(true);
        try { await operation("/api/coordinator/reply", { request_id: request.id, ...(questions.length ? { answers } : { decision }) }); }
        catch (_) { }
        finally { setBusy(false); }
      }
      return h("form", { className: "cy-card cy-request", onSubmit: (event) => { event.preventDefault(); reply(); } },
        h("strong", null, questions.length ? "需要你的补充" : "需要你的确认"),
        questions.length ? questions.map((question) => h("label", { key: question.id, className: "my-3 block" }, question.question,
          h("input", { className: inputClass, required: true, value: answers[question.id] || "", onChange: (event) => setAnswers({ ...answers, [question.id]: event.target.value }) }),
          question.options?.map((item) => button(item.label, () => setAnswers({ ...answers, [question.id]: item.label }), { key: item.label, color: "outline", className: "cy-chip" })))) :
          h("pre", { className: "my-3 max-h-40 overflow-auto whitespace-pre-wrap text-xs" }, request.params.command || request.params.reason || request.method),
        questions.length ? button("发送回答", undefined, { type: "submit", color: "primary", disabled: busy }) :
          h("div", { className: "flex gap-2" }, button("批准本次", () => reply("accept"), { disabled: busy, color: "primary" }), button("拒绝", () => reply("decline"), { disabled: busy, color: "outline" })));
    }
    const NativeRoom = React.lazy(() => nativeRequire.e(703658).then(() => ({ default: nativeRequire("curZ").MessagingRoomView })));
    const value = { Page, Sidebar, Route: () => h(React.Suspense, { fallback: h("div", { className: "p-6 text-sm text-secondary" }, "正在加载 CodeY…") }, h(NativeRoom, { codey: true, active: true })) };
    cache.set(nativeRequire, value);
    return value;
  }
  function pathName(path) { return path.replace(/\\/g, "/").split("/").pop(); }
  return { destinations, classify, sidebar, groupSessions, groupAgents, taskArchitecture, startChat, readDraftTarget, messageDisplayText, sessionActivity, watchReadReceipt, replyActivity, mergeHistoryResults, mergeCoordinatorState, Route: ({ nativeRequire }) => components(nativeRequire).Route(), Page: ({ nativeRequire }) => {
    const React = nativeRequire("zd8w");
    return React.createElement(components(nativeRequire).Page);
  } };
})();
