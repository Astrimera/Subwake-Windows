/* Sandboxed SVG DOM sanitization, coordinate math, XML mutations, and interactive canvas engine. */
import type { ChatDelivery } from "../../lib/chatDelivery";

export const SVG_NAMESPACE = "http://www.w3.org/2000/svg";
const PARSER_ERROR_NAMESPACE = "http://www.mozilla.org/newlayout/xml/parsererror.xml";
const STAGE_PADDING = 24;

export const MAX_HISTORY = 30;
export const MAX_HISTORY_BYTES = 12 * 1024 * 1024;

export type SvgToolMode = "select" | "annotate";
export type SvgBasicShapeKind = "rect" | "circle" | "line" | "text";

export interface SvgRegion {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface SvgNote {
  id: string;
  text: string;
  region: SvgRegion;
  viewBox: [number, number, number, number];
  revision: string;
  sent: boolean;
  delivery?: ChatDelivery;
}

export interface SvgFieldSpec {
  name: string;
  labelKey: string;
  isColor?: boolean;
  isPresentation?: boolean;
}

export interface SvgShapeInfo {
  pathIndex: string;
  tag: string;
  id: string | null;
  geometry: Record<string, string>;
  styles: Record<string, string>;
  isLeafText: boolean;
  textContent: string;
}

export interface SvgCanvasState {
  mode: SvgToolMode;
  selected: string | null;
  zoom: number | null;
  notes: SvgNote[];
  focusedNote: string | null;
  draftRegion: SvgRegion | null;
  blocked: boolean;
  readOnly: boolean;
}

export interface SvgEditCallbacks {
  onSelect: (pathIndex: string | null) => void;
  onTransform: (pathIndex: string, transform: string) => void;
  onAnnotate: (region: SvgRegion, viewBox: [number, number, number, number]) => void;
  onInteractChange: (active: boolean) => void;
  onScaleChange: (scale: number) => void;
  onShortcut: (event: KeyboardEvent) => void;
}

export interface ParsedSvgResult {
  doc: Document;
  root: SVGSVGElement;
  xmlDeclaration: string | null;
}

export interface SvgDimensions {
  viewBox: [number, number, number, number];
  width: number;
  height: number;
}

export interface SvgSanitizeIndex {
  nodes: Map<string, SVGElement>;
  keys: WeakMap<Element, string>;
}

export interface SvgCanvasController {
  layout: () => number;
  redraw: () => void;
  update: () => void;
}

export interface MountSandboxedSvgOptions {
  source: Element | Document | string;
  stateRef: { readonly current: SvgCanvasState };
  callbacksRef: { readonly current: SvgEditCallbacks };
  preserveScroll?: boolean;
  onReady?: (controller: SvgCanvasController) => void;
}

export interface SvgAnnotationMessagePayload {
  text: string;
  context: {
    attachments: Array<{ path: string; label: string }>;
    additionalContext: {
      subwake_svg_region: {
        kind: "application";
        value: string;
      };
    };
  };
}

export const SELECTABLE_TAGS: ReadonlySet<string> = new Set([
  "g",
  "path",
  "rect",
  "circle",
  "ellipse",
  "line",
  "polyline",
  "polygon",
  "text",
  "image",
  "use",
]);

export const TAG_LABEL_KEYS: Readonly<Record<string, string>> = {
  g: "svg.tagG",
  path: "svg.tagPath",
  rect: "svg.tagRect",
  circle: "svg.tagCircle",
  ellipse: "svg.tagEllipse",
  line: "svg.tagLine",
  polyline: "svg.tagPolyline",
  polygon: "svg.tagPolygon",
  text: "svg.tagText",
  image: "svg.tagImage",
  use: "svg.tagUse",
};

export const SHAPE_FIELDS: Readonly<Record<string, readonly SvgFieldSpec[]>> = {
  rect: [
    { name: "x", labelKey: "svg.fieldX" },
    { name: "y", labelKey: "svg.fieldY" },
    { name: "width", labelKey: "svg.fieldW" },
    { name: "height", labelKey: "svg.fieldH" },
    { name: "rx", labelKey: "svg.fieldRx" },
  ],
  circle: [
    { name: "cx", labelKey: "svg.fieldCx" },
    { name: "cy", labelKey: "svg.fieldCy" },
    { name: "r", labelKey: "svg.fieldR" },
  ],
  ellipse: [
    { name: "cx", labelKey: "svg.fieldCx" },
    { name: "cy", labelKey: "svg.fieldCy" },
    { name: "rx", labelKey: "svg.fieldRxEllipse" },
    { name: "ry", labelKey: "svg.fieldRyEllipse" },
  ],
  line: [
    { name: "x1", labelKey: "svg.fieldX1" },
    { name: "y1", labelKey: "svg.fieldY1" },
    { name: "x2", labelKey: "svg.fieldX2" },
    { name: "y2", labelKey: "svg.fieldY2" },
  ],
  text: [
    { name: "x", labelKey: "svg.fieldX" },
    { name: "y", labelKey: "svg.fieldY" },
  ],
  image: [
    { name: "x", labelKey: "svg.fieldX" },
    { name: "y", labelKey: "svg.fieldY" },
    { name: "width", labelKey: "svg.fieldW" },
    { name: "height", labelKey: "svg.fieldH" },
  ],
  use: [
    { name: "x", labelKey: "svg.fieldX" },
    { name: "y", labelKey: "svg.fieldY" },
    { name: "width", labelKey: "svg.fieldW" },
    { name: "height", labelKey: "svg.fieldH" },
  ],
};

export const STYLE_FIELDS: readonly SvgFieldSpec[] = [
  { name: "fill", labelKey: "svg.fieldFill", isColor: true, isPresentation: true },
  { name: "stroke", labelKey: "svg.fieldStroke", isColor: true, isPresentation: true },
  { name: "stroke-width", labelKey: "svg.fieldStrokeWidth", isPresentation: true },
  { name: "opacity", labelKey: "svg.fieldOpacity", isPresentation: true },
];

const PRESENTATION_STYLE_PROPS = new Set(["fill", "stroke", "stroke-width", "opacity"]);

const SKIPPED_TAGS = new Set([
  "script",
  "foreignObject",
  "set",
  "animate",
  "animateMotion",
  "animateTransform",
  "animateColor",
  "discard",
]);

const OVERLAY_PRESENTATION_PROPS = new Set([
  "fill",
  "fill-opacity",
  "stroke",
  "stroke-width",
  "stroke-dasharray",
  "vector-effect",
  "font-family",
  "font-size",
  "font-weight",
  "text-anchor",
  "dominant-baseline",
]);

export const CANVAS_SRC_DOC = `<!doctype html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; font-src data:">
<style>
  html,body{margin:0;height:100%;width:100%;background:transparent}
  body{overscroll-behavior:contain}
  .cy-svg-stage{box-sizing:border-box;min-width:100%;min-height:100%;width:max-content;height:max-content;
    display:grid;place-items:center;padding:${STAGE_PADDING}px}
  .cy-svg-paper{position:relative;flex:none;overflow:hidden;touch-action:none;user-select:none;
    background-color:#ffffff;
    background-image:linear-gradient(45deg,#f1f3f7 25%,transparent 25%),
      linear-gradient(-45deg,#f1f3f7 25%,transparent 25%),
      linear-gradient(45deg,transparent 75%,#f1f3f7 75%),
      linear-gradient(-45deg,transparent 75%,#f1f3f7 75%);
    background-size:16px 16px;
    background-position:0 0,0 8px,8px -8px,-8px 0;
    box-shadow:0 0 0 1px rgba(148,163,184,0.42),0 14px 36px -8px rgba(15,23,42,0.34);
    border-radius:2px}
  .cy-svg-paper>svg{display:block;box-sizing:border-box;width:100%;height:100%;max-width:none;max-height:none}
  .cy-svg-paper>svg.cy-svg-overlay{position:absolute;inset:0;pointer-events:none;overflow:hidden}
</style></head><body></body></html>`;

const LENGTH_FACTORS: Readonly<Record<string, number>> = {
  px: 1,
  in: 96,
  cm: 96 / 2.54,
  mm: 96 / 25.4,
  pt: 96 / 72,
  pc: 16,
};

function rounded(value: number): number {
  return Math.round(value * 10000) / 10000;
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(value, max));
}

