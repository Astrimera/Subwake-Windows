/* Display the source in a scriptless frame. Keep UI geometry out of the saved SVG. */
globalThis.CodeYSvgCanvas = globalThis.CodeYSvgCanvas || (() => {
  const namespace = "http://www.w3.org/2000/svg";
  const skipped = new Set(["script", "foreignObject", "set", "animate", "animateMotion", "animateTransform", "discard"]);
  const shapes = new Set(["g", "path", "rect", "circle", "ellipse", "line", "polyline", "polygon", "text", "image", "use"]);
  const presentation = new Set(["fill", "fill-opacity", "stroke", "stroke-width", "stroke-dasharray",
    "vector-effect", "font-family", "font-size", "font-weight", "text-anchor", "dominant-baseline"]);
  const frameHtml = `<!doctype html><html><head><meta charset="utf-8">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; font-src data:">
    <style>
      html,body{margin:0;height:100%;width:100%;background:transparent}
      body{overscroll-behavior:contain}
      .cy-svg-stage{box-sizing:border-box;min-width:100%;min-height:100%;width:max-content;height:max-content;
        display:grid;place-items:center;padding:18px}
      .cy-svg-paper{position:relative;flex:none;overflow:hidden;touch-action:none;user-select:none;
        background:white;box-shadow:0 0 0 1px #a1a1aa66,0 5px 20px #18181b18;}
      .cy-svg-paper>svg{display:block;box-sizing:border-box;width:100%;height:100%;max-width:none;max-height:none}
      .cy-svg-paper>svg.cy-svg-overlay{position:absolute;inset:0;pointer-events:none;overflow:hidden}
    </style></head><body></body></html>`;

  function parse(text) {
    const document = new DOMParser().parseFromString(text, "image/svg+xml");
    const root = document.documentElement;
    if (root.localName !== "svg" || (root.namespaceURI && root.namespaceURI !== namespace) ||
        document.getElementsByTagNameNS("http://www.mozilla.org/newlayout/xml/parsererror.xml", "parsererror").length)
      throw new Error("SVG 内容暂时无法解析");
    return document;
  }

  function serialize(document, original) {
    const declaration = original.match(/^\s*(<\?xml\s[^?]*\?>)/i)?.[1];
    const text = new XMLSerializer().serializeToString(document);
    return declaration && !text.startsWith("<?xml ") ? declaration + "\n" + text : text;
  }

  function nodeAt(root, key) {
    if (!key) return root;
    return key.split(".").reduce((parent, part) => parent?.children[Number(part)], root);
  }

  const rounded = (value) => Math.round(value * 10000) / 10000;
  const clamp = (value, min, max) => Math.max(min, Math.min(value, max));
  const absoluteLength = (text) => {
    const match = /^([+]?\d*\.?\d+(?:e[+-]?\d+)?)(px|in|cm|mm|pt|pc)?$/i.exec(text?.trim() || "");
    if (!match) return 0;
    const factors = { px: 1, in: 96, cm: 96 / 2.54, mm: 96 / 25.4, pt: 96 / 72, pc: 16 };
    return Number(match[1]) * factors[(match[2] || "px").toLowerCase()];
  };

  function dimensions(root) {
    const parts = (root.getAttribute("viewBox") || "").trim().split(/[\s,]+/).map(Number);
    const width = absoluteLength(root.getAttribute("width"));
    const height = absoluteLength(root.getAttribute("height"));
    const viewBox = parts.length === 4 && parts.every(Number.isFinite) && parts[2] > 0 && parts[3] > 0 ?
      parts : [0, 0, width || 300, height || 150];
    return { viewBox, width: width || viewBox[2], height: height || viewBox[3] };
  }

  function safeHref(tag, value) {
    return tag !== "a" && (/^#[^\s]+$/.test(value) ||
      ((tag === "image" || tag === "feImage") && /^data:image\/(?:png|jpeg|gif|webp|bmp);base64,/i.test(value)));
  }

  function copy(document, source, index, key, parentNamespace) {
    if (skipped.has(source.localName) || (source.namespaceURI !== namespace && source.namespaceURI !== parentNamespace))
      return null;
    // Anchor content remains visible without supporting navigation.
    const element = document.createElementNS(namespace, source.localName === "a" ? "g" : source.localName);
    for (const attribute of source.attributes) {
      const name = attribute.localName.toLowerCase();
      if (/^on/.test(name) || ["src", "base", "xmlns"].includes(name) || attribute.prefix === "xmlns" ||
          (name === "href" && !safeHref(source.localName, attribute.value.trim()))) continue;
      element.setAttributeNS(attribute.namespaceURI, attribute.name, attribute.value);
    }
    if (shapes.has(source.localName) && key) {
      index.nodes.set(key, element);
      index.keys.set(element, key);
    }
    let position = 0;
    for (const child of source.childNodes) {
      if (child.nodeType === 1) {
        const childKey = key ? key + "." + position : String(position);
        const display = copy(document, child, index, childKey, parentNamespace);
        if (display) element.append(display);
        position++;
      } else if (child.nodeType === 3 || child.nodeType === 4) {
        element.append(document.createTextNode(child.nodeValue));
      }
    }
    return element;
  }

  function svgElement(document, name, props) {
    const item = document.createElementNS(namespace, name);
    for (const [key, value] of Object.entries(props)) {
      if (presentation.has(key)) item.style.setProperty(key, value, "important");
      else item.setAttribute(key, value);
    }
    return item;
  }

  function transformPoint(matrix, x, y) {
    return { x: matrix.a * x + matrix.c * y + matrix.e, y: matrix.b * x + matrix.d * y + matrix.f };
  }

  function geometry(scene, key) {
    const node = scene.nodes.get(key);
    const rootMatrix = scene.root.getScreenCTM();
    const nodeMatrix = node?.getScreenCTM();
    if (!nodeMatrix || !rootMatrix) return null;
    try {
      const box = node.getBBox();
      const local = rootMatrix.inverse().multiply(nodeMatrix);
      const corners = [
        [box.x, box.y], [box.x + box.width, box.y],
        [box.x + box.width, box.y + box.height], [box.x, box.y + box.height]
      ].map(([x, y]) => transformPoint(local, x, y));
      return { box, corners, node };
    } catch (_) { return null; }
  }

  function shapeAt(scene, target, group) {
    let key = null;
    for (let node = target; node && node !== scene.root; node = node.parentElement) {
      const candidate = scene.keys.get(node);
      if (!candidate) continue;
      if (!key || (group && node.localName === "g")) key = candidate;
      if (!group || node.localName === "g") break;
    }
    return key;
  }

  function mount(frame, source) {
    const document = frame.contentDocument;
    if (!document?.body) throw new Error("SVG 画布无法打开");
    const index = { nodes: new Map(), keys: new WeakMap() };
    const root = copy(document, source, index, "", source.namespaceURI);
    const size = dimensions(source);
    root.setAttribute("viewBox", size.viewBox.join(" "));
    // Fit the display without changing the source document's geometry or styles.
    root.style.setProperty("width", "100%", "important");
    root.style.setProperty("height", "100%", "important");
    const paper = document.createElement("div");
    paper.className = "cy-svg-paper";
    const stage = document.createElement("div");
    stage.className = "cy-svg-stage";
    const overlay = svgElement(document, "svg", { class: "cy-svg-overlay", viewBox: size.viewBox.join(" "),
      preserveAspectRatio: source.getAttribute("preserveAspectRatio") || "xMidYMid meet", "aria-hidden": "true" });
    paper.append(root, overlay);
    stage.append(paper);
    document.body.replaceChildren(stage);
    return { ...index, document, root, overlay, paper, stage, size };
  }

  function fit(scene, frame) {
    return Math.min(1, Math.max(1, frame.clientWidth - 36) / scene.size.width,
      Math.max(1, frame.clientHeight - 36) / scene.size.height);
  }

  function layout(scene, frame, zoom) {
    const scale = zoom || fit(scene, frame);
    scene.paper.style.width = Math.max(1, scene.size.width * scale) + "px";
    scene.paper.style.height = Math.max(1, scene.size.height * scale) + "px";
    return scale;
  }

  function draw(scene, selected, notes, focusedNote, draft) {
    const { document, overlay } = scene;
    const layers = [];
    const matrix = scene.root.getScreenCTM();
    const pixelWidth = matrix ? 1 / Math.max(1e-8, Math.hypot(matrix.a, matrix.b)) : 1;
    const pixelHeight = matrix ? 1 / Math.max(1e-8, Math.hypot(matrix.c, matrix.d)) : 1;
    const object = selected && geometry(scene, selected);
    if (object) {
      const points = object.corners.map((point) => `${point.x},${point.y}`).join(" ");
      layers.push(svgElement(document, "polygon", { points, fill: "none", stroke: "#2563eb",
        "stroke-width": 1.5, "vector-effect": "non-scaling-stroke" }));
      if (object.box.width > 0 && object.box.height > 0) {
        const corner = object.corners[2];
        const handle = svgElement(document, "ellipse", { cx: corner.x, cy: corner.y,
          rx: 5 * pixelWidth, ry: 5 * pixelHeight, fill: "white", stroke: "#2563eb",
          "stroke-width": 1.5, "vector-effect": "non-scaling-stroke", "data-svg-resize": "true" });
        handle.style.pointerEvents = "all";
        handle.style.cursor = "nwse-resize";
        layers.push(handle);
      }
    }
    for (const [index, note] of notes.entries()) {
      const { x, y, width, height } = note.region;
      const focused = note.id === focusedNote;
      layers.push(svgElement(document, "rect", { x, y, width, height, fill: "#d97706",
        "fill-opacity": focused ? .19 : .08, stroke: "#b45309",
        "stroke-width": focused ? 2 : 1.25, "vector-effect": "non-scaling-stroke" }));
      const anchor = { x: x + 12 * pixelWidth, y: y + 12 * pixelHeight };
      layers.push(svgElement(document, "ellipse", { cx: anchor.x, cy: anchor.y,
        rx: 9 * pixelWidth, ry: 9 * pixelHeight, fill: "#92400e", stroke: "none" }));
      const label = svgElement(document, "text", { ...anchor, fill: "white", stroke: "none", "text-anchor": "middle",
        "dominant-baseline": "central", "font-size": (10 * pixelHeight) + "px", "font-weight": 650, "font-family": "system-ui" });
      label.textContent = String(index + 1);
      layers.push(label);
    }
    if (draft) {
      layers.push(svgElement(document, "rect", { ...draft, fill: "#d97706", "fill-opacity": .16,
        stroke: "#b45309", "stroke-width": 1.5, "stroke-dasharray": "5 3", "vector-effect": "non-scaling-stroke" }));
    }
    overlay.replaceChildren(...layers);
  }

  function point(matrix, event) {
    return transformPoint(matrix, event.clientX, event.clientY);
  }

  function attachInput(scene, current) {
    const { paper, root } = scene;
    let drag = null;
    function redraw(region) {
      const ui = current.current;
      draw(scene, drag?.key || ui.selected, ui.notes, ui.focusedNote, region || ui.draftRegion);
    }
    function start(event) {
      if (event.button !== 0 || drag) return;
      const ui = current.current;
      if (ui.blocked) return;
      const screen = root.getScreenCTM();
      if (!screen) return;
      const pixel = [event.clientX, event.clientY];
      if (ui.mode === "annotate") {
        const inverse = screen.inverse();
        const origin = point(inverse, event);
        drag = { kind: "area", inverse, origin, pixel, pointer: event.pointerId };
      } else {
        const resize = event.target.getAttribute?.("data-svg-resize") === "true";
        const key = resize ? ui.selected : shapeAt(scene, event.target, event.altKey);
        ui.select(key);
        const object = key && geometry(scene, key);
        if (!object) return;
        const { node, box } = object;
        const matrix = resize ? node.getScreenCTM() : node.parentElement.getScreenCTM?.();
        if (!matrix) return;
        const inverse = matrix.inverse();
        drag = { kind: resize ? "resize" : "move", key, node, box, inverse, origin: point(inverse, event), pixel,
          base: node.getAttribute("transform"), pointer: event.pointerId };
      }
      ui.interact(true);
      event.preventDefault();
      paper.setPointerCapture(event.pointerId);
    }
    function move(event) {
      if (!drag || event.pointerId !== drag.pointer) return;
      const end = point(drag.inverse, event);
      if (drag.kind === "area") {
        const [left, top, width, height] = scene.size.viewBox;
        const x1 = clamp(drag.origin.x, left, left + width);
        const y1 = clamp(drag.origin.y, top, top + height);
        const x2 = clamp(end.x, left, left + width);
        const y2 = clamp(end.y, top, top + height);
        drag.region = { x: rounded(Math.min(x1, x2)), y: rounded(Math.min(y1, y2)),
          width: rounded(Math.abs(x2 - x1)), height: rounded(Math.abs(y2 - y1)) };
        redraw(drag.region);
      } else {
        const dx = rounded(end.x - drag.origin.x);
        const dy = rounded(end.y - drag.origin.y);
        if (drag.kind === "move") {
          drag.transform = [`translate(${dx} ${dy})`, drag.base].filter(Boolean).join(" ");
        } else {
          const { x, y, width, height } = drag.box;
          const sx = clamp(1 + dx / width, .02, 100);
          const sy = event.shiftKey ? sx : clamp(1 + dy / height, .02, 100);
          drag.transform = [drag.base, `translate(${x} ${y}) scale(${rounded(sx)} ${rounded(sy)}) translate(${-x} ${-y})`].filter(Boolean).join(" ");
        }
        drag.node.setAttribute("transform", drag.transform);
        redraw();
      }
    }
    function restore(gesture) {
      if (gesture.node) {
        if (gesture.base === null) gesture.node.removeAttribute("transform");
        else gesture.node.setAttribute("transform", gesture.base);
      }
    }
    function finish(event) {
      if (!drag || event.pointerId !== drag.pointer) return;
      const committed = event.type === "pointerup";
      if (committed) move(event);
      const gesture = drag;
      drag = null;
      current.current.interact(false);
      const distance = Math.hypot(event.clientX - gesture.pixel[0], event.clientY - gesture.pixel[1]);
      if (committed && distance > 3) {
        if (gesture.kind === "area" && gesture.region.width > 0 && gesture.region.height > 0) {
          current.current.annotate(gesture.region, scene.size.viewBox);
        } else if (gesture.transform) current.current.transform(gesture.key, gesture.transform);
      }
      restore(gesture);
      redraw();
    }
    paper.addEventListener("pointerdown", start);
    paper.addEventListener("pointermove", move);
    paper.addEventListener("pointerup", finish);
    paper.addEventListener("pointercancel", finish);
    paper.addEventListener("lostpointercapture", finish);
    function keydown(event) { current.current.shortcut(event); }
    scene.document.addEventListener("keydown", keydown);
    return () => {
      if (drag) { restore(drag); current.current.interact(false); }
      paper.removeEventListener("pointerdown", start);
      paper.removeEventListener("pointermove", move);
      paper.removeEventListener("pointerup", finish);
      paper.removeEventListener("pointercancel", finish);
      paper.removeEventListener("lostpointercapture", finish);
      scene.document.removeEventListener("keydown", keydown);
    };
  }

  return { frameHtml, parse, serialize, nodeAt, dimensions, mount, fit, layout, draw, attachInput };
})();
