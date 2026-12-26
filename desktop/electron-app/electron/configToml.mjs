import { parseTOML } from "confbox/toml";

export function parseConfigToml(content) {
  try {
    return parseTOML(content.replace(/^\uFEFF/, ""));
  } catch (error) {
    // The parser's own message quotes nearby lines, which may contain secrets.
    const location = Number.isInteger(error?.line) ? " at line " + error.line : "";
    throw new Error("Invalid config.toml" + location + ". Check the TOML syntax and duplicate keys.");
  }
}