function absoluteLength(text: string | null): number {
  const match = /^([+]?\d*\.?\d+(?:e[+-]?\d+)?)(px|in|cm|mm|pt|pc)?$/i.exec(text?.trim() || "");
  if (!match) return 0;
  const unit = (match[2] || "px").toLowerCase();
  return Number(match[1]) * (LENGTH_FACTORS[unit] ?? 1);
}

function extractXmlDeclaration(text: string): string | null {
  return text.match(/^\s*(<\?xml\s[^?]*\?>)/i)?.[1] ?? null;
}

/** Validate well-formed XML with a single `<svg>` root and capture any leading `<?xml ...?>`. */
export function parseSvgSource(text: string): ParsedSvgResult {
  const xmlDeclaration = extractXmlDeclaration(text);
  const doc = new DOMParser().parseFromString(text, "image/svg+xml");
  const root = doc.documentElement;
  if (
    !root ||
    root.localName !== "svg" ||
    (root.namespaceURI && root.namespaceURI !== SVG_NAMESPACE) ||
    doc.getElementsByTagNameNS(PARSER_ERROR_NAMESPACE, "parsererror").length > 0
  ) {
    throw new Error("Unable to parse SVG document");
  }
  return {
    doc,
    root: root as unknown as SVGSVGElement,
    xmlDeclaration,
  };
}

