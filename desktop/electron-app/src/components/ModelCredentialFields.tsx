import { useI18n } from "../i18n";
import { editModelCredential, type ModelCredentialDraft } from "../lib/modelCredentialDraft";
import { IconEye, IconEyeOff } from "./Icons";

export function ServiceHttpConsent({ busy, checked, onChange }: {
  busy: boolean;
  checked: boolean;
  onChange: (checked: boolean) => void;
}) {
  const { t } = useI18n();
  return (
    <label className="cy-checkbox-row cy-service-http-consent">
      <input type="checkbox" required disabled={busy} checked={checked}
        onChange={(event) => onChange(event.target.checked)} />
      <span>{t("v1.servicesHttpConsent")}</span>
    </label>
  );
}

interface Props {
  value: ModelCredentialDraft;
  stored: boolean;
  busy: boolean;
  visible: boolean;
  toggleVisible: () => void;
  onChange: (credentials: ModelCredentialDraft) => void;
}

export function ModelCredentialFields({ value, stored, busy, visible, toggleVisible, onChange }: Props) {
  const { t, locale } = useI18n();
  const bi = (zh: string, en: string) => locale === "zh-CN" ? zh : en;
  const usesEnv = Boolean(value.api_key_env.trim());
  const keepStored = stored && !value.clear_secret && !usesEnv && !value.api_key.trim();
  const toggleLabel = visible ? t("models.formHideKey") : t("models.formShowKey");
  let source = bi("不使用凭据", "No credential");
  if (usesEnv) source = bi("环境变量", "Environment variable");
  else if (value.api_key.trim()) source = bi("填写的 API Key", "Entered API key");
  else if (keepStored) source = bi("已保存的 API Key", "Saved API key");

  return (
    <>
      <div className="cy-models-form-grid">
        <label className="cy-field">
          <span className="cy-field-label">{t("v1.servicesApiKey")}</span>
          <div className="cy-input-secret-wrap">
            <input
              type={visible ? "text" : "password"}
              className="cy-input cy-mono cy-input-secret"
              autoComplete="off"
              spellCheck={false}
              maxLength={4096}
              disabled={busy}
              placeholder={keepStored ? bi("留空以保留已有密钥", "Leave blank to keep stored key") : "sk-..."}
              value={value.api_key}
              onChange={({ target }) => onChange(editModelCredential(value, "api_key", target.value))}
            />
            <button type="button" className="cy-icon-btn cy-input-secret-toggle" onClick={toggleVisible}
              aria-label={toggleLabel} title={toggleLabel}>
              {visible ? <IconEyeOff size={15} /> : <IconEye size={15} />}
            </button>
          </div>
        </label>
        <label className="cy-field">
          <span className="cy-field-label">{t("v1.servicesApiKeyEnv")}</span>
          <input
            type="text"
            className="cy-input cy-mono"
            maxLength={128}
            disabled={busy}
            placeholder="OPENAI_API_KEY"
            value={value.api_key_env}
            onChange={({ target }) => onChange(editModelCredential(value, "api_key_env", target.value))}
          />
        </label>
      </div>
      <small className="cy-field-label" aria-live="polite">
        {bi("保存后使用的凭据", "Credential after saving")} · {source}
      </small>
      {stored && !usesEnv && (
        <label className="cy-checkbox-row">
          <input
            type="checkbox"
            disabled={busy}
            checked={value.clear_secret}
            onChange={({ target }) => onChange({
              api_key: target.checked ? "" : value.api_key,
              api_key_env: "",
              clear_secret: target.checked,
            })}
          />
          <span>{bi("清除已保存的 API Key", "Clear saved API key")}</span>
        </label>
      )}
    </>
  );
}
