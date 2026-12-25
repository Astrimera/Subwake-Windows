import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import vm from "node:vm";
import {
  desktopLocale, desktopStrings, formatTrayTooltip, localizeMenuRoles,
} from "../electron/desktopLocale.cjs";

const locales = ["zh-CN", "zh-TW", "en-US", "ja-JP", "es-ES", "fr-FR", "de-DE"];

test("native menu labels and private notifications are available in every UI language", () => {
  const baseline = Object.keys(desktopStrings("en-US")).sort();
  for (const tag of locales) {
    const labels = desktopStrings(tag);
    assert.equal(desktopLocale(tag), tag);
    assert.deepEqual(Object.keys(labels).sort(), baseline);
    for (const [key, value] of Object.entries(labels)) assert.ok(value.trim(), tag + " " + key);
    assert.notEqual(labels.urgent, labels.message);
    assert.notEqual(labels.hide, labels.quitAndStop);
    const items = [{ submenu: [{ role: "copy", enabled: false }, { type: "separator" }] }];
    localizeMenuRoles(items, labels);
    assert.deepEqual(items[0].submenu, [
      { role: "copy", enabled: false, label: labels.copy }, { type: "separator" },
    ]);
  }
  assert.equal(desktopStrings("zh_Hant_HK").quitAndStop, "結束並停止背景任務");
  assert.equal(desktopStrings("zh-CN").quitAndStop, "退出并停止后台任务");
  assert.equal(desktopStrings("en-US").quitAndStop, "Quit and stop background tasks");
  assert.equal(desktopStrings("fr-CA").settings, "Réglages");
  assert.equal(desktopStrings("__proto__").settings, "Settings");
});

test("tray counts stay bounded, omit zeroes and preserve singular wording", () => {
  assert.equal(formatTrayTooltip({ unread: NaN, running: -2, scheduled: 0.2 }, "ja-JP"), "Subwake");
  assert.equal(formatTrayTooltip({ approvals: 1 }, "en-US"), "Subwake · 1 pending approval");
  assert.equal(formatTrayTooltip({ approvals: 2 }, "en-US"), "Subwake · 2 pending approvals");
  assert.equal(formatTrayTooltip({ unread: 10000, running: 2 }, "zh-TW"), "Subwake · 2 項執行中 · 9999 則未讀");
  assert.equal(formatTrayTooltip({ scheduled: 3 }, "de-DE"), "Subwake · Geplant: 3");
});

test("sandboxed preload forwards supported tray and notification languages only", async () => {
  const document = { documentElement: { lang: "" } };
  let bridge;
  const electron = {
    contextBridge: { exposeInMainWorld: (_, value) => { bridge = value; } },
    ipcRenderer: { invoke: async (_, value) => value },
  };
  vm.runInNewContext(readFileSync(new URL("../electron/preload.cjs", import.meta.url), "utf8"), {
    document, require: name => { assert.equal(name, "electron"); return electron; },
  });
  for (const locale of [...locales, "toString", "zz", null]) {
    document.documentElement.lang = locale;
    const expected = locales.includes(locale) ? locale : undefined;
    assert.equal((await bridge.setTrayStatus({ locale })).locale, expected);
    assert.equal((await bridge.sendNotification({ locale: "invalid" })).locale, expected);
  }
});
