/* The SVG editor is mounted only for a document opened from a CodeY file card. */
globalThis.CodeYSvgEditor = globalThis.CodeYSvgEditor || (() => {
  const shapeLabels = { g: "组合", path: "路径", rect: "矩形", circle: "圆形", ellipse: "椭圆",
    line: "直线", polyline: "折线", polygon: "多边形", text: "文字", image: "图片", use: "引用" };
  const geometryFields = {
    rect: [["x", "X"], ["y", "Y"], ["width", "宽"], ["height", "高"], ["rx", "圆角"]],
    circle: [["cx", "中心 X"], ["cy", "中心 Y"], ["r", "半径"]],
    ellipse: [["cx", "中心 X"], ["cy", "中心 Y"], ["rx", "水平半径"], ["ry", "垂直半径"]],
    line: [["x1", "起点 X"], ["y1", "起点 Y"], ["x2", "终点 X"], ["y2", "终点 Y"]],
    text: [["x", "X"], ["y", "Y"]],
    image: [["x", "X"], ["y", "Y"], ["width", "宽"], ["height", "高"]],
    use: [["x", "X"], ["y", "Y"], ["width", "宽"], ["height", "高"]],
  };
  const stroke = [["fill", "填充"], ["stroke", "描边"], ["stroke-width", "描边宽度"], ["opacity", "不透明度"]];
  const emptyDocument = { disk: null, text: "", external: null, selected: null, undo: [], redo: [] };
  const initial = (disk) => ({ ...emptyDocument, disk, text: disk.text });
  const changed = (state) => !!state.disk && state.text !== state.disk.text;
  const frame = (state) => ({ text: state.text, selected: state.selected });

  function remember(history, entry) {
    const next = [...history.slice(-29), entry];
    let size = 0;
    for (let i = next.length - 1; i >= 0; i--) {
      size += next[i].text.length;
      if (size > 12 * 1024 * 1024 && i < next.length - 1) return next.slice(i + 1);
    }
    return next;
  }

  function noteKey(session, path) {
    return "codey:svg-notes:" + JSON.stringify([session, path]);
  }

  function loadNotes(key) {
    try {
      const notes = JSON.parse(localStorage.getItem(key) || "[]");
      return Array.isArray(notes) ? notes.filter((item) => item?.id && typeof item.text === "string" &&
        Array.isArray(item.viewBox) && item.viewBox.length === 4 &&
        item.viewBox.every(Number.isFinite) && item.region &&
        ["x", "y", "width", "height"].every((name) => Number.isFinite(item.region[name]))) : [];
    } catch (_) { return []; }
  }

  function styleValue(node, name) {
    return node.style?.getPropertyValue(name) || node.getAttribute(name) || "";
  }

  function create(React, api) {
    const h = React.createElement;
    const canvas = globalThis.CodeYSvgCanvas;
    const action = (label, click, props = {}) => h("button", { type: "button", onClick: click, ...props }, label);

    function Field({ label, value, onCommit, disabled, color }) {
      const input = h("input", { key: value, defaultValue: value, disabled,
        onBlur: (event) => { if (event.target.value !== value) onCommit(event.target.value); },
        onKeyDown: (event) => {
          if (event.key === "Enter") { event.preventDefault(); event.currentTarget.blur(); }
          if (event.key === "Escape") { event.stopPropagation(); event.currentTarget.value = value; event.currentTarget.blur(); }
        } });
      return h("label", { className: "cy-svg-field" }, h("span", null, label),
        h("span", { className: "cy-svg-field-value" }, input, color && h("input", { type: "color", disabled,
          value: /^#[0-9a-f]{6}$/i.test(value) ? value : "#000000", title: "选择" + label,
          "aria-label": "选择" + label, onChange: (event) => onCommit(event.target.value) })));
    }

    return function SvgEditor({ document, onClose }) {
      const dialog = React.useRef(null);
      const viewport = React.useRef(null);
      const scene = React.useRef(null);
      const gesture = React.useRef(null);
      const observed = React.useRef(null);
      const incoming = React.useRef(0);
      const saving = React.useRef(false);
      const interacting = React.useRef(false);
      const storedNotes = React.useRef([]);
      const mounted = React.useRef(true);
      const [source, setSource] = React.useState(emptyDocument);
      const [frameReady, setFrameReady] = React.useState(false);
      const [mode, setMode] = React.useState("select");
      const [zoom, setZoom] = React.useState(null);
      const [scale, setScale] = React.useState(1);
      const [canSave, setCanSave] = React.useState(true);
      const [notice, setNotice] = React.useState("");
      const [fileError, setFileError] = React.useState("");
      const [canvasError, setCanvasError] = React.useState("");
      const [retryClose, setRetryClose] = React.useState(false);
      const [notes, setNotes] = React.useState([]);
      const [focusedNote, setFocusedNote] = React.useState(null);
      const [regionDraft, setRegionDraft] = React.useState(null);
      const [noteText, setNoteText] = React.useState("");
      const [sending, setSending] = React.useState(null);
      const selected = source.selected;
      const dirty = changed(source);
      const path = source.disk?.path;
      const key = path && noteKey(document.session_id, path);
      const readOnly = !canSave;
      const parsed = React.useMemo(() => source.text ? canvas.parse(source.text) : null, [source.text]);
      const element = selected && parsed && canvas.nodeAt(parsed.documentElement, selected);
      const activeNote = notes.find((note) => note.id === focusedNote);

      React.useEffect(() => {
        mounted.current = true;
        const win = dialog.current;
        win.showModal();
        return () => { mounted.current = false; if (win.open) win.close(); };
      }, []);

      React.useEffect(() => {
        if (!key) return;
        storedNotes.current = loadNotes(key);
        setNotes(storedNotes.current);
        setFocusedNote(null);
        setRegionDraft(null);
      }, [key]);

      function saveNotes(update) {
        const value = update(storedNotes.current);
        storedNotes.current = value;
        setNotes(value);
        try { localStorage.setItem(key, JSON.stringify(value)); }
        catch (_) { setNotice("当前窗口已记录标注，本机存储暂不可写"); }
      }

      React.useEffect(() => {
        let active = true;
        let timer;
        const editing = () => interacting.current ||
          dialog.current?.ownerDocument.activeElement?.closest(".cy-svg-field");
        async function poll() {
          const request = incoming.current;
          try {
            if (saving.current || editing()) return;
            const next = await api("/api/coordinator/svg/read", { document, revision: observed.current });
            if (!active || request !== incoming.current || editing()) return;
            if (!next.unchanged) {
              canvas.parse(next.text);
              observed.current = next.revision;
              setSource((previous) => {
                if (previous.disk?.revision === next.revision) return { ...previous, external: null };
                if (changed(previous)) return { ...previous, external: next };
                return initial(next);
              });
            }
            setFileError("");
          } catch (error) {
            if (active && request === incoming.current) setFileError(error.message);
          } finally {
            if (active) timer = setTimeout(poll, 800);
          }
        }
        void poll();
        return () => { active = false; clearTimeout(timer); };
      }, [document]);

      React.useLayoutEffect(() => {
        if (!parsed || !frameReady) return;
        try {
          const window = viewport.current.contentWindow;
          const position = [window.scrollX, window.scrollY];
          const stage = canvas.mount(viewport.current, parsed.documentElement);
          scene.current = stage;
          setCanvasError("");
          const update = () => {
            setScale(canvas.layout(stage, viewport.current, gesture.current.zoom));
            redraw();
          };
          const detach = canvas.attachInput(stage, gesture);
          const resize = new ResizeObserver(update);
          resize.observe(viewport.current);
          update();
          window.scrollTo(...position);
          return () => {
            resize.disconnect();
            detach();
            if (scene.current === stage) scene.current = null;
          };
        } catch (error) { setCanvasError(error.message); }
      }, [parsed, frameReady]);

      function redraw() {
        if (!scene.current) return;
        const current = gesture.current;
        scene.current.paper.style.cursor = current.mode === "annotate" ? "crosshair" : "default";
        canvas.draw(scene.current, current.selected, current.notes, current.focusedNote, current.draftRegion);
      }

      React.useLayoutEffect(() => {
        if (!scene.current) return;
        setScale(canvas.layout(scene.current, viewport.current, zoom));
        redraw();
      }, [zoom, selected, notes, focusedNote, regionDraft, mode]);

      function edit(change) {
        if (saving.current) return;
        try {
          const dom = canvas.parse(source.text);
          const selection = change(dom);
          const text = canvas.serialize(dom, source.text);
          if (text === source.text) return;
          setSource((current) => current.text !== source.text ? current : { ...current, text, selected: selection,
            undo: remember(current.undo, frame(current)), redo: [] });
          setNotice("");
        } catch (error) { setNotice(error.message); }
      }

      function select(value) {
        setSource((current) => current.selected === value ? current : { ...current, selected: value });
        setFocusedNote(null);
      }

      function property(key, name, value, presentation = false) {
        edit((dom) => {
          const node = canvas.nodeAt(dom.documentElement, key);
          if (presentation && node.style) {
            if (value) node.style.setProperty(name, value, node.style.getPropertyPriority(name));
            else { node.style.removeProperty(name); node.removeAttribute(name); }
          } else if (value) node.setAttribute(name, value);
          else node.removeAttribute(name);
          return key;
        });
      }

      function addShape(name) {
        edit((dom) => {
          const root = dom.documentElement;
          const [x, y, width, height] = canvas.dimensions(root).viewBox;
          const size = Math.min(width, height) / 5;
          const midX = x + width / 2;
          const midY = y + height / 2;
          const shapes = {
            rect: { x: midX - size / 2, y: midY - size / 2, width: size, height: size, rx: size / 10, fill: "#2563eb" },
            circle: { cx: midX, cy: midY, r: size / 2, fill: "#2563eb" },
            line: { x1: midX - size / 2, x2: midX + size / 2, y1: midY, y2: midY, stroke: "#2563eb", "stroke-width": size / 20 },
            text: { x: midX, y: midY, fill: "#18181b", "font-size": size / 3, "text-anchor": "middle" },
          };
          const child = dom.createElementNS(root.namespaceURI, name);
          for (const [key, value] of Object.entries(shapes[name])) child.setAttribute(key, value);
          if (name === "text") child.textContent = "文字";
          const position = String(root.children.length);
          root.append(child);
          return position;
        });
        setMode("select");
      }

      function removeShape() {
        if (!selected || saving.current) return;
        edit((dom) => { canvas.nodeAt(dom.documentElement, selected).remove(); return null; });
      }

      function stepHistory(direction) {
        if (saving.current) return;
        const other = direction === "undo" ? "redo" : "undo";
        setSource((current) => {
          if (!current[direction].length) return current;
          return { ...current, ...current[direction].at(-1), [direction]: current[direction].slice(0, -1),
            [other]: remember(current[other], frame(current)) };
        });
      }

      async function save(closeAfter = false) {
        if (!dirty || !canSave || source.external || saving.current) return;
        saving.current = true;
        setCanSave(false);
        incoming.current++;
        try {
          const result = await api("/api/coordinator/svg/save", { document, revision: source.disk.revision, text: source.text });
          if (!mounted.current) return;
          if (result.conflict) {
            canvas.parse(result.document.text);
            observed.current = result.document.revision;
            setSource((current) => ({ ...current, external: result.document }));
            return;
          }
          observed.current = result.revision;
          setSource((current) => ({ ...current, disk: result, text: result.text, external: null }));
          setFileError("");
          setNotice("已保存");
          if (closeAfter) onClose();
        } catch (error) {
          if (mounted.current) setNotice(error.message);
        } finally {
          incoming.current++;
          saving.current = false;
          if (mounted.current) setCanSave(true);
        }
      }

      function close() {
        if (saving.current) return;
        if (dirty) setRetryClose(true);
        else onClose();
      }

      function openExternally() {
        const request = document.message_id ?
          api("/api/coordinator/open", document) :
          api("/api/coordinator/artifact?session=" + encodeURIComponent(document.session_id) +
            "&path=" + encodeURIComponent(document.path));
        request.catch((error) => setNotice(error.message));
      }

      function chooseMode(value) {
        setMode(value);
        setFocusedNote(null);
        if (value === "annotate") select(null);
      }

      function annotate(region, viewBox) {
        setRegionDraft({ region, viewBox, revision: source.disk.revision });
        setFocusedNote(null);
        setNoteText("");
      }

      function addNote(event) {
        event.preventDefault();
        const text = noteText.trim();
        if (!text || !regionDraft || !key) return;
        const note = { id: crypto.randomUUID(), text, ...regionDraft, sent: false };
        saveNotes((current) => [...current, note]);
        setFocusedNote(note.id);
        setRegionDraft(null);
      }

      async function sendNote(note) {
        if (dirty || source.external || fileError || sending || note.sent) return;
        setSending(note.id);
        setNotice("");
        const { x, y, width, height } = note.region;
        const text = ["SVG 区域标注", "文件 " + path,
          `区域 x=${x}，y=${y}，宽=${width}，高=${height}`,
          "标注时的 viewBox " + note.viewBox.join(" "), "", note.text].join("\n");
        try {
          await api("/api/coordinator/message", { session_id: document.session_id, id: note.id, text,
            context: { attachments: [{ path, label: source.disk.name }], additionalContext: {
              codey_svg_region: { kind: "application", value: JSON.stringify({ path, region: note.region,
                viewBox: note.viewBox, file_revision: note.revision, note: note.text }) }
            } } });
          if (!mounted.current) return;
          saveNotes((current) => current.map((entry) => entry.id === note.id ? { ...entry, sent: true } : entry));
          setNotice("已发送给 CodeY");
        } catch (error) { if (mounted.current) setNotice(error.message); }
        finally { if (mounted.current) setSending(null); }
      }

      function shortcut(event) {
        if (event.defaultPrevented || event.isComposing) return;
        const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(event.target?.tagName || "") || event.target?.isContentEditable;
        const command = event.ctrlKey || event.metaKey;
        const key = event.key.toLowerCase();
        if (command && key === "s") { event.preventDefault(); void save(); }
        else if (!typing && command && key === "z") { event.preventDefault(); stepHistory(event.shiftKey ? "redo" : "undo"); }
        else if (!typing && command && key === "y") { event.preventDefault(); stepHistory("redo"); }
        else if (!typing && key === "delete" && selected) { event.preventDefault(); removeShape(); }
        else if (key === "escape" && event.currentTarget !== dialog.current) { event.preventDefault(); close(); }
      }

      gesture.current = { mode, selected, zoom, notes, focusedNote, draftRegion: regionDraft?.region,
        blocked: readOnly, interact: (active) => { interacting.current = active; }, select, annotate, shortcut,
        transform: (key, value) => property(key, "transform", value) };

      const inspector = element ? h("aside", { className: "cy-svg-inspector", "aria-label": "SVG 对象属性" },
        h("div", { className: "cy-svg-inspector-title" }, h("strong", null, shapeLabels[element.localName] || element.localName),
          action("删除", removeShape, { disabled: readOnly, title: "删除选中对象" })),
        element.getAttribute("id") && h("p", { className: "cy-svg-muted", title: element.getAttribute("id") }, "#" + element.getAttribute("id")),
        h("div", { className: "cy-svg-fields" },
          (geometryFields[element.localName] || []).map(([name, label]) =>
            h(Field, { key: name, label, value: element.getAttribute(name) || "", disabled: readOnly,
              onCommit: (value) => property(selected, name, value) })),
          stroke.map(([name, label]) => h(Field, { key: name, label, value: styleValue(element, name), disabled: readOnly,
            color: name === "fill" || name === "stroke", onCommit: (value) => property(selected, name, value, true) })),
          element.localName === "text" && element.children.length === 0 && h(Field, { key: "text-content",
            label: "文字", value: element.textContent, disabled: readOnly, onCommit: (value) => edit((dom) => {
              canvas.nodeAt(dom.documentElement, selected).textContent = value;
              return selected;
            }) }))) : (mode === "annotate" || regionDraft || activeNote) ? h("aside", { className: "cy-svg-inspector", "aria-label": "区域标注" },
        h("div", { className: "cy-svg-inspector-title" }, h("strong", null, "区域标注")),
        regionDraft ? h("form", { className: "cy-svg-note-form", onSubmit: addNote },
          h("textarea", { value: noteText, autoFocus: true, maxLength: 4000,
            placeholder: "这个区域需要怎么改？", "aria-label": "标注内容",
            onChange: (event) => setNoteText(event.target.value) }),
          h("div", { className: "cy-svg-actions" }, action("取消", () => setRegionDraft(null)),
            h("button", { type: "submit", "data-primary": true, disabled: !noteText.trim() }, "保存标注"))) :
          !notes.length && h("p", { className: "cy-svg-muted" }, "在画布上拖出要标注的区域。"),
        notes.length > 0 && h("ul", { className: "cy-svg-note-list" }, notes.map((note, index) =>
          h("li", { key: note.id, "data-selected": note.id === focusedNote },
            h("button", { type: "button", className: "cy-svg-note", "aria-pressed": note.id === focusedNote,
              onClick: () => setFocusedNote(note.id) },
              h("span", { className: "cy-svg-note-number" }, index + 1), h("span", null, note.text)),
            note.id === focusedNote && h("div", { className: "cy-svg-actions" },
              action("移除", () => { saveNotes((current) => current.filter((entry) => entry.id !== note.id)); setFocusedNote(null); },
                { disabled: sending !== null }),
              action(note.sent ? "已发送" : sending === note.id ? "正在发送…" : "发送给 CodeY", () => sendNote(note),
                { "data-primary": !note.sent, disabled: note.sent || sending !== null || dirty || !!source.external || !!fileError,
                  title: dirty ? "保存 SVG 后可发送标注" : undefined })))))) : null;

      return h("dialog", { ref: dialog, className: "cy-svg-editor", "aria-label": "SVG 编辑器", "data-codey-svg-editor": true,
        onCancel: (event) => { event.preventDefault(); close(); }, onKeyDown: shortcut },
        h("style", null, globalThis.CodeYSvgEditorStyles),
        h("div", { className: "cy-svg-header" },
          h("div", { className: "cy-svg-file", title: path },
            h("strong", null, source.disk?.name || "SVG 文件"),
            dirty && h("span", { className: "cy-svg-unsaved", title: "尚未保存" })),
          h("div", { className: "cy-svg-tools", "aria-label": "画布工具" },
            action("选择", () => chooseMode("select"), { "aria-pressed": mode === "select", disabled: !parsed }),
            action("标注", () => chooseMode("annotate"), { "aria-pressed": mode === "annotate", disabled: !parsed }),
            h("select", { value: "", disabled: !parsed || readOnly, "aria-label": "添加形状",
              onChange: (event) => { if (event.target.value) addShape(event.target.value); } },
              h("option", { value: "" }, "添加"), ["rect", "circle", "line", "text"].map((name) =>
                h("option", { key: name, value: name }, shapeLabels[name]))),
            action("撤销", () => stepHistory("undo"), { disabled: !source.undo.length || readOnly }),
            action("重做", () => stepHistory("redo"), { disabled: !source.redo.length || readOnly })),
          h("div", { className: "cy-svg-actions" },
            action(readOnly ? "保存中…" : "保存", () => save(), { "data-primary": true,
              disabled: !dirty || readOnly || !!source.external, title: "保存到原 SVG 文件" }),
            action("×", close, { className: "cy-svg-close", "aria-label": "关闭 SVG 预览" }))),
        (source.external || retryClose) && h("div", { className: "cy-svg-banner", role: "status" },
          h("span", null, source.external ? "文件已在外部更新，当前编辑仍保留在这里。" : "当前有未保存的 SVG 编辑。"),
          h("div", { className: "cy-svg-actions" },
            source.external && action("载入磁盘版本", () => {
              setSource((current) => current.external ? initial(current.external) : current);
              setRetryClose(false);
            }),
            retryClose && action("继续编辑", () => setRetryClose(false)),
            retryClose && action("放弃编辑并关闭", onClose, { disabled: readOnly }),
            retryClose && !source.external && action("保存并关闭", () => save(true), { "data-primary": true, disabled: readOnly }))),
        h("div", { className: "cy-svg-body", "data-inspector": !!inspector },
          h("main", { className: "cy-svg-surface", "data-mode": mode },
            h("iframe", { ref: viewport, srcDoc: canvas.frameHtml, sandbox: "allow-same-origin", title: "SVG 画布",
              onLoad: () => setFrameReady(true) }),
            (!parsed || canvasError) && h("div", { className: "cy-svg-placeholder", role: "status" },
              canvasError || fileError || "正在读取 SVG…")),
          inspector),
        h("div", { className: "cy-svg-footer" },
          h("span", { role: "status", className: "cy-svg-status", title: notice || fileError },
            fileError ? "暂无法读取磁盘版本 · " + fileError : notice || (dirty ? "未保存" : parsed ? "实时跟随文件" : "")),
          ((!parsed && fileError) || canvasError) && action("用系统应用打开", openExternally),
          h("div", { className: "cy-svg-zoom", "aria-label": "缩放画布" },
            action("−", () => setZoom(Math.max(.05, scale / 1.25)), { "aria-label": "缩小", disabled: !parsed }),
            action(zoom === null ? "适应 · " + Math.round(scale * 100) + "%" : Math.round(scale * 100) + "%",
              () => setZoom(null), { title: "适应画布", "aria-label": "适应画布", disabled: !parsed }),
            action("+", () => setZoom(Math.min(8, scale * 1.25)), { "aria-label": "放大", disabled: !parsed }))));
    };
  }

  return { create };
})();
