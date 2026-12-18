/** The backend accepts more turns in a completed conversational task. A
 * completed task with formal acceptance must retain its evidence as-is. */
export function taskActionOptions(state: string, runId?: string | null, lightweight = false) {
  return {
    followUp: Boolean(runId) && (state !== "completed" || lightweight),
    review: Boolean(runId) && state === "review",
    resume: state === "completed" || state === "cancelled" || state === "failed",
  };
}

export function taskInputLimit(value: string, review: boolean) {
  return new TextEncoder().encode(value.trim()).length > (review ? 32 : 128) * 1024;
}

export type Disposition = "resolved" | "false_positive" | "deferred";

// Keep the evidence editable as ordinary review text. These are the line
// formats recognized by store/findings.rs. The server verifies each result.
export function dispositionLine(note: string, code: string) {
  const lines = note.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const match = lines[i].match(/^\s*[-* ]*(?:处理|[Rr]esolution)[:：]\s*[[(]?([fF]-[^\s:：\])]+)[\])]?([\s:：]+|$)(.*)$/);
    if (match?.[1].toUpperCase() !== code.toUpperCase()) continue;
    const body = match[3].trim();
    const prefix = body.match(/^(resolved|fixed|已修复|已解决|false_positive|误报|deferred|已延期|延期)(?:[\s:：,，]+|$)/i);
    const evidence = prefix ? body.slice(prefix[0].length).trim() : body;
    return {
      index: i,
      evidence,
      ready: Boolean(prefix && evidence.replace(/[-\s:：,，]/g, "")),
      tooLong: new TextEncoder().encode(body).length > 2000,
    };
  }
  return null;
}

export function setDisposition(note: string, code: string, action: Disposition, zh: boolean) {
  const current = dispositionLine(note, code);
  const prefix = zh ? "处理：" : "Resolution: ";
  const status = zh ? { resolved: "已修复", false_positive: "误报", deferred: "延期" }[action] : action;
  const line = prefix + code + " " + status + " " + (current?.evidence ?? "");
  const lines = note ? note.split("\n") : [];
  const index = current?.index ?? (lines.at(-1) === "" ? lines.length - 1 : lines.length);
  lines[index] = line;
  const text = lines.join("\n");
  return { text, caret: lines.slice(0, index + 1).join("\n").length };
}
