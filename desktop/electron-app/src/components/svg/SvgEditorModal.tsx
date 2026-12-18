import React, {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type {
  MediaPreview,
  SvgDocumentData,
  SvgDocumentRef,
  SvgReadResponse,
  SvgSaveResponse,
} from "../../types/protocol";
import { useI18n } from "../../i18n";
import { apiRequest, desktopBridge, hasDesktopBridge, makeRequestId } from "../../lib/ipc";
import { v1Api } from "../../lib/v1Client";
import { deliverChatInput, planChatDelivery } from "../../lib/chatDelivery";
import { cn } from "../../lib/format";
import {
  IconAlert,
  IconCheck,
  IconChevronDown,
  IconCrosshair,
  IconExternalLink,
  IconPlus,
  IconPointer,
  IconRedo,
  IconSend,
  IconSvgFile,
  IconTrash,
  IconUndo,
  IconX,
  IconZoomIn,
  IconZoomOut,
} from "../Icons";
import {
  CANVAS_SRC_DOC,
  MAX_HISTORY,
  MAX_HISTORY_BYTES,
  SHAPE_FIELDS,
  STYLE_FIELDS,
  TAG_LABEL_KEYS,
  addBasicShape,
  applyShapeProperty,
  deleteShape,
  formatAnnotationMessage,
  mountSandboxedSvg,
  parseSvgSource,
  readShapeInfoFromDoc,
  type SvgBasicShapeKind,
  type SvgCanvasController,
  type SvgCanvasState,
  type SvgEditCallbacks,
  type SvgNote,
  type SvgRegion,
  type SvgToolMode,
} from "./svgCanvasEngine";
import "../../styles/svg-editor.css";

export interface SvgEditorModalProps {
  document: SvgDocumentRef | null;
  onClose: () => void;
  onToast: (msg: string, tone?: "info" | "done" | "error") => void;
  onAnnotationSent?: (chatId: string) => void;
}

interface HistoryFrame {
  text: string;
  selected: string | null;
}

interface EditorSourceState {
  disk: SvgDocumentData | null;
  text: string;
  external: SvgDocumentData | null;
  selected: string | null;
  undo: HistoryFrame[];
  redo: HistoryFrame[];
}

interface RegionDraft {
  region: SvgRegion;
  viewBox: [number, number, number, number];
  revision: string;
}

const EMPTY_SOURCE: EditorSourceState = {
  disk: null,
  text: "",
  external: null,
  selected: null,
  undo: [],
  redo: [],
};

const BASIC_SHAPES: ReadonlyArray<{ kind: SvgBasicShapeKind; labelKey: string }> = [
  { kind: "rect", labelKey: "svg.shapeRect" },
  { kind: "circle", labelKey: "svg.shapeCircle" },
  { kind: "line", labelKey: "svg.shapeLine" },
  { kind: "text", labelKey: "svg.shapeText" },
];

function createInitialSource(disk: SvgDocumentData): EditorSourceState {
  return {
    ...EMPTY_SOURCE,
    disk,
    text: disk.text,
  };
}

function isSourceDirty(state: EditorSourceState): boolean {
  return Boolean(state.disk) && state.text !== state.disk!.text;
}

function snapshotFrame(state: EditorSourceState): HistoryFrame {
  return { text: state.text, selected: state.selected };
}

function pushHistory(history: HistoryFrame[], entry: HistoryFrame): HistoryFrame[] {
  const next = [...history.slice(-(MAX_HISTORY - 1)), entry];
  let totalBytes = 0;
  for (let i = next.length - 1; i >= 0; i -= 1) {
    totalBytes += next[i].text.length;
    if (totalBytes > MAX_HISTORY_BYTES && i < next.length - 1) {
      return next.slice(i + 1);
    }
  }
  return next;
}

function makeNotesStorageKey(sessionId: string, path: string): string {
  return "subwake:svg-notes:" + JSON.stringify([sessionId, path]);
}

function loadStoredNotes(storageKey: string): SvgNote[] {
  try {
    const raw = JSON.parse(localStorage.getItem(storageKey) || "[]") as unknown;
    if (!Array.isArray(raw)) return [];
    return raw.filter((item): item is SvgNote => {
      if (!item || typeof item !== "object") return false;
      const candidate = item as Partial<SvgNote>;
      return (
        typeof candidate.id === "string" &&
        candidate.id.length > 0 &&
        typeof candidate.text === "string" &&
        Array.isArray(candidate.viewBox) &&
        candidate.viewBox.length === 4 &&
        candidate.viewBox.every((n) => typeof n === "number" && Number.isFinite(n)) &&
        Boolean(candidate.region) &&
        typeof candidate.region!.x === "number" &&
        Number.isFinite(candidate.region!.x) &&
        typeof candidate.region!.y === "number" &&
        Number.isFinite(candidate.region!.y) &&
        typeof candidate.region!.width === "number" &&
        Number.isFinite(candidate.region!.width) &&
        typeof candidate.region!.height === "number" &&
        Number.isFinite(candidate.region!.height)
      );
    });
  } catch {
    return [];
  }
}

function normalizeHexColor(value: string): string | null {
  const trimmed = value.trim();
  if (/^#[0-9a-f]{6}(?:[0-9a-f]{2})?$/i.test(trimmed)) return trimmed.slice(0, 7).toLowerCase();
  const short = /^#([0-9a-f])([0-9a-f])([0-9a-f])[0-9a-f]?$/i.exec(trimmed);
  if (short) {
    return `#${short[1]}${short[1]}${short[2]}${short[2]}${short[3]}${short[3]}`.toLowerCase();
  }
  // CSSOM serializes the inline style set by the editor as rgb()/rgba(),
  // even when the user chose a hex color. Native color inputs need #rrggbb.
  const rgb = /^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})(?:\s*,\s*[\d.]+)?\s*\)$/i.exec(trimmed);
  if (rgb) {
    const bytes = rgb.slice(1).map(Number);
    if (bytes.every(v => v <= 255)) return "#" + bytes.map(v => v.toString(16).padStart(2, "0")).join("");
  }
  return null;
}

function formatCoord(value: number): string {
  return String(Math.round(value * 100) / 100);
}

function isAbortError(error: unknown): boolean {
  if (!error) return false;
  if (error instanceof DOMException && error.name === "AbortError") return true;
  if (error instanceof Error) {
    return error.name === "AbortError" || /aborted/i.test(error.message);
  }
  return false;
}

function ShapeMenuGlyph({ kind }: { kind: SvgBasicShapeKind }) {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {kind === "rect" && <rect x="2.5" y="3.5" width="11" height="9" rx="2" />}
      {kind === "circle" && <circle cx="8" cy="8" r="5" />}
      {kind === "line" && <path d="M3 13 13 3" />}
      {kind === "text" && <path d="M3.5 4h9M8 4v8.5M6 12.5h4" />}
    </svg>
  );
}