/** Serialize an XML document while preserving the original leading `<?xml ...?>` declaration. */
export function serializeSvgDocument(
  doc: Document,
  originalSourceOrDeclaration?: string | null
): string {
  const declaration =
    originalSourceOrDeclaration && originalSourceOrDeclaration.startsWith("<?xml")
      ? originalSourceOrDeclaration
      : originalSourceOrDeclaration
        ? extractXmlDeclaration(originalSourceOrDeclaration)
        : null;
  const serialized = new XMLSerializer().serializeToString(doc);
  return declaration && !serialized.startsWith("<?xml ")
    ? `${declaration}\n${serialized}`
    : serialized;
}

/** Resolve a dot-delimited child element index path (e.g. "0.2.1") against a root element. */
export function nodeAt(root: Element, pathIndex: string | null | undefined): Element | null {
  if (!pathIndex) return root;
  let current: Element | null = root;
  for (const part of pathIndex.split(".")) {
    if (!current) return null;
    const idx = Number(part);
    if (!Number.isInteger(idx) || idx < 0) return null;
    current = current.children[idx] ?? null;
  }
  return current;
}

/** Compute intrinsic display dimensions and viewBox `[minX, minY, width, height]`. */
export function getSvgDimensions(svg: Element): SvgDimensions {
  const parts = (svg.getAttribute("viewBox") || "")
    .trim()
    .split(/[\s,]+/)
    .map(Number);
  const absWidth = absoluteLength(svg.getAttribute("width"));
  const absHeight = absoluteLength(svg.getAttribute("height"));
  const viewBox: [number, number, number, number] =
    parts.length === 4 && parts.every(Number.isFinite) && parts[2] > 0 && parts[3] > 0
      ? [parts[0], parts[1], parts[2], parts[3]]
      : [0, 0, absWidth || 300, absHeight || 150];
  return {
    viewBox,
    width: absWidth || viewBox[2],
    height: absHeight || viewBox[3],
  };
}

/** Return `[minX, minY, width, height]` with `[0, 0, absWidth || 300, absHeight || 150]` fallback. */
export function getViewBox(svg: Element): [number, number, number, number] {
  return getSvgDimensions(svg).viewBox;
}

function isSafeHref(tag: string, value: string): boolean {
  return (
    tag !== "a" &&
    (/^#[^\s]+$/.test(value) ||
      ((tag === "image" || tag === "feImage") &&
        /^data:image\/(?:png|jpeg|gif|webp|bmp);base64,/i.test(value)))
  );
}

function shouldSkipTag(localName: string): boolean {
  return SKIPPED_TAGS.has(localName) || /^animate/i.test(localName);
}

function copySanitizedNode(
  targetDoc: Document,
  source: Element,
  index: SvgSanitizeIndex | undefined,
  key: string,
  parentNamespace: string | null
): SVGElement | null {
  if (
    shouldSkipTag(source.localName) ||
    (source.namespaceURI !== SVG_NAMESPACE && source.namespaceURI !== parentNamespace)
  ) {
    return null;
  }
  // Convert <a> to <g> so anchor contents stay visible without navigating.
  const element = targetDoc.createElementNS(
    SVG_NAMESPACE,
    source.localName === "a" ? "g" : source.localName
  );
  for (const attribute of Array.from(source.attributes)) {
    const name = attribute.localName.toLowerCase();
    if (
      /^on/.test(name) ||
      name === "src" ||
      name === "base" ||
      name === "xmlns" ||
      attribute.prefix === "xmlns" ||
      (name === "href" && !isSafeHref(source.localName, attribute.value.trim()))
    ) {
      continue;
    }
    element.setAttributeNS(attribute.namespaceURI, attribute.name, attribute.value);
  }
  if (index && SELECTABLE_TAGS.has(source.localName) && key) {
    index.nodes.set(key, element);
    index.keys.set(element, key);
  }
  let position = 0;
  for (const child of Array.from(source.childNodes)) {
    if (child.nodeType === Node.ELEMENT_NODE) {
      const childKey = key ? `${key}.${position}` : String(position);
      const display = copySanitizedNode(
        targetDoc,
        child as Element,
        index,
        childKey,
        parentNamespace
      );
      if (display) {
        element.append(display);
      }
      position += 1;
    } else if (child.nodeType === Node.TEXT_NODE || child.nodeType === Node.CDATA_SECTION_NODE) {
      element.append(targetDoc.createTextNode(child.nodeValue ?? ""));
    }
  }
  return element;
}

/** Clone an SVG tree for safe display inside the sandboxed canvas iframe. */
export function sanitizeSvgForDisplay(
  sourceSvg: Element,
  targetDoc: Document,
  index?: SvgSanitizeIndex
): SVGElement | null {
  return copySanitizedNode(targetDoc, sourceSvg, index, "", sourceSvg.namespaceURI);
}

