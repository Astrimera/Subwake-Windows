// Parse an argv field, not a shell command. Quoted and unquoted parts can
// share one argument (e.g. --dir="Work Notes"). Keep Windows backslashes.
export function parseCommandArgs(raw: string): string[] | null {
  const args: string[] = [];
  let arg = "";
  let quote = "";
  let started = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (!quote && /\s/.test(ch)) {
      if (started) args.push(arg);
      arg = "";
      started = false;
      continue;
    }
    started = true;
    if (ch === "\\" && quote !== "'") {
      const start = i;
      while (raw[i + 1] === "\\") i++;
      const count = i - start + 1;
      if (raw[i + 1] === '"') {
        // A backslash before a quote is escaped in pairs. A trailing odd
        // backslash escapes the quote itself instead of ending the argument.
        arg += "\\".repeat(Math.floor(count / 2));
        if (count % 2) arg += raw[++i];
      } else {
        arg += "\\".repeat(count);
      }
    } else if (ch === quote) {
      quote = "";
    } else if (!quote && (ch === '"' || ch === "'")) {
      quote = ch;
    } else {
      arg += ch;
    }
  }
  if (quote) return null;
  if (started) args.push(arg);
  return args;
}

export function formatCommandArgs(args: readonly string[]): string {
  return args.map((arg) => {
    if (arg && !/[\s"']/.test(arg)) return arg;
    const escaped = arg.replace(/(\\*)"/g, '$1$1\\"').replace(/\\+$/, "$&$&");
    return '"' + escaped + '"';
  }).join(" ");
}