interface PropertyFieldProps {
  label: string;
  value: string;
  disabled: boolean;
  isColor?: boolean;
  mono?: boolean;
  onCommit: (nextValue: string) => void;
  onColorChange?: (nextValue: string) => void;
  onColorEnd?: () => void;
}

function PropertyField({
  label,
  value,
  disabled,
  isColor,
  mono,
  onCommit,
  onColorChange,
  onColorEnd,
}: PropertyFieldProps) {
  const [colorDraft, setColorDraft] = useState<string | null>(null);
  const colorTimerRef = useRef<number | null>(null);
  const pendingColorRef = useRef<string | null>(null);
  const valueRef = useRef(value);
  valueRef.current = value;
  const onColorChangeRef = useRef(onColorChange);
  onColorChangeRef.current = onColorChange;
  const onCommitRef = useRef(onCommit);
  onCommitRef.current = onCommit;

  useEffect(() => {
    return () => {
      if (colorTimerRef.current !== null) {
        window.clearTimeout(colorTimerRef.current);
        colorTimerRef.current = null;
      }
    };
  }, []);

  const flushColor = useCallback(() => {
    if (colorTimerRef.current !== null) {
      window.clearTimeout(colorTimerRef.current);
      colorTimerRef.current = null;
    }
    const latest = pendingColorRef.current;
    pendingColorRef.current = null;
    setColorDraft(null);
    if (latest !== null && latest !== valueRef.current) {
      if (onColorChangeRef.current) {
        onColorChangeRef.current(latest);
      } else {
        onCommitRef.current(latest);
      }
    }
  }, []);

  const handleColorInput = useCallback((nextColor: string) => {
    pendingColorRef.current = nextColor;
    setColorDraft(nextColor);
    if (colorTimerRef.current === null) {
      colorTimerRef.current = window.setTimeout(() => {
        colorTimerRef.current = null;
        const latest = pendingColorRef.current;
        pendingColorRef.current = null;
        setColorDraft(null);
        if (latest !== null && latest !== valueRef.current) {
          if (onColorChangeRef.current) {
            onColorChangeRef.current(latest);
          } else {
            onCommitRef.current(latest);
          }
        }
      }, 180);
    }
  }, []);

  const displayedValue = colorDraft ?? value;
  const hexValue = isColor ? normalizeHexColor(displayedValue) : null;
  const trimmed = displayedValue.trim().toLowerCase();
  const isTransparent = isColor && (!trimmed || trimmed === "none" || trimmed === "transparent");

  return (
    <label className="cy-svg-field">
      <span className="cy-svg-field-label">{label}</span>
      <span className="cy-svg-field-control">
        {isColor && (
          <span
            className={cn("cy-svg-swatch", isTransparent && "is-none")}
            style={
              !isTransparent && trimmed
                ? ({ "--swatch-color": displayedValue } as React.CSSProperties)
                : undefined
            }
          >
            <input
              type="color"
              className="cy-svg-swatch-input"
              disabled={disabled}
              value={hexValue ?? "#000000"}
              title={label}
              aria-label={label}
              onChange={(event) => handleColorInput(event.target.value)}
              onBlur={() => {
                flushColor();
                onColorEnd?.();
              }}
            />
          </span>
        )}
        <input
          key={value}
          type="text"
          className={cn("cy-svg-input", mono && "cy-mono")}
          defaultValue={value}
          disabled={disabled}
          onBlur={(event) => {
            if (event.target.value !== value) {
              onCommit(event.target.value);
            }
          }}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing || event.keyCode === 229) return;
            if (event.key === "Enter") {
              event.preventDefault();
              event.currentTarget.blur();
            } else if (event.key === "Escape") {
              event.preventDefault();
              event.stopPropagation();
              event.nativeEvent.stopImmediatePropagation();
              event.currentTarget.value = value;
              event.currentTarget.blur();
            }
          }}
        />
      </span>
    </label>
  );
}

function documentIdentity(doc: SvgDocumentRef): string {
  if ("file_id" in doc) {
    return `v1:${doc.file_id}`;
  }
  return "message_id" in doc
    ? `msg:${doc.session_id}:${doc.message_id}:${doc.index}`
    : `art:${doc.session_id}:${doc.path}`;
}

export function SvgEditorModal({
  document,
  onClose,
  onToast,
  onAnnotationSent,
}: SvgEditorModalProps) {
  if (!document) return null;
  return (
    <SvgEditorStudio
      key={documentIdentity(document)}
      document={document}
      onClose={onClose}
      onToast={onToast}
      onAnnotationSent={onAnnotationSent}
    />
  );
}

interface SvgEditorStudioProps {
  document: SvgDocumentRef;
  onClose: () => void;
  onToast: (msg: string, tone?: "info" | "done" | "error") => void;
  onAnnotationSent?: (chatId: string) => void;
}