function readStyleValue(node: Element, name: string): string {
  const styled = node as Element & { style?: CSSStyleDeclaration };
  return styled.style?.getPropertyValue(name) || node.getAttribute(name) || "";
}

/** Read shape metadata, geometry attributes, styles, and leaf text from a parsed Document. */
export function readShapeInfoFromDoc(doc: Document, pathIndex: string): SvgShapeInfo | null {
  const node = nodeAt(doc.documentElement, pathIndex);
  if (!node || node === doc.documentElement) return null;
  const tag = node.localName;
  const geometry: Record<string, string> = {};
  for (const field of SHAPE_FIELDS[tag] ?? []) {
    geometry[field.name] = node.getAttribute(field.name) ?? "";
  }
  const styles: Record<string, string> = {};
  for (const field of STYLE_FIELDS) {
    styles[field.name] = readStyleValue(node, field.name);
  }
  const isLeafText = tag === "text" && node.children.length === 0;
  return {
    pathIndex,
    tag,
    id: node.getAttribute("id"),
    geometry,
    styles,
    isLeafText,
    textContent: isLeafText ? node.textContent ?? "" : "",
  };
}

/** Read tag, id, geometry & style attributes, and leaf text content for a shape by pathIndex. */
export function readShapeInfo(sourceText: string, pathIndex: string): SvgShapeInfo | null {
  const { doc } = parseSvgSource(sourceText);
  return readShapeInfoFromDoc(doc, pathIndex);
}

/** Mutate a geometry attribute, style property, or leaf text on a fresh parsed DOM and serialize. */
export function applyShapeProperty(
  sourceText: string,
  pathIndex: string,
  field: string,
  value: string
): string {
  const { doc, root } = parseSvgSource(sourceText);
  const node = nodeAt(root, pathIndex);
  if (!node || node === root) return sourceText;

  if (field === "textContent" || field === "text-content") {
    node.textContent = value;
  } else if (PRESENTATION_STYLE_PROPS.has(field)) {
    const styled = node as Element & { style?: CSSStyleDeclaration };
    if (styled.style) {
      if (value) {
        styled.style.setProperty(field, value, styled.style.getPropertyPriority(field));
      } else {
        styled.style.removeProperty(field);
        node.removeAttribute(field);
      }
    } else if (value) {
      node.setAttribute(field, value);
    } else {
      node.removeAttribute(field);
    }
  } else if (value) {
    node.setAttribute(field, value);
  } else {
    node.removeAttribute(field);
  }

  return serializeSvgDocument(doc, sourceText);
}

/** Prepend a transform snippet (e.g. `translate(...)` or `translate(...) scale(...) translate(...)`). */
export function applyShapeTransform(
  sourceText: string,
  pathIndex: string,
  prefixTransform: string
): string {
  const { doc, root } = parseSvgSource(sourceText);
  const node = nodeAt(root, pathIndex);
  if (!node || node === root) return sourceText;

  const trimmed = prefixTransform.trim();
  const existing = node.getAttribute("transform")?.trim() || "";
  const combined = [trimmed, existing].filter(Boolean).join(" ");
  if (combined) {
    node.setAttribute("transform", combined);
  } else {
    node.removeAttribute("transform");
  }
  return serializeSvgDocument(doc, sourceText);
}

/** Insert a basic vector primitive (`rect`, `circle`, `line`, `text`) centered in the viewBox. */
export function addBasicShape(
  sourceText: string,
  kind: SvgBasicShapeKind,
  defaultTextLabel = "Text"
): { text: string; selectedPath: string } {
  const { doc, root } = parseSvgSource(sourceText);
  const [x, y, width, height] = getViewBox(root);
  const size = Math.min(width, height) / 5;
  const midX = x + width / 2;
  const midY = y + height / 2;

  const attrsByKind: Record<SvgBasicShapeKind, Record<string, string | number>> = {
    rect: {
      x: rounded(midX - size / 2),
      y: rounded(midY - size / 2),
      width: rounded(size),
      height: rounded(size),
      rx: rounded(size / 10),
      fill: "#2563eb",
    },
    circle: {
      cx: rounded(midX),
      cy: rounded(midY),
      r: rounded(size / 2),
      fill: "#2563eb",
    },
    line: {
      x1: rounded(midX - size / 2),
      x2: rounded(midX + size / 2),
      y1: rounded(midY),
      y2: rounded(midY),
      stroke: "#2563eb",
      "stroke-width": rounded(size / 20),
    },
    text: {
      x: rounded(midX),
      y: rounded(midY),
      fill: "#18181b",
      "font-size": rounded(size / 3),
      "text-anchor": "middle",
    },
  };

  const child = doc.createElementNS(root.namespaceURI || SVG_NAMESPACE, kind);
  for (const [attr, val] of Object.entries(attrsByKind[kind])) {
    child.setAttribute(attr, String(val));
  }
  if (kind === "text") {
    child.textContent = defaultTextLabel;
  }

  const selectedPath = String(root.children.length);
  root.append(child);
  return {
    text: serializeSvgDocument(doc, sourceText),
    selectedPath,
  };
}

