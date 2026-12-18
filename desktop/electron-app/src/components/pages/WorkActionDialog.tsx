import { useEffect, useId, useRef, useState } from "react";
import { useI18n } from "../../i18n";
import { IconEye, IconEyeOff, IconX } from "../Icons";

export interface WorkDecision {
  title: string;
  detail: string;
  label: string;
  action: () => void;
}

export function WorkActionDialog({ decision, close }: { decision: WorkDecision; close: () => void }) {
  const title = useId();
  const detail = useId();
  const modal = useRef<HTMLDialogElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const { t } = useI18n();
  useEffect(() => {
    const node = modal.current;
    node?.showModal();
    cancel.current?.focus();
    return () => node?.close();
  }, []);
  return <dialog className="cy-usage-dialog cy-work-confirm" ref={modal}
    aria-labelledby={title} aria-describedby={detail}
    onKeyDown={event => { if (event.key === "Escape") event.stopPropagation(); }}
    onCancel={close} onClick={event => { if (event.target === event.currentTarget) close(); }}>
    <div className="cy-usage-content">
      <h2 id={title} className="cy-modal-title">{decision.title}</h2>
      <p className="cy-card-subtitle" id={detail}>{decision.detail}</p>
      <div className="cy-work-actions">
        <button ref={cancel} type="button" className="cy-btn cy-btn-sm" onClick={close}>{t("app.cancel")}</button>
        <button type="button" className="cy-btn cy-btn-sm cy-btn-danger"
          onClick={() => { close(); decision.action(); }}>{decision.label}</button>
      </div>
    </div>
  </dialog>;
}

export function WebhookSecret({ secret, path, clear }: { secret: string; path: string; clear: () => void }) {
  const zh = useI18n().locale === "zh-CN";
  const [visible, setVisible] = useState(false);
  const [notice, setNotice] = useState("");
  useEffect(() => {
    const hide = () => setVisible(false);
    window.addEventListener("blur", hide);
    document.addEventListener("visibilitychange", hide);
    return () => {
      window.removeEventListener("blur", hide);
      document.removeEventListener("visibilitychange", hide);
    };
  }, []);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(secret);
      setNotice(zh ? "密钥已复制" : "Secret copied");
    } catch {
      setNotice(zh ? "复制失败，请显示后手动复制" : "Reveal the secret and copy it manually.");
    }
  };
  return <div className="cy-work-secret-box">
    <p className="cy-work-muted">
      {zh ? "请保存新密钥，关闭后无法再次查看。" : "Save the new secret before closing. It can only be viewed here."}
    </p>
    <code className="cy-mono">{path}</code>
    <code className="cy-mono">{visible ? secret : "••••••••••••"}</code>
    <div className="cy-work-actions">
      <button type="button" className="cy-btn cy-btn-sm" onClick={() => setVisible(!visible)}>
        {visible ? <IconEyeOff size={12}/> : <IconEye size={12}/>}
        {visible ? (zh ? "隐藏密钥" : "Hide secret") : (zh ? "显示密钥" : "Show secret")}
      </button>
      <button type="button" className="cy-btn cy-btn-sm" onClick={copy}>{zh ? "复制密钥" : "Copy secret"}</button>
      <button type="button" className="cy-btn cy-btn-sm cy-btn-ghost" onClick={clear}>
        <IconX size={12}/>{zh ? "已保存，关闭" : "Saved, close"}
      </button>
    </div>
    {notice && <span role="status">{notice}</span>}
  </div>;
}