function SvgEditorStudio({
  document: docRef,
  onClose,
  onToast,
  onAnnotationSent,
}: SvgEditorStudioProps) {
  const { t } = useI18n();

  const modalRef = useRef<HTMLDivElement | null>(null);
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const addMenuRef = useRef<HTMLDivElement | null>(null);
  const controllerRef = useRef<SvgCanvasController | null>(null);
  const observedRef = useRef<string | null>(null);
  const resolvedFileIdRef = useRef<string | null>(
    "file_id" in docRef ? docRef.file_id : null
  );
  const incomingRef = useRef(0);
  const savingRef = useRef(false);
  const interactingRef = useRef(false);
  const storedNotesRef = useRef<SvgNote[]>([]);
  const mountedRef = useRef(true);
  const coalesceRef = useRef<{ key: string; at: number } | null>(null);

  const [source, setSource] = useState<EditorSourceState>(EMPTY_SOURCE);
  const [frameReady, setFrameReady] = useState(false);
  const [mode, setMode] = useState<SvgToolMode>("select");
  const [zoom, setZoom] = useState<number | null>(null);
  const [scale, setScale] = useState(1);
  const [documentReadOnly, setDocumentReadOnly] = useState<boolean | null>(null);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState("");
  const [fileError, setFileError] = useState("");
  const [canvasError, setCanvasError] = useState("");
  const [retryClose, setRetryClose] = useState(false);
  const [addMenuOpen, setAddMenuOpen] = useState(false);
  const [notes, setNotes] = useState<SvgNote[]>([]);
  const [focusedNote, setFocusedNote] = useState<string | null>(null);
  const [regionDraft, setRegionDraft] = useState<RegionDraft | null>(null);
  const [noteText, setNoteText] = useState("");
  const [sendingNoteId, setSendingNoteId] = useState<string | null>(null);
  const sendingRef = useRef(false);

  const selected = source.selected;
  const dirty = isSourceDirty(source);
  const filePath =
    source.disk?.path ||
    ("path" in docRef
      ? docRef.path
      : "workspace_path" in docRef
        ? docRef.workspace_path || ""
        : "");
  const notesScopeId =
    docRef.session_id || ("file_id" in docRef ? docRef.file_id : "v1");
  const notesTargetKey =
    source.disk?.path ||
    ("file_id" in docRef ? docRef.file_id : "path" in docRef ? docRef.path : "");
  const notesStorageKey = notesTargetKey
    ? makeNotesStorageKey(notesScopeId, notesTargetKey)
    : null;
  const readOnly = documentReadOnly !== false || saving;

  const { parsed, parseError } = useMemo(() => {
    if (!source.text) return { parsed: null, parseError: "" };
    try {
      return { parsed: parseSvgSource(source.text), parseError: "" };
    } catch (err) {
      return {
        parsed: null,
        parseError: err instanceof Error ? err.message : String(err),
      };
    }
  }, [source.text]);

  const shapeInfo = useMemo(() => {
    if (!parsed || !selected) return null;
    return readShapeInfoFromDoc(parsed.doc, selected);
  }, [parsed, selected]);

  const activeNote = useMemo(
    () => notes.find((item) => item.id === focusedNote) ?? null,
    [notes, focusedNote]
  );

  // Lifecycle & focus management
  useEffect(() => {
    mountedRef.current = true;
    const prevFocus = window.document.activeElement as HTMLElement | null;
    modalRef.current?.focus();
    return () => {
      mountedRef.current = false;
      prevFocus?.focus?.();
    };
  }, []);

  // Close Add Shape popover on outside click
  useEffect(() => {
    if (!addMenuOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!addMenuRef.current?.contains(event.target as Node)) {
        setAddMenuOpen(false);
      }
    };
    window.addEventListener("pointerdown", onPointerDown);
    return () => window.removeEventListener("pointerdown", onPointerDown);
  }, [addMenuOpen]);

  // Load persisted region notes for this (session, path)
  useEffect(() => {
    if (!notesStorageKey) return;
    const loaded = loadStoredNotes(notesStorageKey);
    storedNotesRef.current = loaded;
    setNotes(loaded);
    setFocusedNote(null);
    setRegionDraft(null);
  }, [notesStorageKey]);

  const updateNotes = useCallback(
    (updater: (current: SvgNote[]) => SvgNote[]) => {
      const next = updater(storedNotesRef.current);
      storedNotesRef.current = next;
      setNotes(next);
      if (!notesStorageKey) return;
      try {
        localStorage.setItem(notesStorageKey, JSON.stringify(next));
      } catch {
        setNotice(t("svg.storageFallback"));
      }
    },
    [notesStorageKey, t]
  );

  // Follow live workspace files only. A successful read of a frozen
  // attachment is final and must not keep polling its blob on disk.
  useEffect(() => {
    let active = true;
    let frozen = false;
    let timerId: number | undefined;
    let controller: AbortController | null = null;

    const isEditingField = (): boolean =>
      interactingRef.current ||
      Boolean(window.document.activeElement?.closest(".cy-svg-field"));

    async function poll() {
      const requestToken = incomingRef.current;
      let nextController: AbortController | null = null;
      try {
        if (savingRef.current || isEditingField()) return;
        controller?.abort();
        nextController = new AbortController();
        controller = nextController;

        // Resolve workspace file path to a v1 file_id when running against Rust v1 backend
        if (
          !resolvedFileIdRef.current &&
          "path" in docRef &&
          hasDesktopBridge() &&
          Boolean(window.subwake?.v1Request)
        ) {
          const registered = await v1Api.registerWorkspaceFile(
            docRef.session_id,
            docRef.path
          );
          if (!active || nextController.signal.aborted) return;
          resolvedFileIdRef.current = registered.id;
        }

        const activeFileId = resolvedFileIdRef.current;
        const next: SvgReadResponse = activeFileId
          ? ((await v1Api.readSvg(
              activeFileId,
              observedRef.current || undefined
            )) as SvgReadResponse)
          : await apiRequest<SvgReadResponse>(
              "/api/coordinator/svg/read",
              {
                document: docRef,
                revision: observedRef.current,
              },
              { signal: nextController.signal }
            );
        if (
          !active ||
          nextController.signal.aborted ||
          requestToken !== incomingRef.current ||
          isEditingField()
        ) {
          return;
        }
        // Older backends only identify a live workspace document by its path entry point.
        setDocumentReadOnly(next.read_only ?? !("path" in docRef));
        if (!next.unchanged) {
          const docData: SvgDocumentData = {
            path: next.path,
            name:
              next.name ||
              ("name" in docRef && docRef.name ? docRef.name : next.path),
            revision: next.revision,
            text: next.text,
          };
          parseSvgSource(docData.text);
          frozen = Boolean(next.read_only && "file_id" in docRef && !docRef.workspace_path);
          observedRef.current = docData.revision;
          setSource((previous) => {
            if (previous.disk?.revision === docData.revision) {
              return { ...previous, external: null };
            }
            if (isSourceDirty(previous)) {
              return { ...previous, external: docData };
            }
            return createInitialSource(docData);
          });
        }
        setFileError("");
      } catch (err) {
        if (
          active &&
          !nextController?.signal.aborted &&
          !isAbortError(err) &&
          requestToken === incomingRef.current
        ) {
          setFileError(err instanceof Error ? err.message : String(err));
        }
      } finally {
        if (active && !frozen) {
          timerId = window.setTimeout(poll, 800);
        }
      }
    }

    void poll();
    return () => {
      active = false;
      if (timerId !== undefined) window.clearTimeout(timerId);
      controller?.abort();
      controller = null;
    };
  }, [docRef]);

  const sourceTextRef = useRef(source.text);
  sourceTextRef.current = source.text;

  // Core edit helper with bounded undo/redo history & optional continuous-edit coalescing
  const commitEdit = useCallback(
    (
      mutate: (currentText: string) => { text: string; selected: string | null },
      options?: { coalesceKey?: string }
    ) => {
      if (documentReadOnly !== false || savingRef.current) return;
      const baseText = sourceTextRef.current;
      if (!baseText) return;
      try {
        const result = mutate(baseText);
        if (result.text === baseText) return;
        const now = Date.now();
        const coalesceKey = options?.coalesceKey;
        const shouldCoalesce = Boolean(
          coalesceKey &&
            coalesceRef.current &&
            coalesceRef.current.key === coalesceKey &&
            now - coalesceRef.current.at <= 1500
        );
        if (coalesceKey) {
          coalesceRef.current = { key: coalesceKey, at: now };
        } else {
          coalesceRef.current = null;
        }
        setSource((current) =>
          current.text !== baseText
            ? current
            : {
                ...current,
                text: result.text,
                selected: result.selected,
                undo:
                  shouldCoalesce && current.undo.length > 0
                    ? current.undo
                    : pushHistory(current.undo, snapshotFrame(current)),
                redo: [],
              }
        );
        setNotice("");
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        setNotice(msg);
      }
    },
    [documentReadOnly]
  );

  const handleSelectShape = useCallback((pathIndex: string | null) => {
    coalesceRef.current = null;
    setAddMenuOpen(false);
    setSource((current) =>
      current.selected === pathIndex ? current : { ...current, selected: pathIndex }
    );
    setFocusedNote(null);
  }, []);

  const handlePropertyCommit = useCallback(
    (pathIndex: string, field: string, value: string) => {
      commitEdit((currentText) => ({
        text: applyShapeProperty(currentText, pathIndex, field, value),
        selected: pathIndex,
      }));
    },
    [commitEdit]
  );

  const handleColorCommit = useCallback(
    (pathIndex: string, field: string, value: string) => {
      commitEdit(
        (currentText) => ({
          text: applyShapeProperty(currentText, pathIndex, field, value),
          selected: pathIndex,
        }),
        { coalesceKey: `color:${pathIndex}:${field}` }
      );
    },
    [commitEdit]
  );

  const handleColorEnd = useCallback(() => {
    coalesceRef.current = null;
  }, []);

  const handleAddShape = useCallback(
    (kind: SvgBasicShapeKind) => {
      setAddMenuOpen(false);
      const defaultLabel = t("svg.defaultTextContent");
      commitEdit((currentText) => {
        const { text, selectedPath } = addBasicShape(currentText, kind, defaultLabel);
        return { text, selected: selectedPath };
      });
      setMode("select");
      setFocusedNote(null);
      setRegionDraft(null);
    },
    [commitEdit, t]
  );

  const handleDeleteShape = useCallback(() => {
    if (!selected || savingRef.current) return;
    const targetPath = selected;
    commitEdit((currentText) => ({
      text: deleteShape(currentText, targetPath),
      selected: null,
    }));
  }, [commitEdit, selected]);

  const handleStepHistory = useCallback((direction: "undo" | "redo") => {
    if (documentReadOnly !== false || savingRef.current) return;
    coalesceRef.current = null;
    const opposite = direction === "undo" ? "redo" : "undo";
    setSource((current) => {
      const stack = current[direction];
      if (!stack.length) return current;
      const target = stack[stack.length - 1];
      return {
        ...current,
        text: target.text,
        selected: target.selected,
        [direction]: stack.slice(0, -1),
        [opposite]: pushHistory(current[opposite], snapshotFrame(current)),
      };
    });
  }, [documentReadOnly]);

  const handleSave = useCallback(
    async (closeAfter = false) => {
      if (!dirty || readOnly || source.external || savingRef.current || !source.disk) return;
      coalesceRef.current = null;
      savingRef.current = true;
      setSaving(true);
      incomingRef.current += 1;
      try {
        const activeFileId = resolvedFileIdRef.current;
        const result: SvgSaveResponse = activeFileId
          ? ((await v1Api.saveSvg(
              activeFileId,
              source.disk.revision,
              source.text
            )) as SvgSaveResponse)
          : await apiRequest<SvgSaveResponse>("/api/coordinator/svg/save", {
              document: docRef,
              revision: source.disk.revision,
              text: source.text,
            });
        if (!mountedRef.current) return;
        if ("conflict" in result && result.conflict) {
          parseSvgSource(result.document.text);
          observedRef.current = result.document.revision;
          setSource((current) => ({ ...current, external: result.document }));
          return;
        }
        const savedDoc = result as SvgDocumentData;
        observedRef.current = savedDoc.revision;
        setSource((current) => ({
          ...current,
          disk: savedDoc,
          text: savedDoc.text,
          external: null,
        }));
        setFileError("");
        setNotice(t("svg.saved"));
        onToast(t("svg.saved"), "done");
        if (closeAfter) {
          onClose();
        }
      } catch (err) {
        if (mountedRef.current) {
          const msg = err instanceof Error ? err.message : String(err);
          setNotice(msg);
          onToast(msg, "error");
        }
      } finally {
        incomingRef.current += 1;
        savingRef.current = false;
        if (mountedRef.current) {
          setSaving(false);
        }
      }
    },
    [readOnly, dirty, docRef, onClose, onToast, source.disk, source.external, source.text, t]
  );

  const saveCopy = async () => {
    if (!source.disk || !parsed || savingRef.current) return;
    savingRef.current = true;
    setSaving(true);
    try {
      const result = await desktopBridge.saveSvgCopy(source.disk.name, source.text);
      if (result.error) {
        onToast(t(result.error === "exists" ? "svg.copyExists" : "svg.copyExtension"), "error");
      } else if (result.path) {
        onToast(t("svg.copySaved", { path: result.path }), "done");
      }
    } catch (error) {
      onToast(error instanceof Error ? error.message : String(error), "error");
    } finally {
      savingRef.current = false;
      if (mountedRef.current) setSaving(false);
    }
  };

  const handleClose = useCallback(() => {
    if (savingRef.current || sendingRef.current) return;
    if (dirty) {
      setRetryClose(true);
    } else {
      onClose();
    }
  }, [dirty, onClose]);

  const handleChooseMode = useCallback(
    (nextMode: SvgToolMode) => {
      setMode(nextMode);
      setFocusedNote(null);
      if (nextMode === "annotate") {
        handleSelectShape(null);
      }
    },
    [handleSelectShape]
  );

  const handleAnnotateRegion = useCallback(
    (region: SvgRegion, viewBox: [number, number, number, number]) => {
      if (!source.disk) return;
      setRegionDraft({
        region,
        viewBox,
        revision: source.disk.revision,
      });
      setFocusedNote(null);
      setNoteText("");
    },
    [source.disk]
  );

  const handleSaveNote = useCallback(
    (event?: React.FormEvent) => {
      event?.preventDefault();
      const trimmed = noteText.trim();
      if (!trimmed || !regionDraft || !notesStorageKey) return;
      const created: SvgNote = {
        id: makeRequestId(),
        text: trimmed,
        region: regionDraft.region,
        viewBox: regionDraft.viewBox,
        revision: regionDraft.revision,
        sent: false,
      };
      updateNotes((current) => [...current, created]);
      setFocusedNote(created.id);
      setRegionDraft(null);
      setNoteText("");
    },
    [noteText, notesStorageKey, regionDraft, updateNotes]
  );

  const handleSendNote = useCallback(
    async (note: SvgNote) => {
      if (
        dirty ||
        source.external ||
        fileError ||
        sendingRef.current ||
        note.sent ||
        !source.disk
      ) {
        return;
      }
      sendingRef.current = true;
      setSendingNoteId(note.id);
      setNotice("");
      try {
        const fileId = resolvedFileIdRef.current;
        if (fileId) {
          const file = await v1Api.getFileMeta(fileId);
          const chatId = file.chat_id;
          if (!chatId || (docRef.session_id && docRef.session_id !== chatId)) {
            throw new Error(t("svg.ownerMismatch"));
          }
          const requestId = "svg-" + note.id;
          const delivery = note.delivery ?? await planChatDelivery(chatId, requestId);
          if (delivery.chatId !== chatId || delivery.requestId !== requestId) {
            throw new Error(t("svg.ownerMismatch"));
          }
          if (!note.delivery) {
            updateNotes((current) => current.map((entry) => entry.id === note.id ? { ...entry, delivery } : entry));
          }
          // A workspace registration can predate an edit. Refer to the live
          // relative path in that case, and attach immutable snapshots by ID.
          const workspace = !file.run_id && file.workspace_path;
          const payload = formatAnnotationMessage(workspace || file.name, file.name, source.disk.revision, note);
          await deliverChatInput(delivery, { text: payload.text, files: workspace ? [] : [fileId] });
          onAnnotationSent?.(chatId);
        } else {
          const payload = formatAnnotationMessage(source.disk.path, source.disk.name, source.disk.revision, note);
          await apiRequest("/api/coordinator/message", {
            session_id: docRef.session_id,
            id: note.id,
            ...payload,
          });
        }
        if (!mountedRef.current) return;
        updateNotes((current) =>
          current.map((entry) => (entry.id === note.id ? { ...entry, sent: true } : entry))
        );
        setNotice(t("svg.noteSentToast"));
        onToast(t("svg.noteSentToast"), "done");
      } catch (err) {
        if (mountedRef.current) {
          const msg = err instanceof Error ? err.message : String(err);
          setNotice(msg);
          onToast(msg, "error");
        }
      } finally {
        sendingRef.current = false;
        if (mountedRef.current) {
          setSendingNoteId(null);
        }
      }
    },
    [
      dirty,
      docRef.session_id,
      fileError,
      onAnnotationSent,
      onToast,
      source.disk,
      source.external,
      t,
      updateNotes,
    ]
  );

  const handleOpenExternal = useCallback(async () => {
    try {
      if (resolvedFileIdRef.current) {
        await v1Api.openFile(resolvedFileIdRef.current, false);
      } else if ("file_id" in docRef) {
        await v1Api.openFile(docRef.file_id, false);
      } else if ("message_id" in docRef) {
        const res = await apiRequest<MediaPreview>("/api/coordinator/open", docRef);
        if (!res?.opened && res?.path && hasDesktopBridge()) {
          await desktopBridge.openPathSafe(res.path);
        }
      } else {
        const targetPath = source.disk?.path || docRef.path;
        if (hasDesktopBridge() && targetPath) {
          await desktopBridge.openPathSafe(targetPath);
        } else {
          await apiRequest(
            `/api/coordinator/artifact?session=${encodeURIComponent(docRef.session_id)}&path=${encodeURIComponent(docRef.path)}`
          );
        }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setNotice(msg);
      onToast(msg, "error");
    }
  }, [docRef, onToast, source.disk?.path]);

  const handleZoomOut = useCallback(() => {
    setZoom(Math.max(0.05, scale / 1.25));
  }, [scale]);

  const handleZoomIn = useCallback(() => {
    setZoom(Math.min(8, scale * 1.25));
  }, [scale]);

  const handleZoomFit = useCallback(() => {
    setZoom(null);
  }, []);

  // Text and swatch fields commit on blur. Save the resulting source in the
  // next render, including when that field is the only unsaved change.
  const [saveAfterBlur, setSaveAfterBlur] = useState(false);
  useLayoutEffect(() => {
    if (!saveAfterBlur) return;
    setSaveAfterBlur(false);
    void handleSave();
  }, [saveAfterBlur, handleSave]);

  const handleShortcut = useCallback(
    (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
      const targetEl = event.target as HTMLElement | null;
      const typing =
        /^(INPUT|TEXTAREA|SELECT)$/.test(targetEl?.tagName || "") ||
        Boolean(targetEl?.isContentEditable);
      const mod = event.ctrlKey || event.metaKey;
      const lowerKey = event.key.toLowerCase();

      if (mod && lowerKey === "s") {
        event.preventDefault();
        if (event.repeat) return;
        if (targetEl?.closest(".cy-svg-field")) {
          targetEl.blur();
          setSaveAfterBlur(true);
        } else {
          void handleSave();
        }
      } else if (!typing && mod && lowerKey === "z") {
        event.preventDefault();
        handleStepHistory(event.shiftKey ? "redo" : "undo");
      } else if (!typing && mod && lowerKey === "y") {
        event.preventDefault();
        handleStepHistory("redo");
      } else if (!typing && event.key === "Delete" && selected) {
        event.preventDefault();
        handleDeleteShape();
      } else if (!typing && mod && (event.key === "=" || event.key === "+") && parsed) {
        event.preventDefault();
        handleZoomIn();
      } else if (!typing && mod && event.key === "-" && parsed) {
        event.preventDefault();
        handleZoomOut();
      } else if (!typing && mod && event.key === "0" && parsed) {
        event.preventDefault();
        handleZoomFit();
      } else if (event.key === "Escape") {
        if (addMenuOpen) {
          event.preventDefault();
          setAddMenuOpen(false);
          return;
        }
        event.preventDefault();
        handleClose();
      }
    },
    [
      addMenuOpen,
      handleClose,
      handleDeleteShape,
      handleSave,
      handleStepHistory,
      handleZoomFit,
      handleZoomIn,
      handleZoomOut,
      parsed,
      selected,
    ]
  );

  // Global keyboard shortcuts while modal is mounted
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => handleShortcut(event);
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [handleShortcut]);

  // Live refs read by the sandboxed iframe canvas engine
  const canvasStateRef = useRef<SvgCanvasState>({
    mode,
    selected,
    zoom,
    notes,
    focusedNote,
    draftRegion: regionDraft?.region ?? null,
    blocked: saving,
    readOnly,
  });
  canvasStateRef.current = {
    mode,
    selected,
    zoom,
    notes,
    focusedNote,
    draftRegion: regionDraft?.region ?? null,
    blocked: saving,
    readOnly,
  };

  const canvasCallbacksRef = useRef<SvgEditCallbacks>({
    onSelect: handleSelectShape,
    onTransform: (pathIndex, transform) =>
      handlePropertyCommit(pathIndex, "transform", transform),
    onAnnotate: handleAnnotateRegion,
    onInteractChange: (active) => {
      interactingRef.current = active;
      if (active) setAddMenuOpen(false);
    },
    onScaleChange: setScale,
    onShortcut: handleShortcut,
  });
  canvasCallbacksRef.current = {
    onSelect: handleSelectShape,
    onTransform: (pathIndex, transform) =>
      handlePropertyCommit(pathIndex, "transform", transform),
    onAnnotate: handleAnnotateRegion,
    onInteractChange: (active) => {
      interactingRef.current = active;
      if (active) setAddMenuOpen(false);
    },
    onScaleChange: setScale,
    onShortcut: handleShortcut,
  };

  // Mount sanitized SVG into sandboxed iframe whenever parsed SVG changes
  useLayoutEffect(() => {
    if (!parsed || !frameReady || !iframeRef.current) return;
    try {
      setCanvasError("");
      const cleanup = mountSandboxedSvg(iframeRef.current, {
        source: parsed.root,
        stateRef: canvasStateRef,
        callbacksRef: canvasCallbacksRef,
        preserveScroll: true,
        onReady: (ctrl) => {
          controllerRef.current = ctrl;
        },
      });
      return () => {
        cleanup();
        controllerRef.current = null;
      };
    } catch (err) {
      setCanvasError(err instanceof Error ? err.message : String(err));
      return undefined;
    }
  }, [parsed, frameReady]);

  // Fast overlay + zoom update without remounting the SVG
  useLayoutEffect(() => {
    controllerRef.current?.update();
  }, [zoom, selected, notes, focusedNote, regionDraft, mode, readOnly]);

  const showShapeInspector = Boolean(shapeInfo);
  const showAnnotateInspector =
    !showShapeInspector && (mode === "annotate" || Boolean(regionDraft) || Boolean(activeNote));
  const inspectorOpen = showShapeInspector || showAnnotateInspector;
  const effectiveCanvasError = canvasError || parseError;
  const zoomPercent = Math.round(scale * 100);

  const statusTone = fileError
    ? "error"
    : source.external || dirty
      ? "warn"
      : parsed
        ? "done"
        : "idle";

  const statusLabel = fileError
    ? t("svg.statusReadError", { error: fileError })
    : notice || (dirty ? t("svg.statusUnsaved") : parsed ? t(documentReadOnly ? "svg.readOnly" : "svg.statusFollowing") : "");

  const shapeTagLabel = shapeInfo
    ? TAG_LABEL_KEYS[shapeInfo.tag]
      ? t(TAG_LABEL_KEYS[shapeInfo.tag])
      : shapeInfo.tag
    : "";

  const geometrySpecs = shapeInfo ? SHAPE_FIELDS[shapeInfo.tag] ?? [] : [];
  const colorStyleSpecs = STYLE_FIELDS.filter((spec) => spec.isColor);
  const numericStyleSpecs = STYLE_FIELDS.filter((spec) => !spec.isColor);

  return (
    <div
      className="cy-modal-backdrop cy-svg-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) {
          handleClose();
        }
      }}
    >
      <div
        ref={modalRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-label={t("svg.defaultTitle")}
        data-subwake-svg-editor="true"
        className="cy-modal cy-modal-xl cy-svg-modal"
      >
        {/* Studio Header Toolbar */}
        <header className="cy-svg-header">
          <div className="cy-svg-file" title={filePath || undefined}>
            <span className="cy-svg-file-badge" aria-hidden="true">
              <IconSvgFile size={15} />
            </span>
            <strong className="cy-svg-filename">
              {source.disk?.name || t("svg.defaultTitle")}
            </strong>
            {dirty && (
              <span
                className="cy-svg-unsaved-dot"
                title={t("svg.unsavedDot")}
                aria-label={t("svg.unsavedDot")}
              />
            )}
          </div>

          <div className="cy-svg-toolbar" role="toolbar" aria-label={t("svg.defaultTitle")}>
            <div className="cy-svg-segmented" role="group">
              <button
                type="button"
                className={cn("cy-svg-seg-btn", mode === "select" && "is-active")}
                aria-pressed={mode === "select"}
                disabled={!parsed}
                onClick={() => handleChooseMode("select")}
              >
                <IconPointer size={13} />
                <span>{t("svg.toolSelect")}</span>
              </button>
              <button
                type="button"
                className={cn("cy-svg-seg-btn", mode === "annotate" && "is-active")}
                aria-pressed={mode === "annotate"}
                disabled={!parsed}
                onClick={() => handleChooseMode("annotate")}
              >
                <IconCrosshair size={13} />
                <span>{t("svg.toolAnnotate")}</span>
                {notes.length > 0 && (
                  <span className="cy-svg-seg-count cy-tabular">{notes.length}</span>
                )}
              </button>
            </div>

            <span className="cy-svg-divider" aria-hidden="true" />

            <div className="cy-svg-dropdown" ref={addMenuRef}>
              <button
                type="button"
                className={cn("cy-btn cy-btn-sm cy-svg-add-btn", addMenuOpen && "is-open")}
                disabled={!parsed || readOnly}
                aria-haspopup="menu"
                aria-expanded={addMenuOpen}
                onClick={() => setAddMenuOpen((open) => !open)}
              >
                <IconPlus size={13} />
                <span>{t("svg.addShape")}</span>
                <IconChevronDown size={12} />
              </button>
              {addMenuOpen && (
                <div className="cy-svg-dropdown-menu" role="menu">
                  {BASIC_SHAPES.map((item) => (
                    <button
                      key={item.kind}
                      type="button"
                      role="menuitem"
                      className="cy-svg-dropdown-item"
                      onClick={() => handleAddShape(item.kind)}
                    >
                      <ShapeMenuGlyph kind={item.kind} />
                      <span>{t(item.labelKey)}</span>
                    </button>
                  ))}
                </div>
              )}
            </div>

            <span className="cy-svg-divider" aria-hidden="true" />

            <div className="cy-svg-history-group" role="group">
              <button
                type="button"
                className="cy-icon-btn"
                disabled={!source.undo.length || readOnly}
                title={t("svg.undo")}
                aria-label={t("svg.undo")}
                onClick={() => handleStepHistory("undo")}
              >
                <IconUndo size={15} />
              </button>
              <button
                type="button"
                className="cy-icon-btn"
                disabled={!source.redo.length || readOnly}
                title={t("svg.redo")}
                aria-label={t("svg.redo")}
                onClick={() => handleStepHistory("redo")}
              >
                <IconRedo size={15} />
              </button>
            </div>
          </div>

          <div className="cy-svg-header-actions">
            {parsed && hasDesktopBridge() && window.subwake?.saveSvgCopy && (
              <button type="button" className="cy-btn cy-btn-sm cy-svg-copy" disabled={saving}
                onClick={() => void saveCopy()}>
                {t("svg.saveCopy")}
              </button>
            )}
            <button
              type="button"
              className="cy-btn cy-btn-primary cy-btn-sm"
              disabled={!dirty || readOnly || Boolean(source.external)}
              onClick={() => void handleSave(false)}
            >
              <span>{t(saving ? "svg.saving" : documentReadOnly ? "svg.readOnly" : "svg.save")}</span>
            </button>
            <button
              type="button"
              className="cy-icon-btn cy-svg-close-btn"
              disabled={sendingNoteId !== null}
              title={t("svg.closeEditor")}
              aria-label={t("svg.closeEditor")}
              onClick={handleClose}
            >
              <IconX size={16} />
            </button>
          </div>
        </header>

        {/* Conflict & Unsaved-Changes Guard Banner */}
        {(source.external || retryClose) && (
          <div className="cy-svg-banner" role="status">
            <div className="cy-svg-banner-msg">
              <IconAlert size={15} />
              <span>
                {source.external ? t("svg.externalConflict") : t("svg.unsavedPrompt")}
              </span>
            </div>
            <div className="cy-svg-banner-actions">
              {source.external && (
                <button
                  type="button"
                  className="cy-btn cy-btn-sm"
                  onClick={() => {
                    coalesceRef.current = null;
                    setSource((current) =>
                      current.external ? {
                        ...createInitialSource(current.external),
                        undo: pushHistory(current.undo, snapshotFrame(current)),
                      } : current
                    );
                    setNotice(t("svg.diskLoaded"));
                    setRetryClose(false);
                  }}
                >
                  {t("svg.loadDiskVersion")}
                </button>
              )}
              {retryClose && (
                <button
                  type="button"
                  className="cy-btn cy-btn-ghost cy-btn-sm"
                  onClick={() => setRetryClose(false)}
                >
                  {t("svg.keepEditing")}
                </button>
              )}
              {retryClose && (
                <button
                  type="button"
                  className="cy-btn cy-btn-danger cy-btn-sm"
                  disabled={saving}
                  onClick={onClose}
                >
                  {t("svg.discardAndClose")}
                </button>
              )}
              {retryClose && !source.external && (
                <button
                  type="button"
                  className="cy-btn cy-btn-primary cy-btn-sm"
                  disabled={readOnly}
                  onClick={() => void handleSave(true)}
                >
                  {t("svg.saveAndClose")}
                </button>
              )}
            </div>
          </div>
        )}

        {/* Workspace: Sandboxed Canvas + Right Inspector */}
        <div className="cy-svg-body" data-inspector={inspectorOpen ? "true" : "false"}>
          <main className="cy-svg-surface" data-mode={mode}>
            <iframe
              ref={iframeRef}
              className="cy-svg-iframe"
              srcDoc={CANVAS_SRC_DOC}
              sandbox="allow-same-origin"
              title={t("svg.defaultTitle")}
              onLoad={() => setFrameReady(true)}
            />

            {(!parsed || effectiveCanvasError) && (
              <div className="cy-svg-placeholder" role="status">
                {effectiveCanvasError || fileError ? (
                  <div className="cy-svg-placeholder-card is-error">
                    <IconAlert size={20} />
                    <p>{effectiveCanvasError || fileError}</p>
                    <button
                      type="button"
                      className="cy-btn cy-btn-sm"
                      onClick={() => void handleOpenExternal()}
                    >
                      <IconExternalLink size={13} />
                      <span>{t("svg.openExternal")}</span>
                    </button>
                  </div>
                ) : (
                  <div className="cy-svg-placeholder-card">
                    <span className="cy-waiting-dots" aria-hidden="true">
                      <span />
                      <span />
                      <span />
                    </span>
                    <span>{t("svg.defaultTitle")}</span>
                  </div>
                )}
              </div>
            )}

            {parsed && !effectiveCanvasError && !inspectorOpen && (
              <div className="cy-svg-canvas-hint" aria-hidden="true">
                {t(documentReadOnly ? "svg.readOnlyHint" : "svg.emptyCanvasHint")}
              </div>
            )}
          </main>

          {showShapeInspector && shapeInfo && (
            <aside
              className="cy-svg-inspector"
              aria-label={t("svg.inspectorShapeTitle")}
            >
              <div className="cy-svg-inspector-head">
                <div className="cy-svg-inspector-heading">
                  <strong>{shapeTagLabel}</strong>
                  {shapeInfo.id && (
                    <span className="cy-svg-id-pill cy-mono" title={`#${shapeInfo.id}`}>
                      #{shapeInfo.id}
                    </span>
                  )}
                </div>
                <button
                  type="button"
                  className="cy-btn cy-btn-danger cy-btn-sm cy-svg-del-btn"
                  disabled={readOnly}
                  title={t("svg.deleteShape")}
                  aria-label={t("svg.deleteShape")}
                  onClick={handleDeleteShape}
                >
                  <IconTrash size={12} />
                  <span>{t("svg.deleteShape")}</span>
                </button>
              </div>

              {geometrySpecs.length > 0 && (
                <section className="cy-svg-section">
                  <div className="cy-svg-grid-2">
                    {geometrySpecs.map((spec) => (
                      <PropertyField
                        key={`${shapeInfo.pathIndex}:${spec.name}`}
                        label={t(spec.labelKey)}
                        value={shapeInfo.geometry[spec.name] ?? ""}
                        disabled={readOnly}
                        mono
                        onCommit={(val) =>
                          handlePropertyCommit(shapeInfo.pathIndex, spec.name, val)
                        }
                      />
                    ))}
                  </div>
                </section>
              )}

              <section className="cy-svg-section">
                <div className="cy-svg-stack">
                  {colorStyleSpecs.map((spec) => (
                    <PropertyField
                      key={`${shapeInfo.pathIndex}:${spec.name}`}
                      label={t(spec.labelKey)}
                      value={shapeInfo.styles[spec.name] ?? ""}
                      disabled={readOnly}
                      isColor
                      mono
                      onCommit={(val) =>
                        handlePropertyCommit(shapeInfo.pathIndex, spec.name, val)
                      }
                      onColorChange={(val) =>
                        handleColorCommit(shapeInfo.pathIndex, spec.name, val)
                      }
                      onColorEnd={handleColorEnd}
                    />
                  ))}
                </div>
                <div className="cy-svg-grid-2">
                  {numericStyleSpecs.map((spec) => (
                    <PropertyField
                      key={`${shapeInfo.pathIndex}:${spec.name}`}
                      label={t(spec.labelKey)}
                      value={shapeInfo.styles[spec.name] ?? ""}
                      disabled={readOnly}
                      mono
                      onCommit={(val) =>
                        handlePropertyCommit(shapeInfo.pathIndex, spec.name, val)
                      }
                    />
                  ))}
                </div>
              </section>

              {shapeInfo.isLeafText && (
                <section className="cy-svg-section">
                  <PropertyField
                    key={`${shapeInfo.pathIndex}:textContent`}
                    label={t("svg.fieldText")}
                    value={shapeInfo.textContent}
                    disabled={readOnly}
                    onCommit={(val) =>
                      handlePropertyCommit(shapeInfo.pathIndex, "textContent", val)
                    }
                  />
                </section>
              )}
            </aside>
          )}

          {showAnnotateInspector && (
            <aside
              className="cy-svg-inspector"
              aria-label={t("svg.inspectorAnnotateTitle")}
            >
              <div className="cy-svg-inspector-head">
                <div className="cy-svg-inspector-heading">
                  <strong>{t("svg.inspectorAnnotateTitle")}</strong>
                  {notes.length > 0 && (
                    <span className="cy-pill cy-tabular" data-tone="warn">
                      {notes.length}
                    </span>
                  )}
                </div>
              </div>

              {regionDraft ? (
                <form className="cy-svg-note-form" onSubmit={handleSaveNote}>
                  <div className="cy-svg-coord-chip cy-mono">
                    {formatCoord(regionDraft.region.x)}, {formatCoord(regionDraft.region.y)} ·{" "}
                    {formatCoord(regionDraft.region.width)} ×{" "}
                    {formatCoord(regionDraft.region.height)}
                  </div>
                  <textarea
                    className="cy-textarea cy-svg-note-textarea"
                    value={noteText}
                    autoFocus
                    maxLength={4000}
                    placeholder={t("svg.annotatePlaceholder")}
                    aria-label={t("svg.inspectorAnnotateTitle")}
                    onChange={(event) => setNoteText(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                      if ((event.ctrlKey || event.metaKey) && event.key === "Enter") {
                        event.preventDefault();
                        handleSaveNote();
                      } else if (event.key === "Escape") {
                        event.preventDefault();
                        event.stopPropagation();
                        event.nativeEvent.stopImmediatePropagation();
                        setRegionDraft(null);
                      }
                    }}
                  />
                  <div className="cy-svg-note-form-actions">
                    <button
                      type="button"
                      className="cy-btn cy-btn-ghost cy-btn-sm"
                      onClick={() => setRegionDraft(null)}
                    >
                      {t("app.cancel")}
                    </button>
                    <button
                      type="submit"
                      className="cy-btn cy-btn-primary cy-btn-sm"
                      disabled={!noteText.trim()}
                    >
                      {t("svg.saveNote")}
                    </button>
                  </div>
                </form>
              ) : (
                notes.length === 0 && (
                  <p className="cy-svg-empty-note-hint">{t("svg.annotateHint")}</p>
                )
              )}

              {notes.length > 0 && (
                <ul className="cy-svg-note-list">
                  {notes.map((note, index) => {
                    const isFocused = note.id === focusedNote;
                    const isSending = sendingNoteId === note.id;
                    const sendDisabled =
                      note.sent ||
                      sendingNoteId !== null ||
                      dirty ||
                      Boolean(source.external) ||
                      Boolean(fileError);
                    return (
                      <li
                        key={note.id}
                        className="cy-svg-note-item"
                        data-selected={isFocused ? "true" : "false"}
                      >
                        <button
                          type="button"
                          className="cy-svg-note-btn"
                          aria-pressed={isFocused}
                          onClick={() => setFocusedNote(isFocused ? null : note.id)}
                        >
                          <span className="cy-svg-note-badge cy-tabular">{index + 1}</span>
                          <span className="cy-svg-note-content">
                            <span className="cy-svg-note-text">{note.text}</span>
                            <span className="cy-svg-note-meta cy-mono">
                              {formatCoord(note.region.x)}, {formatCoord(note.region.y)} ·{" "}
                              {formatCoord(note.region.width)}×{formatCoord(note.region.height)}
                              {note.sent && (
                                <span className="cy-svg-note-sent-tag">
                                  <IconCheck size={10} />
                                  {t("svg.noteSent")}
                                </span>
                              )}
                            </span>
                          </span>
                        </button>

                        {isFocused && (
                          <div className="cy-svg-note-actions">
                            <button
                              type="button"
                              className="cy-btn cy-btn-ghost cy-btn-sm"
                              disabled={sendingNoteId !== null}
                              onClick={() => {
                                updateNotes((current) =>
                                  current.filter((entry) => entry.id !== note.id)
                                );
                                setFocusedNote(null);
                              }}
                            >
                              {t("svg.removeNote")}
                            </button>
                            <button
                              type="button"
                              className={cn(
                                "cy-btn cy-btn-sm",
                                !note.sent && "cy-btn-primary"
                              )}
                              disabled={sendDisabled}
                              title={dirty ? t("svg.saveBeforeSend") : undefined}
                              onClick={() => void handleSendNote(note)}
                            >
                              {!note.sent && <IconSend size={12} />}
                              <span>
                                {note.sent
                                  ? t("svg.noteSent")
                                  : isSending
                                    ? t("svg.sendingNote")
                                    : t("svg.sendToSubwake")}
                              </span>
                            </button>
                          </div>
                        )}
                      </li>
                    );
                  })}
                </ul>
              )}
            </aside>
          )}
        </div>

        {/* Studio Footer */}
        <footer className="cy-svg-footer">
          <div className="cy-svg-footer-status">
            <span className="cy-status-dot" data-tone={statusTone} aria-hidden="true" />
            <span
              role="status"
              className="cy-svg-status-text"
              title={notice || fileError || undefined}
            >
              {statusLabel}
            </span>
            {((!parsed && fileError) || effectiveCanvasError) && (
              <button
                type="button"
                className="cy-btn cy-btn-sm cy-svg-external-btn"
                onClick={() => void handleOpenExternal()}
              >
                <IconExternalLink size={12} />
                <span>{t("svg.openExternal")}</span>
              </button>
            )}
          </div>

          <div
            className="cy-svg-zoom-pill"
            role="group"
            aria-label={t("svg.zoomFit")}
          >
            <button
              type="button"
              className="cy-svg-zoom-btn"
              disabled={!parsed}
              title={t("svg.zoomOut")}
              aria-label={t("svg.zoomOut")}
              onClick={handleZoomOut}
            >
              <IconZoomOut size={13} />
            </button>
            <button
              type="button"
              className="cy-svg-zoom-fit cy-tabular"
              disabled={!parsed}
              title={t("svg.zoomFit")}
              aria-label={t("svg.zoomFit")}
              onClick={handleZoomFit}
            >
              {zoom === null ? `${t("svg.zoomFit")} · ${zoomPercent}%` : `${zoomPercent}%`}
            </button>
            <button
              type="button"
              className="cy-svg-zoom-btn"
              disabled={!parsed}
              title={t("svg.zoomIn")}
              aria-label={t("svg.zoomIn")}
              onClick={handleZoomIn}
            >
              <IconZoomIn size={13} />
            </button>
          </div>
        </footer>
      </div>
    </div>
  );
}
