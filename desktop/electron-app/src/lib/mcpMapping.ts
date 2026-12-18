// MCP transport maps contain environment variable *names*, never literal
// secrets. Report only the line number and reason, never its contents.
export type McpMapping = { values: Record<string, string>; issue?: never }
  | { values?: never; issue: { line: number; reason: "format" | "duplicate" | "reserved" | "limit" } };

const reservedHeaders = new Set([
  "authorization", "proxy-authorization", "cookie", "host", "content-type", "content-length",
  "transfer-encoding", "origin", "connection", "accept", "last-event-id",
]);

export function validEnvName(value: string) {
  return /^[a-zA-Z0-9_]{1,128}$/.test(value);
}

export function parseMcpMapping(text: string, transport: "stdio" | "http"): McpMapping {
  const values = new Map<string, string>();
  const seen = new Set<string>();
  const http = transport === "http";
  for (const [i, raw] of text.split(/\r?\n/).entries()) {
    const row = raw.trim();
    if (!row || row.startsWith("#")) continue;
    const eq = row.indexOf("=");
    const key = eq > 0 ? row.slice(0, eq).trim() : "";
    const value = row.slice(eq + 1).trim();
    const line = i + 1;
    const lower = key.toLowerCase();
    if (!validEnvName(value) || !(http ? /^[a-zA-Z0-9!#$%&'*+.^_\x60|~-]+$/.test(key) : validEnvName(key))) {
      return { issue: { line, reason: "format" } };
    }
    if (http && (lower.startsWith("mcp-") || reservedHeaders.has(lower))) {
      return { issue: { line, reason: "reserved" } };
    }
    if (seen.has(lower)) return { issue: { line, reason: "duplicate" } };
    if (values.size >= (http ? 16 : 32)) return { issue: { line, reason: "limit" } };
    seen.add(lower);
    values.set(key, value);
  }
  return { values: Object.fromEntries(values) };
}