/** Delete the element at `pathIndex` from a fresh parsed DOM and serialize. */
export function deleteShape(sourceText: string, pathIndex: string): string {
  const { doc, root } = parseSvgSource(sourceText);
  const node = nodeAt(root, pathIndex);
  if (!node || node === root) return sourceText;
  node.remove();
  return serializeSvgDocument(doc, sourceText);
}

/** Build the exact `/api/coordinator/message` payload for an SVG region annotation. */
export function formatAnnotationMessage(
  path: string,
  name: string,
  revision: string,
  note: SvgNote
): SvgAnnotationMessagePayload {
  const { x, y, width, height } = note.region;
  const effectiveRevision = note.revision || revision;
  const text = [
    "SVG 区域标注",
    `文件 ${path}`,
    `区域 x=${x}，y=${y}，宽=${width}，高=${height}`,
    `标注时的 viewBox ${note.viewBox.join(" ")}`,
    "",
    note.text,
  ].join("\n");

  return {
    text,
    context: {
      attachments: [{ path, label: name }],
      additionalContext: {
        subwake_svg_region: {
          kind: "application",
          value: JSON.stringify({
            path,
            region: note.region,
            viewBox: note.viewBox,
            file_revision: effectiveRevision,
            note: note.text,
          }),
        },
      },
    },
  };
}

/* ---------------- Internal Sandboxed Canvas Runtime ---------------- */

interface Point2D {
  x: number;
  y: number;
}

interface MountedScene extends SvgSanitizeIndex {
  doc: Document;
  root: SVGSVGElement;
  overlay: SVGSVGElement;
  paper: HTMLDivElement;
  stage: HTMLDivElement;
  size: SvgDimensions;
}

interface ShapeGeometry {
  box: DOMRect;
  corners: [Point2D, Point2D, Point2D, Point2D];
  node: SVGGraphicsElement;
}

type ActiveDrag =
  | {
      kind: "area";
      inverse: DOMMatrix;
      origin: Point2D;
      pixel: [number, number];
      pointer: number;
      region?: SvgRegion;
    }
  | {
      kind: "move" | "resize";
      key: string;
      node: SVGGraphicsElement;
      box: DOMRect;
      inverse: DOMMatrix;
      origin: Point2D;
      pixel: [number, number];
      base: string | null;
      pointer: number;
      transform?: string;
    };

function isSvgGraphicsElement(el: Element | null | undefined): el is SVGGraphicsElement {
  return Boolean(
    el &&
      typeof (el as Partial<SVGGraphicsElement>).getScreenCTM === "function" &&
      typeof (el as Partial<SVGGraphicsElement>).getBBox === "function"
  );
}

function createOverlaySvgEl(
  doc: Document,
  name: string,
  props: Record<string, string | number>
): SVGElement {
  const item = doc.createElementNS(SVG_NAMESPACE, name);
  for (const [key, value] of Object.entries(props)) {
    const str = String(value);
    if (OVERLAY_PRESENTATION_PROPS.has(key)) {
      item.style.setProperty(key, str, "important");
    } else {
      item.setAttribute(key, str);
    }
  }
  return item;
}

function transformPoint(matrix: DOMMatrix, x: number, y: number): Point2D {
  return {
    x: matrix.a * x + matrix.c * y + matrix.e,
    y: matrix.b * x + matrix.d * y + matrix.f,
  };
}

function computeShapeGeometry(scene: MountedScene, key: string): ShapeGeometry | null {
  const rawNode = scene.nodes.get(key);
  if (!isSvgGraphicsElement(rawNode)) return null;
  const rootMatrix = scene.root.getScreenCTM();
  const nodeMatrix = rawNode.getScreenCTM();
  if (!nodeMatrix || !rootMatrix) return null;
  try {
    const box = rawNode.getBBox();
    const local = rootMatrix.inverse().multiply(nodeMatrix);
    const corners: [Point2D, Point2D, Point2D, Point2D] = [
      transformPoint(local, box.x, box.y),
      transformPoint(local, box.x + box.width, box.y),
      transformPoint(local, box.x + box.width, box.y + box.height),
      transformPoint(local, box.x, box.y + box.height),
    ];
    return { box, corners, node: rawNode };
  } catch {
    return null;
  }
}

function asElement(target: EventTarget | null): Element | null {
  return target !== null &&
    typeof target === "object" &&
    (target as { nodeType?: unknown }).nodeType === 1
    ? (target as Element)
    : null;
}

