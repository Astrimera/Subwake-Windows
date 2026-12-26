import assert from "node:assert/strict";
import { it } from "node:test";
import { fileURLToPath } from "node:url";
import { buildSync } from "esbuild";

const bundle = buildSync({
  stdin: {
    resolveDir: fileURLToPath(new URL("../src", import.meta.url)),
    contents: `
      import { createElement } from "react";
      import { renderToStaticMarkup } from "react-dom/server.browser";
      import { FileChanges } from "./components/ExecutionPanel";
      export const render = files => renderToStaticMarkup(createElement(FileChanges, { files }));
    `,
  },
  bundle: true, write: false, format: "esm", loader: { ".css": "empty" },
  define: { "process.env.NODE_ENV": '"production"' },
});
const { render } = await import(
  "data:text/javascript;base64," + Buffer.from(bundle.outputFiles[0].contents).toString("base64")
);

it("labels same-name changes with their workspaces even before expanding the diff", () => {
  const html = render([
    { path: "same.txt", workspace_root: "/A", lines_added: 1, lines_removed: 0, unified_diff: "+one" },
    { path: "same.txt", workspace_root: "/B", lines_added: 0, lines_removed: 1, unified_diff: "-two" },
  ]);
  const summaries = html.match(/<summary>.*?<\/summary>/g);
  assert.equal(summaries.length, 2);
  assert.match(summaries[0], /same\.txt.*\+1.*\/A/);
  assert.match(summaries[1], /same\.txt.*−1.*\/B/);
});
