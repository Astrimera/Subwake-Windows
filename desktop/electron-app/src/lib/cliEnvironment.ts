export type CliEnvironment = { env: Record<string, string>; invalidLine?: never; reason?: never }
  | { env?: never; invalidLine: number; reason: "format" | "duplicate" | "limit" };

// The first '=' separates the name. Preserve the entire value, including
// spaces and subsequent '=' characters. Never put the value in an error.
export function parseCliEnvironment(raw: string): CliEnvironment {
  const values = new Map<string, string>();
  const names = new Set<string>();
  const encoded = new TextEncoder();
  const lines = raw.split(/\r?\n/);
  for (const [index, line] of lines.entries()) {
    if (!line.trim() || line.trimStart().startsWith("#")) continue;
    const eq = line.indexOf("=");
    const name = eq < 0 ? "" : line.slice(0, eq).trim();
    const value = line.slice(eq + 1);
    if (!name || /[\s\0]/.test(name) || /[\r\0]/.test(value)) {
      return { invalidLine: index + 1, reason: "format" };
    }
    const key = name.toUpperCase();
    if (names.has(key)) return { invalidLine: index + 1, reason: "duplicate" };
    if (encoded.encode(name).length > 128 || encoded.encode(value).length > 4096 || values.size >= 32) {
      return { invalidLine: index + 1, reason: "limit" };
    }
    names.add(key);
    values.set(name, value);
  }
  return { env: Object.fromEntries(values) };
}