function findShapeAt(
  scene: MountedScene,
  target: EventTarget | null,
  preferGroup: boolean
): string | null {
  let key: string | null = null;
  let node: Element | null = asElement(target);
  while (node && node !== scene.root) {
    const candidate = scene.keys.get(node);
    if (candidate) {
      if (!key || (preferGroup && node.localName === "g")) {
        key = candidate;
      }
      if (!preferGroup || node.localName === "g") {
        break;
      }
    }
    node = node.parentElement;
  }
  return key;
}

function computeFitScale(size: SvgDimensions, iframe: HTMLIFrameElement): number {
  const availW = Math.max(1, iframe.clientWidth - STAGE_PADDING * 2);
  const availH = Math.max(1, iframe.clientHeight - STAGE_PADDING * 2);
  return Math.min(1, availW / size.width, availH / size.height);
}

function layoutScene(
  scene: MountedScene,
  iframe: HTMLIFrameElement,
  zoom: number | null
): number {
  const scale = zoom ?? computeFitScale(scene.size, iframe);
  scene.paper.style.width = `${Math.max(1, scene.size.width * scale)}px`;
  scene.paper.style.height = `${Math.max(1, scene.size.height * scale)}px`;
  return scale;
}

function drawOverlay(
  scene: MountedScene,
  selected: string | null,
  notes: readonly SvgNote[],
  focusedNote: string | null,
  draft: SvgRegion | null,
  readOnly: boolean
): void {
  const { doc, overlay, root } = scene;
  const layers: SVGElement[] = [];
  const matrix = root.getScreenCTM();
  const pixelWidth = matrix ? 1 / Math.max(1e-8, Math.hypot(matrix.a, matrix.b)) : 1;
  const pixelHeight = matrix ? 1 / Math.max(1e-8, Math.hypot(matrix.c, matrix.d)) : 1;

  const selectedObj = selected ? computeShapeGeometry(scene, selected) : null;
  if (selectedObj) {
    const points = selectedObj.corners.map((pt) => `${pt.x},${pt.y}`).join(" ");
    layers.push(
      createOverlaySvgEl(doc, "polygon", {
        points,
        fill: "none",
        stroke: "#3b82f6",
        "stroke-width": 1.5,
        "vector-effect": "non-scaling-stroke",
      })
    );
    if (!readOnly && selectedObj.box.width > 0 && selectedObj.box.height > 0) {
      for (const idx of [0, 1, 3] as const) {
        const pt = selectedObj.corners[idx];
        layers.push(
          createOverlaySvgEl(doc, "ellipse", {
            cx: pt.x,
            cy: pt.y,
            rx: 2.75 * pixelWidth,
            ry: 2.75 * pixelHeight,
            fill: "#ffffff",
            stroke: "#3b82f6",
            "stroke-width": 1.25,
            "vector-effect": "non-scaling-stroke",
          })
        );
      }
      const corner = selectedObj.corners[2];
      const handle = createOverlaySvgEl(doc, "ellipse", {
        cx: corner.x,
        cy: corner.y,
        rx: 5.25 * pixelWidth,
        ry: 5.25 * pixelHeight,
        fill: "#ffffff",
        stroke: "#2563eb",
        "stroke-width": 1.75,
        "vector-effect": "non-scaling-stroke",
        "data-svg-resize": "true",
      });
      handle.style.pointerEvents = "all";
      handle.style.cursor = "nwse-resize";
      layers.push(handle);
    }
  }

  for (const [idx, note] of notes.entries()) {
    const { x, y, width, height } = note.region;
    const focused = note.id === focusedNote;
    layers.push(
      createOverlaySvgEl(doc, "rect", {
        x,
        y,
        width,
        height,
        fill: "#d97706",
        "fill-opacity": focused ? 0.2 : 0.08,
        stroke: "#b45309",
        "stroke-width": focused ? 2 : 1.25,
        "vector-effect": "non-scaling-stroke",
      })
    );
    const anchorX = x + 12 * pixelWidth;
    const anchorY = y + 12 * pixelHeight;
    layers.push(
      createOverlaySvgEl(doc, "ellipse", {
        cx: anchorX,
        cy: anchorY,
        rx: 9 * pixelWidth,
        ry: 9 * pixelHeight,
        fill: focused ? "#d97706" : "#92400e",
        stroke: "none",
      })
    );
    const label = createOverlaySvgEl(doc, "text", {
      x: anchorX,
      y: anchorY,
      fill: "#ffffff",
      stroke: "none",
      "text-anchor": "middle",
      "dominant-baseline": "central",
      "font-size": `${10 * pixelHeight}px`,
      "font-weight": 650,
      "font-family": "system-ui, sans-serif",
    });
    label.textContent = String(idx + 1);
    layers.push(label);
  }

  if (draft) {
    layers.push(
      createOverlaySvgEl(doc, "rect", {
        x: draft.x,
        y: draft.y,
        width: draft.width,
        height: draft.height,
        fill: "#d97706",
        "fill-opacity": 0.16,
        stroke: "#b45309",
        "stroke-width": 1.5,
        "stroke-dasharray": "5 3",
        "vector-effect": "non-scaling-stroke",
      })
    );
  }

  overlay.replaceChildren(...layers);
}

