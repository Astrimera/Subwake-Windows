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
      import { NavRail, navRailPageForKey } from "./components/NavRail";
      export { navRailPageForKey };
      export const render = props => renderToStaticMarkup(createElement(NavRail, {
        nativeStatus: { state: "ready" }, quickSupported: true, ...props
      }));
    `,
  },
  bundle: true, write: false, format: "esm", loader: { ".css": "empty" },
  define: { "process.env.NODE_ENV": '"production"' },
});
const { render, navRailPageForKey } = await import(
  "data:text/javascript;base64," + Buffer.from(bundle.outputFiles[0].contents).toString("base64")
);

it("selects exactly the rail destination shown for each shortcut, including Ctrl+9", () => {
  const pages = ["subwake", "quick", "skills", "plugins", "mcp", "agents", "automations", "monitor", "browser"];
  pages.forEach((page, index) => {
    const key = String(index + 1);
    assert.equal(navRailPageForKey(key), page);
    const buttons = render({ activePage: page }).match(/<button\b[^>]*>/g);
    assert.deepEqual(buttons.filter(tag => tag.includes('aria-current="page"')), [buttons[index]]);
    assert.ok(buttons[index].includes(`aria-keyshortcuts="Control+${key}"`));
  });
  assert.equal(navRailPageForKey("0"), undefined);
  assert.equal(navRailPageForKey(""), undefined);
});

it("retains the full unread and approval counts and shows concurrent activity", () => {
  const html = render({
    activePage: "monitor", coordinatorName: "Kevin", quickSupported: false,
    unreadSubwakeCount: 123, pendingApprovalsCount: 17, activeAgentsCount: 2,
  });
  assert.match(html, /aria-label="Kevin \(123[^"]+\)"/);
  assert.match(html, />99\+<\/span>/);
  assert.match(html, /<button[^>]+disabled=""[^>]+aria-keyshortcuts="Control\+2"/);
  assert.match(html, /aria-label="[^"]*17 项待审批[^"]*"/);
  assert.match(html, /cy-navrail-badge is-warn[^>]*>17<\/span><span class="cy-navrail-pulse"/);
});
