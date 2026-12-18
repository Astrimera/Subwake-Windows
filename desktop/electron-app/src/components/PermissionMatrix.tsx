import React from "react";
import { useI18n } from "../i18n";
import { cn } from "../lib/format";
import type { V1Permissions } from "../types/protocol";
import { CommandSupervision } from "./CommandSupervision";
import type { CustomSelectOption } from "./CustomSelect";

const rows = [
  { key: "write", label: "v1.permWrite" },
  { key: "shell", label: "v1.permShell" },
  { key: "mcp", label: "v1.permMcp" },
] as const;

const decisions = [
  { value: "ask", label: "v1.permAsk" },
  { value: "allow", label: "v1.permAllow" },
  { value: "deny", label: "v1.permDeny" },
] as const;

export function PermissionMatrix({
  permissions,
  onChange,
  disabled,
  fullAccess,
  onFullAccessChange,
  supervisorModelId,
  supervisorOptions,
  onSupervisorChange,
  inComposer,
}: {
  permissions: V1Permissions;
  onChange: (patch: Partial<V1Permissions>) => void;
  disabled?: boolean;
  fullAccess?: boolean;
  onFullAccessChange?: (enabled: boolean) => void;
  supervisorModelId?: string | null;
  supervisorOptions?: CustomSelectOption[];
  onSupervisorChange?: (id: string) => void;
  inComposer?: boolean;
}) {
  const { t } = useI18n();
  const descriptionId = React.useId();
  return (
    <>
      {typeof fullAccess === "boolean" && onFullAccessChange && (
        <div className="cy-v1-perm-row cy-full-access-row">
          <div>
            <span className="cy-v1-perm-row-label">{t("chat.permFullAccess")}</span>
            <div id={descriptionId} className="cy-full-access-description">
              {t("v1.fullAccessDescription")}
            </div>
          </div>
          <button
            type="button"
            role="switch"
            className="cy-switch cy-switch-sm"
            aria-label={t("chat.permFullAccess")}
            aria-describedby={descriptionId}
            aria-checked={fullAccess}
            disabled={disabled}
            onClick={() => onFullAccessChange(!fullAccess)}
          >
            <span className="cy-switch-thumb" />
          </button>
        </div>
      )}
      {supervisorModelId !== undefined && onSupervisorChange && (
        <CommandSupervision
          modelId={supervisorModelId}
          options={supervisorOptions || []}
          onChange={onSupervisorChange}
          disabled={disabled}
          blocked={permissions.shell === "deny"}
          inComposer={inComposer}
        />
      )}
      {!fullAccess && rows.map(({ key, label }) => (
        <div key={key} className="cy-v1-perm-row">
          <span className="cy-v1-perm-row-label">{t(label)}</span>
          <div className="cy-perm-seg-group cy-v1-perm-pills" role="radiogroup" aria-label={t(label)}>
            {decisions.map(({ value, label: decisionLabel }) => {
              const supervised = key === "shell" && !!supervisorModelId;
              if (supervised && value === "allow") return null;
              const active = permissions[key] === value || (supervised && value === "ask" && permissions.shell === "allow");
              return (
                <button
                  key={value}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  disabled={disabled}
                  className={cn(
                    "cy-perm-seg-btn",
                    active && "is-active",
                    active && value === "allow" && "is-mint",
                    active && value === "deny" && "is-danger"
                  )}
                  onClick={() => onChange({ [key]: value })}
                >
                  <span>{t(supervised && value === "ask" ? "v1.supervision" : decisionLabel)}</span>
                </button>
              );
            })}
          </div>
        </div>
      ))}
    </>
  );
}