/**
 * Mount a sanitized SVG inside a sandboxed `<iframe sandbox="allow-same-origin">`,
 * draw interactive selection / resize / annotation overlays, and attach pointer + keyboard
 * handlers. Returns a cleanup function that detaches listeners and observers.
 */
export function mountSandboxedSvg(
  iframe: HTMLIFrameElement,
  options: MountSandboxedSvgOptions
): () => void {
  const doc = iframe.contentDocument;
  const win = iframe.contentWindow;
  if (!doc?.body) {
    throw new Error("SVG canvas frame unavailable");
  }

  const preserveScroll = options.preserveScroll !== false;
  const savedScrollX = preserveScroll && win ? win.scrollX : 0;
  const savedScrollY = preserveScroll && win ? win.scrollY : 0;

  const sourceRoot: Element =
    typeof options.source === "string"
      ? parseSvgSource(options.source).root
      : "documentElement" in options.source
        ? options.source.documentElement
        : options.source;

  const index: SvgSanitizeIndex = {
    nodes: new Map<string, SVGElement>(),
    keys: new WeakMap<Element, string>(),
  };

  const displayRoot = sanitizeSvgForDisplay(sourceRoot, doc, index);
  if (!displayRoot) {
    throw new Error("Unable to mount SVG root");
  }

  const size = getSvgDimensions(sourceRoot);
  displayRoot.setAttribute("viewBox", size.viewBox.join(" "));
  // Fit the display without changing the source document's geometry or styles.
  displayRoot.style.setProperty("width", "100%", "important");
  displayRoot.style.setProperty("height", "100%", "important");

  const paper = doc.createElement("div");
  paper.className = "cy-svg-paper";
  const stage = doc.createElement("div");
  stage.className = "cy-svg-stage";

  const overlay = createOverlaySvgEl(doc, "svg", {
    class: "cy-svg-overlay",
    viewBox: size.viewBox.join(" "),
    preserveAspectRatio: sourceRoot.getAttribute("preserveAspectRatio") || "xMidYMid meet",
    "aria-hidden": "true",
  }) as unknown as SVGSVGElement;

  paper.append(displayRoot, overlay);
  stage.append(paper);
  doc.body.replaceChildren(stage);

  const scene: MountedScene = {
    ...index,
    doc,
    root: displayRoot as unknown as SVGSVGElement,
    overlay,
    paper,
    stage,
    size,
  };

  let drag: ActiveDrag | null = null;

  function redraw(regionOverride?: SvgRegion | null): void {
    const ui = options.stateRef.current;
    scene.paper.style.cursor = ui.mode === "annotate" ? "crosshair" : "default";
    const activeSelected =
      drag && drag.kind !== "area" ? drag.key : ui.selected;
    drawOverlay(
      scene,
      activeSelected,
      ui.notes,
      ui.focusedNote,
      regionOverride ?? ui.draftRegion,
      ui.readOnly
    );
  }

  function layout(): number {
    const scale = layoutScene(scene, iframe, options.stateRef.current.zoom);
    options.callbacksRef.current.onScaleChange(scale);
    return scale;
  }

  function update(): void {
    layout();
    redraw();
  }

  function restoreDragTransform(gesture: ActiveDrag): void {
    if (gesture.kind !== "area") {
      if (gesture.base === null) {
        gesture.node.removeAttribute("transform");
      } else {
        gesture.node.setAttribute("transform", gesture.base);
      }
    }
  }

  function onPointerDown(event: PointerEvent): void {
    if (event.button !== 0 || drag) return;
    const ui = options.stateRef.current;
    if (ui.blocked) return;
    const screen = scene.root.getScreenCTM();
    if (!screen) return;

    const pixel: [number, number] = [event.clientX, event.clientY];
    if (ui.mode === "annotate") {
      const inverse = screen.inverse();
      const origin = transformPoint(inverse, event.clientX, event.clientY);
      drag = {
        kind: "area",
        inverse,
        origin,
        pixel,
        pointer: event.pointerId,
      };
    } else {
      const targetEl = asElement(event.target);
      const isResize = targetEl?.getAttribute("data-svg-resize") === "true";
      const key = isResize ? ui.selected : findShapeAt(scene, targetEl, event.altKey);
      options.callbacksRef.current.onSelect(key);
      if (!key || ui.readOnly) return;
      const obj = computeShapeGeometry(scene, key);
      if (!obj) return;

      const parentEl = obj.node.parentElement;
      const matrix = isResize
        ? obj.node.getScreenCTM()
        : isSvgGraphicsElement(parentEl)
          ? parentEl.getScreenCTM()
          : scene.root.getScreenCTM();
      if (!matrix) return;

      const inverse = matrix.inverse();
      drag = {
        kind: isResize ? "resize" : "move",
        key,
        node: obj.node,
        box: obj.box,
        inverse,
        origin: transformPoint(inverse, event.clientX, event.clientY),
        pixel,
        base: obj.node.getAttribute("transform"),
        pointer: event.pointerId,
      };
    }

    options.callbacksRef.current.onInteractChange(true);
    event.preventDefault();
    try {
      paper.setPointerCapture(event.pointerId);
    } catch {
      // ignore if capture is unavailable
    }
  }

  function onPointerMove(event: PointerEvent): void {
    if (!drag || event.pointerId !== drag.pointer) return;
    const end = transformPoint(drag.inverse, event.clientX, event.clientY);

    if (drag.kind === "area") {
      const [left, top, width, height] = scene.size.viewBox;
      const x1 = clamp(drag.origin.x, left, left + width);
      const y1 = clamp(drag.origin.y, top, top + height);
      const x2 = clamp(end.x, left, left + width);
      const y2 = clamp(end.y, top, top + height);
      drag.region = {
        x: rounded(Math.min(x1, x2)),
        y: rounded(Math.min(y1, y2)),
        width: rounded(Math.abs(x2 - x1)),
        height: rounded(Math.abs(y2 - y1)),
      };
      redraw(drag.region);
      return;
    }

    const dx = rounded(end.x - drag.origin.x);
    const dy = rounded(end.y - drag.origin.y);
    if (drag.kind === "move") {
      drag.transform = [`translate(${dx} ${dy})`, drag.base].filter(Boolean).join(" ");
    } else {
      const { x, y, width, height } = drag.box;
      const sx = clamp(1 + dx / Math.max(1e-6, width), 0.02, 100);
      const sy = event.shiftKey ? sx : clamp(1 + dy / Math.max(1e-6, height), 0.02, 100);
      drag.transform = [
        drag.base,
        `translate(${x} ${y}) scale(${rounded(sx)} ${rounded(sy)}) translate(${-x} ${-y})`,
      ]
        .filter(Boolean)
        .join(" ");
    }
    drag.node.setAttribute("transform", drag.transform);
    redraw();
  }

  function onPointerFinish(event: PointerEvent): void {
    if (!drag || event.pointerId !== drag.pointer) return;
    const committed = event.type === "pointerup";
    if (committed) {
      onPointerMove(event);
    }
    const gesture = drag;
    drag = null;
    options.callbacksRef.current.onInteractChange(false);

    const distance = Math.hypot(
      event.clientX - gesture.pixel[0],
      event.clientY - gesture.pixel[1]
    );
    if (committed && distance > 3) {
      if (gesture.kind === "area") {
        if (gesture.region && gesture.region.width > 0 && gesture.region.height > 0) {
          options.callbacksRef.current.onAnnotate(gesture.region, scene.size.viewBox);
        }
      } else if (gesture.transform) {
        options.callbacksRef.current.onTransform(gesture.key, gesture.transform);
      }
    }

    restoreDragTransform(gesture);
    redraw();
  }

  function onKeyDown(event: KeyboardEvent): void {
    options.callbacksRef.current.onShortcut(event);
  }

  paper.addEventListener("pointerdown", onPointerDown);
  paper.addEventListener("pointermove", onPointerMove);
  paper.addEventListener("pointerup", onPointerFinish);
  paper.addEventListener("pointercancel", onPointerFinish);
  paper.addEventListener("lostpointercapture", onPointerFinish);
  doc.addEventListener("keydown", onKeyDown);

  const resizeObserver = new ResizeObserver(update);
  resizeObserver.observe(iframe);

  const controller: SvgCanvasController = { layout, redraw, update };
  options.onReady?.(controller);
  update();

  if (win) {
    win.scrollTo(savedScrollX, savedScrollY);
  }

  return () => {
    resizeObserver.disconnect();
    if (drag) {
      restoreDragTransform(drag);
      drag = null;
      options.callbacksRef.current.onInteractChange(false);
    }
    paper.removeEventListener("pointerdown", onPointerDown);
    paper.removeEventListener("pointermove", onPointerMove);
    paper.removeEventListener("pointerup", onPointerFinish);
    paper.removeEventListener("pointercancel", onPointerFinish);
    paper.removeEventListener("lostpointercapture", onPointerFinish);
    doc.removeEventListener("keydown", onKeyDown);
  };
}
