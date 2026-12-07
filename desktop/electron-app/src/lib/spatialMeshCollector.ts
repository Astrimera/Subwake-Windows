import type { SpatialMeshItem, SpatialThemePalette } from "./spatialWebGL";

interface LayoutRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function parseRgbTriplet(raw: string, fallback: [number, number, number]): [number, number, number] {
  const parts = raw
    .split(",")
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isFinite(n));
  if (parts.length >= 3) {
    return [clamp(parts[0] / 255, 0, 1), clamp(parts[1] / 255, 0, 1), clamp(parts[2] / 255, 0, 1)];
  }
  return fallback;
}

function parseHexRgb(raw: string, fallback: [number, number, number]): [number, number, number] {
  const m = raw.trim().match(/^#?([0-9a-f]{6})$/i);
  if (!m) return fallback;
  const h = m[1];
  return [
    parseInt(h.slice(0, 2), 16) / 255,
    parseInt(h.slice(2, 4), 16) / 255,
    parseInt(h.slice(4, 6), 16) / 255,
  ];
}

function scaleRgb(rgb: [number, number, number], k: number): [number, number, number] {
  return [clamp(rgb[0] * k, 0, 1), clamp(rgb[1] * k, 0, 1), clamp(rgb[2] * k, 0, 1)];
}

function mixRgb(
  a: [number, number, number],
  b: [number, number, number],
  t: number
): [number, number, number] {
  return [
    a[0] + (b[0] - a[0]) * t,
    a[1] + (b[1] - a[1]) * t,
    a[2] + (b[2] - a[2]) * t,
  ];
}

export function readSpatialThemePalette(): SpatialThemePalette {
  const root = document.documentElement;
  const theme = root.dataset.theme || "dark";
  const isLight = theme === "light" || theme === "prism-light";
  const isPrism = theme === "prism" || theme === "prism-light";
  const cs = window.getComputedStyle(root);

  const accentRgb = parseRgbTriplet(cs.getPropertyValue("--accent-rgb"), [0.61, 0.36, 0.96]);
  const bubbleRgb = parseHexRgb(cs.getPropertyValue("--bg-user-bubble"), accentRgb);

  if (isLight) {
    return {
      isLight: true,
      isPrism,
      accentRgb,
      bubbleRgb,
      bgRgb: isPrism ? [0.95, 0.94, 0.99] : [0.91, 0.93, 0.97],
      floorRgb: isPrism ? [0.93, 0.91, 0.99] : [0.89, 0.91, 0.96],
      gridMajor: isPrism ? [0.42, 0.3, 0.78, 0.16] : [0.1, 0.14, 0.24, 0.14],
      gridMinor: isPrism ? [0.42, 0.3, 0.78, 0.06] : [0.1, 0.14, 0.24, 0.055],
    };
  }

  return {
    isLight: false,
    isPrism,
    accentRgb,
    bubbleRgb,
    bgRgb: isPrism ? [0.06, 0.04, 0.14] : [0.04, 0.05, 0.09],
    floorRgb: isPrism ? [0.09, 0.06, 0.21] : [0.075, 0.095, 0.155],
    gridMajor: isPrism ? [0.82, 0.76, 1.0, 0.22] : [0.76, 0.84, 1.0, 0.15],
    gridMinor: isPrism ? [0.82, 0.76, 1.0, 0.08] : [0.76, 0.84, 1.0, 0.055],
  };
}

/**
 * Computes an element's EXACT untransformed layout rect in `.cy-workspace-shell`
 * coordinates by walking `offsetParent` & subtracting ancestor scroll offsets.
 * Zero 3D-perspective distortion at any rotation angle!
 */
function measureInShell(
  el: HTMLElement,
  shell: HTMLElement,
  cache: Map<HTMLElement, LayoutRect | null>
): LayoutRect | null {
  if (cache.has(el)) return cache.get(el) ?? null;

  const w = el.offsetWidth;
  const h = el.offsetHeight;
  if (w < 2 || h < 2) {
    cache.set(el, null);
    return null;
  }

  // Verify element isn't inside a hidden keepalive pane
  let pCheck: HTMLElement | null = el;
  while (pCheck && pCheck !== shell) {
    if (pCheck.classList.contains("is-hidden")) {
      cache.set(el, null);
      return null;
    }
    pCheck = pCheck.parentElement;
  }

  let left = 0;
  let top = 0;
  let cur: HTMLElement | null = el;
  let reachedShell = false;
  let guard = 0;

  while (cur && cur !== shell && guard < 32) {
    guard++;
    left += cur.offsetLeft;
    top += cur.offsetTop;
    const next = cur.offsetParent as HTMLElement | null;
    if (next === shell) {
      reachedShell = true;
      break;
    }
    if (next) {
      left += next.clientLeft;
      top += next.clientTop;
    }
    cur = next;
  }

  if (!reachedShell) {
    cache.set(el, null);
    return null;
  }

  // Subtract ancestor scroll offsets
  let anc = el.parentElement;
  while (anc && anc !== shell) {
    if (anc.scrollLeft) left -= anc.scrollLeft;
    if (anc.scrollTop) top -= anc.scrollTop;
    anc = anc.parentElement;
  }

  const rect: LayoutRect = { left, top, width: w, height: h };
  cache.set(el, rect);
  return rect;
}

/**
 * Clips a scrolled child rect cleanly against its nearest scrollable ancestor
 * so bubbles/cards scrolled out of view disappear cleanly at the scroll viewport edge.
 */
function clipToScrollAncestors(
  el: HTMLElement,
  rect: LayoutRect,
  shell: HTMLElement,
  cache: Map<HTMLElement, LayoutRect | null>
): LayoutRect | null {
  let l = rect.left;
  let t = rect.top;
  let r = rect.left + rect.width;
  let b = rect.top + rect.height;

  let anc = el.parentElement;
  while (anc && anc !== shell) {
    const isScrollable =
      anc.classList.contains("cy-chat-scroll") ||
      anc.classList.contains("cy-sb-scroll") ||
      anc.classList.contains("cy-page-body") ||
      anc.classList.contains("cy-eco-body") ||
      anc.classList.contains("cy-mp-body") ||
      anc.classList.contains("cy-settings-content") ||
      anc.classList.contains("cy-page-list-scroll");
    if (isScrollable) {
      const aRect = measureInShell(anc, shell, cache);
      if (aRect) {
        l = Math.max(l, aRect.left - 8);
        r = Math.min(r, aRect.left + aRect.width + 8);
        t = Math.max(t, aRect.top + 2);
        b = Math.min(b, aRect.top + aRect.height - 2);
      }
    }
    anc = anc.parentElement;
  }

  const nw = r - l;
  const nh = b - t;
  if (nw < 8 || nh < 8) return null;
  return { left: l, top: t, width: nw, height: nh };
}

function rectToCenter(
  rect: LayoutRect,
  shellW: number,
  shellH: number
): { cx: number; cy: number; halfW: number; halfH: number } {
  return {
    cx: rect.left + rect.width * 0.5 - shellW * 0.5,
    cy: -(rect.top + rect.height * 0.5 - shellH * 0.5),
    halfW: rect.width * 0.5,
    halfH: rect.height * 0.5,
  };
}

/**
 * Collects all visible UI components in `.cy-workspace-shell` and builds their
 * true 3D volumetric solid meshes (spanning Z = -68px monolith backplates all
 * the way to Z = +72px floating Send cylinder & active NavRail 3D keycap!).
 */
export function collectSpatialUiMeshes(
  shell: HTMLElement,
  palette: SpatialThemePalette,
  depthScale = 1
): SpatialMeshItem[] {
  const shellW = shell.offsetWidth;
  const shellH = shell.offsetHeight;
  if (shellW < 20 || shellH < 20) return [];

  const meshes: SpatialMeshItem[] = [];
  const cache = new Map<HTMLElement, LayoutRect | null>();
  const ds = clamp(depthScale, 0.05, 1.2);

  const isL = palette.isLight;
  const isP = palette.isPrism;
  const acc = palette.accentRgb;
  const bub = palette.bubbleRgb;

  // Material presets tuned for Dark / Light / Prism
  const backplateFront: [number, number, number, number] = isL
    ? [0.95, 0.965, 0.99, isP ? 0.8 : 0.92]
    : isP
      ? [0.1, 0.075, 0.23, 0.8]
      : [0.085, 0.105, 0.16, 0.92];
  const backplateSide: [number, number, number, number] = isL
    ? [0.76, 0.81, 0.9, 0.98]
    : isP
      ? [0.22, 0.16, 0.45, 0.95]
      : [0.17, 0.21, 0.31, 0.98];

  const sideChassisFront: [number, number, number, number] = isL
    ? [0.96, 0.975, 0.995, isP ? 0.82 : 0.94]
    : isP
      ? [0.11, 0.08, 0.25, 0.82]
      : [0.095, 0.118, 0.178, 0.94];
  const sideChassisSide: [number, number, number, number] = isL
    ? [0.78, 0.83, 0.91, 0.98]
    : isP
      ? [0.24, 0.18, 0.48, 0.95]
      : [0.19, 0.23, 0.34, 0.98];

  const cardFront: [number, number, number, number] = isL
    ? [0.995, 0.998, 1.0, 0.99]
    : isP
      ? [0.16, 0.125, 0.34, 0.94]
      : [0.15, 0.175, 0.245, 0.98];
  const cardSide: [number, number, number, number] = isL
    ? [0.8, 0.84, 0.92, 1.0]
    : isP
      ? [0.28, 0.22, 0.56, 1.0]
      : [0.24, 0.285, 0.4, 1.0];

  const chromeFront: [number, number, number, number] = isL
    ? [0.99, 0.995, 1.0, 0.96]
    : isP
      ? [0.17, 0.13, 0.36, 0.92]
      : [0.145, 0.175, 0.25, 0.96];
  const chromeSide: [number, number, number, number] = isL
    ? [0.77, 0.82, 0.91, 1.0]
    : isP
      ? [0.3, 0.23, 0.58, 1.0]
      : [0.25, 0.3, 0.43, 1.0];

  const bubbleFront: [number, number, number, number] = [bub[0], bub[1], bub[2], 0.98];
  const bubbleSideRgb = scaleRgb(bub, isL ? 0.72 : 0.62);
  const bubbleSide: [number, number, number, number] = [
    bubbleSideRgb[0],
    bubbleSideRgb[1],
    bubbleSideRgb[2],
    1.0,
  ];
  const bubbleShadow: [number, number, number, number] = [
    bub[0] * 0.45,
    bub[1] * 0.45,
    bub[2] * 0.45,
    isL ? 0.36 : 0.68,
  ];

  const hubFrontRgb = mixRgb(
    [cardFront[0], cardFront[1], cardFront[2]],
    acc,
    isL ? 0.1 : 0.22
  );
  const hubSideRgb = mixRgb(
    [cardSide[0], cardSide[1], cardSide[2]],
    acc,
    isL ? 0.24 : 0.4
  );

  const pushRect = (
    rect: LayoutRect,
    opts: Omit<SpatialMeshItem, "cx" | "cy" | "halfW" | "halfH"> & { pad?: number }
  ) => {
    const pad = opts.pad ?? 0;
    const c = rectToCenter(rect, shellW, shellH);
    meshes.push({
      cx: c.cx,
      cy: c.cy,
      halfW: c.halfW + pad,
      halfH: c.halfH + pad,
      zFront: opts.zFront * ds,
      thickness: Math.max(2, opts.thickness * ds),
      radius: opts.radius,
      bevel: opts.bevel,
      colorFront: opts.colorFront,
      colorSide: opts.colorSide,
      emissive: opts.emissive,
      shininess: opts.shininess,
      shadowPlaneZ: opts.shadowPlaneZ !== undefined ? opts.shadowPlaneZ * ds : undefined,
      shadowColor: opts.shadowColor,
    });
  };

  // ---- TIER 1: Primary Architectural Monolith Backplates ----

  // 1A. NavRail solid 3D pillar (Z = +26 .. 0)
  const navRail = shell.querySelector<HTMLElement>(".cy-navrail");
  if (navRail) {
    const r = measureInShell(navRail, shell, cache);
    if (r) {
      pushRect(r, {
        zFront: 26,
        thickness: 26,
        radius: 20,
        bevel: 4.5,
        colorFront: sideChassisFront,
        colorSide: sideChassisSide,
        emissive: [0, 0, 0],
        shininess: 36,
      });
    }
    // Extruded 3D NavRail keycaps for EVERY button (subtle 8px keycap at rest, 14px hover, 24px glowing active!)
    const navBtns = navRail.querySelectorAll<HTMLElement>(".cy-navrail-btn");
    navBtns.forEach((btn) => {
      const active = btn.classList.contains("is-active");
      const hovered = btn.matches(":hover");
      const br = measureInShell(btn, shell, cache);
      if (!br) return;
      pushRect(br, {
        pad: 1,
        zFront: active ? 50 : hovered ? 40 : 33,
        thickness: active ? 24 : hovered ? 14 : 7,
        radius: 12,
        bevel: active ? 3.2 : 2.0,
        colorFront: active ? bubbleFront : hovered ? chromeFront : cardFront,
        colorSide: active ? bubbleSide : chromeSide,
        emissive: active ? scaleRgb(bub, 0.2) : [0, 0, 0],
        shininess: active ? 68 : 34,
        shadowPlaneZ: 26,
        shadowColor: active ? bubbleShadow : undefined,
      });
    });
  }

  // 1B. Subwake Sidebar solid 3D chassis (Z = -22 .. -44)
  const sidebar = shell.querySelector<HTMLElement>(".cy-keepalive-pane:not(.is-hidden) .cy-sidebar:not(.is-collapsed)");
  if (sidebar) {
    const sr = measureInShell(sidebar, shell, cache);
    if (sr) {
      pushRect(sr, {
        zFront: -22,
        thickness: 22,
        radius: 22,
        bevel: 4.5,
        colorFront: sideChassisFront,
        colorSide: sideChassisSide,
        emissive: [0, 0, 0],
        shininess: 30,
      });
    }

    // Sidebar Top Action Bar (Z = +24 .. +6)
    const sbTop = sidebar.querySelector<HTMLElement>(".cy-sb-top");
    if (sbTop) {
      const tr = measureInShell(sbTop, shell, cache);
      if (tr) {
        pushRect(tr, {
          zFront: 24,
          thickness: 18,
          radius: 14,
          bevel: 3.5,
          colorFront: chromeFront,
          colorSide: chromeSide,
          emissive: [0, 0, 0],
          shininess: 36,
          shadowPlaneZ: -22,
        });
      }
    }

    // Sidebar Kevin Hub 3D block (front at Z = 0, extrudes 20px thick!)
    const hub = sidebar.querySelector<HTMLElement>(".cy-sb-global-card");
    if (hub) {
      const hr = measureInShell(hub, shell, cache);
      const clipped = hr ? clipToScrollAncestors(hub, hr, shell, cache) : null;
      if (clipped) {
        pushRect(clipped, {
          pad: 2,
          zFront: 0,
          thickness: 20,
          radius: 15,
          bevel: 2.8,
          colorFront: [hubFrontRgb[0], hubFrontRgb[1], hubFrontRgb[2], 0.98],
          colorSide: [hubSideRgb[0], hubSideRgb[1], hubSideRgb[2], 1.0],
          emissive: scaleRgb(acc, 0.08),
          shininess: 46,
          shadowPlaneZ: -22,
          shadowColor: [acc[0] * 0.35, acc[1] * 0.35, acc[2] * 0.35, isL ? 0.28 : 0.56],
        });
      }
    }

    // Active Sidebar thread row 3D tile
    const activeRow = sidebar.querySelector<HTMLElement>(".cy-sb-row.is-active");
    if (activeRow) {
      const rr = measureInShell(activeRow, shell, cache);
      const clipped = rr ? clipToScrollAncestors(activeRow, rr, shell, cache) : null;
      if (clipped) {
        pushRect(clipped, {
          pad: 1,
          zFront: 0,
          thickness: 14,
          radius: 12,
          bevel: 2.2,
          colorFront: cardFront,
          colorSide: cardSide,
          emissive: [0, 0, 0],
          shininess: 32,
          shadowPlaneZ: -22,
        });
      }
    }

    // Sidebar Bottom Models & Connections 3D slab (Z = +24 .. +6, crisp tight bevel + cushion!)
    const modelsCard = sidebar.querySelector<HTMLElement>(".cy-sb-models-card");
    if (modelsCard) {
      const mr = measureInShell(modelsCard, shell, cache);
      if (mr) {
        pushRect(mr, {
          pad: 3,
          zFront: 24,
          thickness: 18,
          radius: 15,
          bevel: 2.4,
          colorFront: chromeFront,
          colorSide: chromeSide,
          emissive: [0, 0, 0],
          shininess: 36,
          shadowPlaneZ: -22,
        });
      }
    }
  }

  // 1C. Center Monolith Backplate (Chat `.cy-thread-stage` OR active `.cy-page-stage`)
  const mainStage =
    shell.querySelector<HTMLElement>(".cy-keepalive-pane:not(.is-hidden) .cy-thread-stage") ||
    shell.querySelector<HTMLElement>(".cy-keepalive-pane.cy-page-stage:not(.is-hidden)");

  if (mainStage) {
    const mr = measureInShell(mainStage, shell, cache);
    if (mr) {
      pushRect(mr, {
        zFront: -44,
        thickness: 24,
        radius: 22,
        bevel: 5,
        colorFront: backplateFront,
        colorSide: backplateSide,
        emissive: [0, 0, 0],
        shininess: 28,
      });
    }

    // TIER 2: Floating Headers (Z = +30 .. +10)
    const header = mainStage.querySelector<HTMLElement>(
      ".cy-chat-header, .cy-page-header, .cy-eco-header, .cy-mp-header"
    );
    if (header) {
      const hr = measureInShell(header, shell, cache);
      if (hr) {
        pushRect(hr, {
          pad: 2,
          zFront: 30,
          thickness: 20,
          radius: 16,
          bevel: 2.8,
          colorFront: chromeFront,
          colorSide: chromeSide,
          emissive: [0, 0, 0],
          shininess: 40,
          shadowPlaneZ: -44,
        });
      }
      // Header Segmented Tools Pill protruding +8px OFF the header (Z = +38 .. +30)
      const tools = header.querySelector<HTMLElement>(".cy-coordinator-tools");
      if (tools) {
        const tr = measureInShell(tools, shell, cache);
        if (tr) {
          pushRect(tr, {
            pad: 1,
            zFront: 38,
            thickness: 8,
            radius: 16,
            bevel: 2.0,
            colorFront: cardFront,
            colorSide: cardSide,
            emissive: [0, 0, 0],
            shininess: 44,
            shadowPlaneZ: 30,
          });
        }
      }
    }

    // Secondary Toolbars & Tabs (Z = +18 .. +2)
    mainStage.querySelectorAll<HTMLElement>(".cy-page-toolbar, .cy-page-tabs").forEach((bar) => {
      const br = measureInShell(bar, shell, cache);
      if (!br) return;
      pushRect(br, {
        zFront: 18,
        thickness: 16,
        radius: 14,
        bevel: 3,
        colorFront: sideChassisFront,
        colorSide: sideChassisSide,
        emissive: [0, 0, 0],
        shininess: 32,
        shadowPlaneZ: -44,
      });
    });

    // Inner Page Left Rail (Settings / Skills / MCP / Quick Chat, Z = +16 .. -2)
    const innerRail = mainStage.querySelector<HTMLElement>(
      ".cy-settings-rail, .cy-page-list-col, .cy-mcp-list-pane, .cy-quick-sb"
    );
    if (innerRail) {
      const ir = measureInShell(innerRail, shell, cache);
      if (ir) {
        pushRect(ir, {
          zFront: 16,
          thickness: 18,
          radius: 16,
          bevel: 3.5,
          colorFront: sideChassisFront,
          colorSide: sideChassisSide,
          emissive: [0, 0, 0],
          shininess: 30,
          shadowPlaneZ: -44,
        });
      }
    }

    // ---- TIER 3: Real 3D Modeled Scrolled Chat Bubbles & Page Cards (Front Z = 0) ----

    // 3A. Assistant Pillow Bubbles (22px thick sculpted 3D blocks, floating 22px above -44 monolith!)
    mainStage.querySelectorAll<HTMLElement>(".cy-msg-assistant-bubble").forEach((el) => {
      const r = measureInShell(el, shell, cache);
      const c = r ? clipToScrollAncestors(el, r, shell, cache) : null;
      if (!c) return;
      pushRect(c, {
        pad: 2.5,
        zFront: 0,
        thickness: 22,
        radius: 22,
        bevel: 3.0,
        colorFront: cardFront,
        colorSide: cardSide,
        emissive: [0, 0, 0],
        shininess: 38,
        shadowPlaneZ: -44,
      });
    });

    // 3B. User Accent Bubbles (32px thick glossy 3D sculpted gel capsules casting vivid colored shadows!)
    mainStage.querySelectorAll<HTMLElement>(".cy-msg-user-content").forEach((el) => {
      const r = measureInShell(el, shell, cache);
      const c = r ? clipToScrollAncestors(el, r, shell, cache) : null;
      if (!c) return;
      pushRect(c, {
        pad: 3,
        zFront: 0,
        thickness: 32,
        radius: 23,
        bevel: 3.2,
        colorFront: bubbleFront,
        colorSide: bubbleSide,
        emissive: scaleRgb(bub, isL ? 0.08 : 0.16),
        shininess: 72,
        shadowPlaneZ: -44,
        shadowColor: bubbleShadow,
      });
    });

    // 3C. Process pills & Code blocks inside Chat
    mainStage.querySelectorAll<HTMLElement>(".cy-process-group, .cy-chat-work-proposal").forEach((el) => {
      const r = measureInShell(el, shell, cache);
      const c = r ? clipToScrollAncestors(el, r, shell, cache) : null;
      if (!c) return;
      pushRect(c, {
        zFront: 0,
        thickness: 16,
        radius: 14,
        bevel: 3.5,
        colorFront: cardFront,
        colorSide: cardSide,
        emissive: [0, 0, 0],
        shininess: 34,
        shadowPlaneZ: -44,
      });
    });

    // 3D. All Page Cards (Plugins, Monitor KPIs, Run Rows, Work Cards, Settings Cards, Theme Cards)
    const cardSelector = [
      ".cy-plugin-card",
      ".cy-mp-kpi-card",
      ".cy-mp-thread-row",
      ".cy-work-card",
      ".cy-cu-session-card",
      ".cy-page-card",
      ".cy-card",
      ".cy-hook-row",
    ].join(", ");

    let cardCount = 0;
    mainStage.querySelectorAll<HTMLElement>(cardSelector).forEach((el) => {
      if (cardCount >= 40) return;
      // Skip nested cards inside another card
      if (el.parentElement?.closest(cardSelector)) return;
      const r = measureInShell(el, shell, cache);
      const c = r ? clipToScrollAncestors(el, r, shell, cache) : null;
      if (!c) return;
      cardCount++;
      const selected = el.classList.contains("is-selected") || el.classList.contains("is-live");
      pushRect(c, {
        pad: 2,
        zFront: 0,
        thickness: selected ? 28 : 22,
        radius: 18,
        bevel: 3.0,
        colorFront: selected
          ? [hubFrontRgb[0], hubFrontRgb[1], hubFrontRgb[2], 0.98]
          : cardFront,
        colorSide: selected
          ? [hubSideRgb[0], hubSideRgb[1], hubSideRgb[2], 1.0]
          : cardSide,
        emissive: selected ? scaleRgb(acc, 0.08) : [0, 0, 0],
        shininess: selected ? 52 : 36,
        shadowPlaneZ: -44,
        shadowColor: selected
          ? [acc[0] * 0.35, acc[1] * 0.35, acc[2] * 0.35, isL ? 0.26 : 0.56]
          : undefined,
      });
    });

    // ---- TIER 4: Floating Composer Console (Z = +48..+24) & 3D Cylindrical Send Orb (Z = +64..+48)! ----
    const composer = mainStage.querySelector<HTMLElement>(".cy-composer-shell.is-dot, .cy-composer-shell");
    if (composer) {
      const cr = measureInShell(composer, shell, cache);
      if (cr) {
        const focused = composer.classList.contains("is-focused");
        pushRect(cr, {
          pad: 2,
          zFront: focused ? 56 : 48,
          thickness: 24,
          radius: 26,
          bevel: 3.2,
          colorFront: chromeFront,
          colorSide: focused
            ? [hubSideRgb[0], hubSideRgb[1], hubSideRgb[2], 1.0]
            : chromeSide,
          emissive: focused ? scaleRgb(acc, 0.07) : [0, 0, 0],
          shininess: 48,
          shadowPlaneZ: -44,
        });
      }
      const sendBtn = composer.querySelector<HTMLElement>(".cy-composer-send");
      if (sendBtn) {
        const sbr = measureInShell(sendBtn, shell, cache);
        if (sbr) {
          const ready = sendBtn.classList.contains("is-ready");
          const focused = composer.classList.contains("is-focused");
          const baseZ = focused ? 56 : 48;
          const idleMix = mixRgb([chromeFront[0], chromeFront[1], chromeFront[2]], bub, isL ? 0.68 : 0.72);
          pushRect(sbr, {
            pad: 1,
            zFront: baseZ + (ready ? 20 : 16),
            thickness: ready ? 20 : 16,
            radius: Math.min(sbr.width, sbr.height) * 0.5 + 1,
            bevel: 3.4,
            colorFront: ready
              ? bubbleFront
              : [idleMix[0], idleMix[1], idleMix[2], 0.98],
            colorSide: bubbleSide,
            emissive: ready ? scaleRgb(bub, 0.26) : scaleRgb(bub, 0.12),
            shininess: 84,
            shadowPlaneZ: baseZ,
            shadowColor: bubbleShadow,
          });
        }
      }
    }
  }

  // 1D. Right Inspector solid 3D wing (if open & visible)
  const inspector = shell.querySelector<HTMLElement>(
    ".cy-keepalive-pane:not(.is-hidden) .cy-inspector:not(.is-collapsed)"
  );
  if (inspector) {
    const ir = measureInShell(inspector, shell, cache);
    if (ir && ir.width > 40) {
      pushRect(ir, {
        zFront: -22,
        thickness: 22,
        radius: 22,
        bevel: 4.5,
        colorFront: sideChassisFront,
        colorSide: sideChassisSide,
        emissive: [0, 0, 0],
        shininess: 30,
      });
    }
  }

  return meshes;
}
