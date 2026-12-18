import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { useI18n } from "../i18n";
import type { ComposerDraft } from "./composerDraft";

interface SpeechRecognitionAlternativeLike {
  readonly transcript: string;
  readonly confidence: number;
}

interface SpeechRecognitionResultLike {
  readonly isFinal: boolean;
  readonly length: number;
  readonly [index: number]: SpeechRecognitionAlternativeLike;
}

interface SpeechRecognitionResultListLike {
  readonly length: number;
  readonly [index: number]: SpeechRecognitionResultLike;
}

interface SpeechRecognitionEventLike extends Event {
  readonly resultIndex: number;
  readonly results: SpeechRecognitionResultListLike;
}

interface SpeechRecognitionErrorEventLike extends Event {
  readonly error: string;
  readonly message?: string;
}

interface SpeechRecognitionLike extends EventTarget {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  maxAlternatives: number;
  onstart: ((this: SpeechRecognitionLike, ev: Event) => void) | null;
  onend: ((this: SpeechRecognitionLike, ev: Event) => void) | null;
  onerror: ((this: SpeechRecognitionLike, ev: SpeechRecognitionErrorEventLike) => void) | null;
  onresult: ((this: SpeechRecognitionLike, ev: SpeechRecognitionEventLike) => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
}

type SpeechRecognitionConstructor = new () => SpeechRecognitionLike;

const CJK_RE = /[\u3000-\u303f\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff00-\uffef]/;

function getSpeechRecognitionCtor(): SpeechRecognitionConstructor | null {
  if (typeof window === "undefined") return null;
  const win = window as unknown as {
    SpeechRecognition?: SpeechRecognitionConstructor;
    webkitSpeechRecognition?: SpeechRecognitionConstructor;
  };
  return win.SpeechRecognition || win.webkitSpeechRecognition || null;
}

function appendTranscript(base: string, addition: string): string {
  const clean = addition.trim();
  if (!clean) return base;
  if (!base) return clean;
  if (/[\s\n]$/.test(base)) return `${base}${clean}`;
  const lastChar = base.charAt(base.length - 1);
  const firstChar = clean.charAt(0);
  if (CJK_RE.test(lastChar) && CJK_RE.test(firstChar)) {
    return `${base}${clean}`;
  }
  return `${base} ${clean}`;
}

type Phase = "idle" | "starting" | "listening" | "stopping";

interface Session {
  recognition: SpeechRecognitionLike;
  phase: Phase;
  interim: string;
  timer?: number;
}

// At most one recognizer belongs to the mounted draft. Stop waits for the
// engine's final transcript. Abort drops callbacks immediately on navigation.
export function useDictation(store: ComposerDraft, active: boolean) {
  const { t, locale } = useI18n();
  const current = useRef<Session | null>(null);
  const [phase, setPhase] = useState<Phase>("idle");
  const [interim, setInterim] = useState("");
  const [hint, setHint] = useState("");
  const hintTimer = useRef<number>();

  const showHint = useCallback((message: string) => {
    window.clearTimeout(hintTimer.current);
    setHint(message);
    hintTimer.current = window.setTimeout(() => setHint(""), 5200);
  }, []);

  const release = useCallback((session: Session, abort: boolean) => {
    if (current.current !== session) return;
    current.current = null;
    window.clearTimeout(session.timer);
    const rec = session.recognition;
    rec.onstart = rec.onresult = rec.onerror = rec.onend = null;
    if (abort) {
      try { rec.abort(); } catch { /* already stopped */ }
    }
    setPhase("idle");
    setInterim("");
  }, []);

  useLayoutEffect(() => {
    if (!active) return;
    const abort = () => { if (current.current) release(current.current, true); };
    const hide = () => { if (document.hidden) abort(); };
    document.addEventListener("visibilitychange", hide);
    window.addEventListener("blur", abort);
    return () => {
      abort();
      window.clearTimeout(hintTimer.current);
      setHint("");
      document.removeEventListener("visibilitychange", hide);
      window.removeEventListener("blur", abort);
    };
  }, [active, release]);

  const finish = useCallback((session: Session, abort: boolean) => {
    if (current.current !== session) return;
    if (session.phase === "stopping" && session.interim) {
      store.setText(prev => appendTranscript(prev, session.interim));
      showHint(t("chat.voicePartial"));
    }
    release(session, abort);
  }, [release, showHint, store, t]);

  const stop = useCallback(() => {
    const session = current.current;
    if (!session) return false;
    if (session.phase === "starting") release(session, true);
    else if (session.phase === "listening") {
      session.phase = "stopping";
      setPhase("stopping");
      session.timer = window.setTimeout(() => finish(session, true), 2500);
      try { session.recognition.stop(); } catch { finish(session, true); }
    }
    return true;
  }, [finish, release]);

  const toggle = () => {
    if (!active || stop()) return;
    const Ctor = getSpeechRecognitionCtor();
    if (!Ctor) return showHint(t("chat.voiceUnsupported"));
    try {
      const recognition = new Ctor();
      const session: Session = { recognition, phase: "starting", interim: "" };
      current.current = session;
      setPhase("starting");
      setHint("");
      let committed = 0;
      recognition.lang = locale;
      recognition.continuous = true;
      recognition.interimResults = true;
      recognition.maxAlternatives = 1;
      session.timer = window.setTimeout(() => {
        if (current.current !== session) return;
        release(session, true);
        showHint(t("chat.voiceUnavailable"));
      }, 12000);

      recognition.onstart = () => {
        if (current.current !== session || session.phase !== "starting") return;
        window.clearTimeout(session.timer);
        session.phase = "listening";
        setPhase("listening");
      };
      recognition.onresult = event => {
        if (current.current !== session) return;
        let draft = "";
        for (let i = committed; i < event.results.length; i++) {
          const result = event.results[i];
          const text = result?.[0]?.transcript || "";
          if (result?.isFinal) {
            committed = i + 1;
            store.setText(prev => appendTranscript(prev, text));
          } else draft += text;
        }
        session.interim = draft.trim();
        setInterim(session.interim);
      };
      recognition.onend = () => finish(session, false);
      recognition.onerror = event => {
        if (current.current !== session) return;
        const code = event.error;
        if (session.phase === "stopping" && session.interim) return finish(session, true);
        release(session, true);
        if (code === "aborted") return;
        showHint(code === "no-speech" ? t("chat.voiceNoSpeech")
          : code === "not-allowed" || code === "audio-capture" ? t("chat.voicePermission")
          : code === "language-not-supported" || code === "service-not-allowed" ? t("chat.voiceUnsupported")
          : t("chat.voiceUnavailable"));
      };
      recognition.start();
    } catch {
      if (current.current) release(current.current, true);
      showHint(t("chat.voiceUnavailable"));
    }
  };

  const status = phase === "starting" ? t("chat.voiceStarting")
    : phase === "stopping" ? t("chat.voiceFinishing")
    : interim || t("chat.voiceListening");
  return { supported: !!getSpeechRecognitionCtor(), listening: phase !== "idle", status, hint, toggle, stop };
}
