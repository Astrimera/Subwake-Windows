// Art-Directed Multi-Part Parametric 3D Prefab Library & Stylized Multi-Topology Road Builders
// Monument Valley × Dancing Line × VALORANT craft — warm-cool architectural balance, zero boxy/wireframe art!

import { MAT } from './geometry.js';
import { hexColor, shadeColor, clamp, TAU } from './math.js';

export const PREFAB_CATALOG = [
  // Act I: Split Dusk Boulevard
  { kind: 'split_shophouse',      act: 1, name: 'Split 日式霓虹商铺', cat: '建筑' },
  { kind: 'tactical_apc',         act: 1, name: '战术装甲运输车',   cat: '路障' },
  { kind: 'street_kiosk',         act: 1, name: '暖光街头小亭',     cat: '路障' },
  { kind: 'highway_gantry',       act: 1, name: '都市龙门路牌架',   cat: '跨桥' },
  { kind: 'cyber_bollard',        act: 1, name: '街角石墩警示柱',   cat: '路障' },
  { kind: 'radianite_stack',      act: 1, name: '源晶木托货箱组',   cat: '路障' },
  { kind: 'sakura_planter',       act: 1, name: '暖灯绯樱街景花坛', cat: '建筑' },
  // Act II: Mediterranean Sandstone Ruins
  { kind: 'ruined_colonnade',     act: 2, name: '暖砂石柱廊废墟',   cat: '废墟' },
  { kind: 'broken_fortress_wall', act: 2, name: '陶瓦断壁绯红旗',   cat: '路障' },
  { kind: 'strata_cliff',         act: 2, name: '赭岩阶梯古崖',     cat: '地形' },
  { kind: 'smoldering_crater_prop', act: 2, name: '余烬火盆弹坑',   cat: '废墟' },
  { kind: 'cypress_tree',         act: 2, name: '地中海墨绿柏树',   cat: '自然' },
  // Act III: Phoenix Sunset Volcano Sanctuary
  { kind: 'basalt_columns',       act: 3, name: '六角玄武岩柱簇',   cat: '路障' },
  { kind: 'hanging_brazier_arch', act: 3, name: '青铜悬链烈焰拱',   cat: '跨桥' },
  { kind: 'obsidian_obelisk',     act: 3, name: '熔岩铭文方尖碑',   cat: '路障' },
  { kind: 'lava_vent',            act: 3, name: '地表熔岩裂口',     cat: '隐匿细节' },
  { kind: 'fire_wall_arch',       act: 3, name: '凤凰火墙圣门',     cat: '跨桥' },
  // Act IV: Golden-Hour Zen Sakura & Vermilion Sanctuary
  { kind: 'weeping_blossom_tree', act: 4, name: '层云绯樱古树',     cat: '自然' },
  { kind: 'stone_lantern',        act: 4, name: '暖砂石庭院灯笼',   cat: '路障' },
  { kind: 'bamboo_grove',         act: 4, name: '修长翠竹林簇',     cat: '自然' },
  { kind: 'jade_torii_arch',      act: 4, name: '朱漆鸟居神门',     cat: '跨桥' },
  { kind: 'shrine_pagoda',        act: 4, name: '三重朱漆古塔',     cat: '地标' },
  { kind: 'mossy_boulder_cluster', act: 4, name: '苔石溪岩堆',      cat: '路障' },
  { kind: 'sage_jade_barricade',  act: 4, name: '贤者翠玉晶障',     cat: '路障' },
  // Act V: Champions Royal Ivory-Gold Citadel
  { kind: 'floating_sky_island',  act: 5, name: '象牙浮空圣岛',     cat: '地形' },
  { kind: 'champions_v_wing',     act: 5, name: '冠军鎏金凯旋拱',   cat: '地标' },
  { kind: 'trophy_spire',         act: 5, name: '皇家金环圣殿柱',   cat: '地标' },
];

// Render a flat horizontal deck tailored cleanly to its road topology — ZERO ugly CAD wireframes!
export function addFlatDeck(mb, p, pal, localOrigin = false) {
  const ox = localOrigin ? p.cx : 0;
  const oy = localOrigin ? p.cy : 0;
  const oz = localOrigin ? p.cz : 0;
  const x0 = p.x0 - ox, y = p.y0 - oy, z0 = p.z0 - oz;
  const x1 = p.x1 - ox, z1 = p.z1 - oz;
  const zoneMode = p.zoneMode || 'viaduct';

  if (zoneMode === 'camouflaged') {
    // 100% curb-less, zero-emissive flush camouflaged surface blending naturally into terrain!
    const camoCol = pal.camoTop || pal.top;
    const hw = p.width * 0.5;
    const minX = p.dir === 0 ? Math.min(x0, x1) - (p.padStart ? hw : 0.2) : x0 - hw;
    const maxX = p.dir === 0 ? Math.max(x0, x1) + (p.padEnd ? hw : 0.2) : x0 + hw;
    const minZ = p.dir === 0 ? z0 - hw : Math.min(z0, z1) - (p.padEnd ? hw : 0.2);
    const maxZ = p.dir === 0 ? z0 + hw : Math.max(z0, z1) + (p.padStart ? hw : 0.2);
    const th = 0.20;
    mb.addBox((minX + maxX) * 0.5, y - th * 0.5, (minZ + maxZ) * 0.5, maxX - minX, th, maxZ - minZ, pal.camoSide || pal.base, 0, pal.rough, 0, 0, 0, camoCol, pal.camoMat ?? pal.topMat, 0.96);
    return;
  }

  if (zoneMode === 'open_plaza') {
    // Authentic matte architectural street / Zen travertine walkway / obsidian ceremonial plaza — NO neon wireframe!
    const hw = p.width * 0.5;
    const minX = p.dir === 0 ? Math.min(x0, x1) - (p.padStart ? hw : 0.2) : x0 - hw;
    const maxX = p.dir === 0 ? Math.max(x0, x1) + (p.padEnd ? hw : 0.2) : x0 + hw;
    const minZ = p.dir === 0 ? z0 - hw : Math.min(z0, z1) - (p.padEnd ? hw : 0.2);
    const maxZ = p.dir === 0 ? z0 + hw : Math.max(z0, z1) + (p.padStart ? hw : 0.2);
    const th = 0.24;
    const cx = (minX + maxX) * 0.5, cz = (minZ + maxZ) * 0.5;
    const sx = maxX - minX, sz = maxZ - minZ;
    const plazaTop = pal.plazaTop || pal.top;
    const plazaMat = pal.plazaMat ?? pal.topMat;
    mb.addBeveledBlock(cx, y - th * 0.5, cz, sx, th, sz, 0.04, pal.base, 0, pal.rough, plazaTop, plazaMat, plazaMat);
    // Subtle matte/metallic architectural side curb border (e.g. sandstone curb or satin gold marble inlay — zero neon CAD!)
    if (pal.plazaCurb) {
      const curbMat = pal.plazaCurbMat ?? MAT.STONE;
      const curbEm = pal.plazaCurbEm || 0;
      const curbR = curbMat === MAT.BRASS ? 0.24 : 0.72;
      const cw = 0.20, ch = 0.05;
      for (const sd of [-1, 1]) {
        if (p.dir === 0) {
          mb.addBox(cx, y + ch * 0.3, cz + sd * (hw - cw * 0.5), sx, ch, cw, pal.plazaCurb, curbEm, curbR, 0, 0, 0, null, curbMat);
        } else {
          mb.addBox(cx + sd * (hw - cw * 0.5), y + ch * 0.3, cz, cw, ch, sz, pal.plazaCurb, curbEm, curbR, 0, 0, 0, null, curbMat);
        }
      }
    }
    // Subtle matte natural centerline stones (Act I road dashes / Act IV Zen flagstones / Act V gold inlay)
    if (pal.plazaDash) {
      const span = p.dir === 0 ? sx : sz;
      const count = Math.max(1, Math.floor(span / 2.6));
      const dashMat = pal.plazaDashMat ?? MAT.STONE;
      for (let i = 0; i < count; i++) {
        const off = -span * 0.5 + (i + 0.5) * (span / count);
        const dx = p.dir === 0 ? off : 0, dz = p.dir === 1 ? off : 0;
        const dw = p.dir === 0 ? 1.15 : 0.26, dl = p.dir === 1 ? 1.15 : 0.26;
        mb.addBox(cx + dx, y + 0.015, cz + dz, dw, 0.03, dl, pal.plazaDash, pal.plazaDashEm || 0, dashMat === MAT.BRASS ? 0.24 : 0.65, 0, 0, 0, null, dashMat);
      }
    }
    return;
  }

  const skirt = localOrigin ? 0 : (zoneMode === 'sky_bridge' ? 0 : zoneMode === 'sunken_trench' ? 5.5 : 8.5);
  mb.addSlopedDeck(
    x0, y, z0, x1, y, z1,
    p.dir, p.width, p.thickness,
    pal.base, pal.top, pal.trim,
    pal.em, pal.rough, pal.mat, pal.topMat, pal.trimEm,
    p.padStart, p.padEnd, skirt
  );

  // Sculpted stone/steel bridge support piers under static viaduct spans
  if (!localOrigin && zoneMode === 'viaduct') {
    const spanLen = p.dir === 0 ? Math.abs(x1 - x0) : Math.abs(z1 - z0);
    if (spanLen > 5.5) {
      const mx = (x0 + x1) * 0.5, mz = (z0 + z1) * 0.5;
      mb.addBox(mx, y - 5.2, mz, p.width * 0.56, 7.2, p.width * 0.56, shadeColor(pal.base, 0.88), 0, 0.72, 0, 0, 0, null, pal.mat);
      mb.addBox(mx, y - 1.5, mz, p.width * 0.80, 0.42, p.width * 0.80, shadeColor(pal.top, 0.9), 0, 0.5, 0, 0, 0, null, MAT.STONE);
    }
  }
}

// Dispatches any of the 24 richly sculpted multi-part 3D prefabs cleanly at (x, y, z)
export function buildPrefab(mb, kind, x, y, z, rotY = 0, scale = 1.0, opts = {}, rng = Math.random) {
  const s = clamp(scale, 0.35, 3.0);
  const tp = (lx, ly, lz) => mb._tp(lx * s, ly * s, lz * s, x, y, z, 0, rotY, 0);
  const addLocalBox = (lx, ly, lz, sx, sy, sz, col, em = 0, rough = 0.55, rY = 0, rX = 0, rZ = 0, topCol = null, matId = 0) => {
    const p = tp(lx, ly, lz);
    mb.addBox(p[0], p[1], p[2], sx * s, sy * s, sz * s, col, em, rough, rotY + rY, rX, rZ, topCol, matId);
  };
  const addLocalCyl = (lx, ly, lz, rb, rt, h, sides, col, em = 0, rough = 0.55, rX = 0, rY = 0, rZ = 0, matId = 0) => {
    const p = tp(lx, ly, lz);
    mb.addCylinder(p[0], p[1], p[2], rb * s, rt * s, h * s, sides, col, em, rough, rX, rotY + rY, rZ, matId);
  };
  const addLocalOct = (lx, ly, lz, rx, ry, rz, col, em = 0, rough = 0.25) => {
    const p = tp(lx, ly, lz);
    mb.addOctahedron(p[0], p[1], p[2], rx * s, ry * s, rz * s, col, em, rough);
  };

  const accent = opts.accent || (rng() < 0.5 ? hexColor('#ff3b5c') : hexColor('#29dcf2'));

  switch (kind) {
    // ==================== ACT I: GOLDEN SUNSET TOKYO-SPLIT ====================
    case 'split_shophouse': {
      // Rich Tokyo-Split machiya shophouse: dark stone plinth, warm lantern storefront, wooden cornice & balcony, pitched tiled roof!
      const w = 5.5, d = 5.0, h = 10.2 + (opts.extraH || 0);
      const baseSlate = hexColor('#363f54'), plaster = hexColor('#ebe0ce'), wood = hexColor('#6b4838');
      const roofCol = hexColor('#293142'), frameCol = hexColor('#232836'), warmWin = hexColor('#ffc06b');
      // Ground shopfront plinth & recessed warm window bay with wooden mullions
      addLocalBox(0, 1.75, 0, w, 3.5, d, baseSlate, 0, 0.60, 0, 0, 0, hexColor('#525d73'), MAT.STONE);
      addLocalBox(0, 1.65, d * 0.48, w * 0.72, 2.05, 0.16, frameCol, 0, 0.45);
      addLocalBox(0, 1.65, d * 0.50, w * 0.64, 1.78, 0.12, warmWin, 0.62, 0.25);
      for (const mx of [-w * 0.16, 0, w * 0.16]) {
        addLocalBox(mx, 1.65, d * 0.53, 0.11, 1.85, 0.14, wood, 0, 0.62, 0, 0, 0, null, MAT.WOOD);
      }
      // Warm crimson-terracotta storefront awning + hanging glowing izakaya lanterns!
      addLocalBox(0, 3.28, d * 0.5 + 0.72, w * 0.98, 0.22, 1.62, hexColor('#b33b36'), 0, 0.54, 0, 0.34, 0, null, MAT.ROOF);
      for (const lx of [-w * 0.36, 0, w * 0.36]) {
        addLocalCyl(lx, 2.75, d * 0.5 + 1.18, 0.17, 0.17, 0.44, 8, hexColor('#ff6242'), 1.15, 0.25);
      }
      // Warm cream plaster upper story + timber belt cornice + slatted wooden balconies
      const upH = h - 3.5;
      addLocalBox(0, 3.5 + upH * 0.5, -0.16, w * 0.90, upH, d * 0.86, plaster, 0, 0.74, 0, 0, 0, shadeColor(plaster, 1.04), MAT.BRICK);
      addLocalBox(0, 3.65, -0.16, w * 0.96, 0.28, d * 0.92, wood, 0, 0.66, 0, 0, 0, null, MAT.WOOD);
      for (const wy of [5.5, 8.0]) {
        if (wy > h - 1.2) break;
        // Balcony floor + wooden railing bar
        addLocalBox(0, wy - 0.72, d * 0.44, w * 0.78, 0.16, 0.62, wood, 0, 0.66, 0, 0, 0, null, MAT.WOOD);
        addLocalBox(0, wy - 0.22, d * 0.70, w * 0.76, 0.10, 0.10, wood, 0, 0.66, 0, 0, 0, null, MAT.WOOD);
        for (const wx of [-w * 0.22, w * 0.22]) {
          addLocalBox(wx, wy, d * 0.37, 1.32, 1.18, 0.18, frameCol, 0, 0.45);
          addLocalBox(wx, wy, d * 0.40, 1.06, 0.92, 0.12, warmWin, 0.52, 0.25);
        }
      }
      // Pitched slate-tiled roof with curved eaves, ridge beam & timber gable trim!
      addLocalBox(0, h + 0.48,  d * 0.18, w * 1.10, 0.28, d * 0.66, roofCol, 0, 0.52, 0,  0.38, 0, null, MAT.ROOF);
      addLocalBox(0, h + 0.48, -d * 0.32, w * 1.10, 0.28, d * 0.66, roofCol, 0, 0.52, 0, -0.38, 0, null, MAT.ROOF);
      addLocalBox(0, h + 1.14, -0.07,     w * 1.14, 0.30, 0.46,     shadeColor(roofCol, 1.2), 0, 0.5, 0, 0, 0, null, MAT.ROOF);
      // Sleek hanging vertical neon shop sign on iron brackets
      addLocalBox(w * 0.50 + 0.28, 5.8, d * 0.2, 0.56, 0.12, 0.12, frameCol, 0, 0.4);
      addLocalBox(w * 0.50 + 0.28, 7.6, d * 0.2, 0.56, 0.12, 0.12, frameCol, 0, 0.4);
      addLocalBox(w * 0.50 + 0.65, 6.7, d * 0.2, 0.24, 3.0, 0.78, frameCol, 0, 0.4);
      addLocalBox(w * 0.50 + 0.65, 6.7, d * 0.2, 0.30, 2.5, 0.54, accent, 1.25, 0.2);
      break;
    }

    case 'sakura_planter': {
      // Tokyo-Split sidewalk sandstone planter with blossoming pink sakura tree & warm brass streetlamp!
      const stone = hexColor('#d4cab8'), soil = hexColor('#4a392d'), bark = hexColor('#52362a');
      const rose = hexColor('#e88fa9'), sakura = hexColor('#ffbdd0'), cream = hexColor('#fff0f5');
      addLocalBox(0, 0.36, 0, 2.35, 0.72, 2.35, stone, 0, 0.72, 0, 0, 0, hexColor('#ebe2d3'), MAT.STONE);
      addLocalBox(0, 0.66, 0, 1.92, 0.18, 1.92, soil, 0, 0.88);
      // Graceful street sakura sapling
      addLocalCyl(-0.22, 1.85, 0, 0.20, 0.12, 2.3, 6, bark, 0, 0.85, 0.08, 0, -0.1, MAT.WOOD);
      for (const [bx, by, bz, rx, ry, rz, col] of [
        [-0.35, 3.25,  0.05, 1.25, 0.72, 1.20, sakura],
        [ 0.35, 2.95, -0.35, 0.92, 0.58, 0.90, rose],
        [-0.55, 3.65, -0.25, 0.86, 0.52, 0.84, cream],
      ]) {
        const p = tp(bx, by, bz);
        mb.addFacetedBlob(p[0], p[1], p[2], rx * s, ry * s, rz * s, col, 0, 0.74, rng, 0.14);
      }
      // Warm dusk brass streetlamp rising beside the planter
      addLocalCyl(0.88, 2.4, 0.75, 0.10, 0.08, 4.8, 6, hexColor('#2d3647'), 0, 0.42, 0, 0, 0, MAT.BRASS);
      addLocalBox(0.55, 4.72, 0.75, 0.72, 0.12, 0.14, hexColor('#2d3647'), 0, 0.42);
      addLocalOct(0.24, 4.52, 0.75, 0.24, 0.28, 0.24, hexColor('#ffd280'), 1.55, 0.18);
      break;
    }

    case 'tactical_apc': {
      // Crisp stylized two-tone ivory-sandstone & navy armored van with sloped tinted glass cabin!
      const upper = hexColor('#dfd7c8'), lower = hexColor('#2f3d54'), tire = hexColor('#1c2029');
      addLocalBox(0, 0.60, 0, 3.7, 0.52, 1.82, lower, 0, 0.52);
      for (const wx of [-1.15, 1.15]) {
        for (const wz of [-0.94, 0.94]) {
          addLocalCyl(wx, 0.42, wz, 0.42, 0.42, 0.28, 10, tire, 0, 0.85, Math.PI * 0.5, 0, 0, MAT.STONE);
          addLocalCyl(wx, 0.42, wz * 1.08, 0.20, 0.20, 0.08, 8, hexColor('#a8b0bd'), 0, 0.32, Math.PI * 0.5, 0, 0, MAT.BRASS);
        }
      }
      addLocalBox(-0.32, 1.18, 0, 2.9, 0.88, 1.88, upper, 0, 0.44, 0, 0, 0, shadeColor(upper, 1.06), MAT.DEFAULT);
      addLocalBox( 1.32, 1.00, 0, 1.12, 0.62, 1.80, upper, 0, 0.44, 0, 0, -0.18, null, MAT.DEFAULT);
      addLocalBox( 0.98, 1.44, 0, 0.44, 0.46, 1.62, hexColor('#24384f'), 0.25, 0.14, 0, 0, 0.48, null, MAT.PIANO);
      addLocalBox(-0.25, 1.68, 0, 1.25, 0.16, 1.45, lower, 0, 0.45);
      addLocalBox( 0.10, 1.82, 0, 0.20, 0.14, 1.05, accent, 1.3, 0.2);
      addLocalBox( 1.89, 0.90, -0.60, 0.10, 0.18, 0.34, hexColor('#ffe6a3'), 1.45, 0.15);
      addLocalBox( 1.89, 0.90,  0.60, 0.10, 0.18, 0.34, hexColor('#ffe6a3'), 1.45, 0.15);
      addLocalBox(-1.80, 0.98, 0, 0.10, 0.16, 1.45, hexColor('#ff3352'), 1.35, 0.2);
      break;
    }

    case 'street_kiosk': {
      // Cozy Tokyo-Split street stall with cream timber body, crimson-striped canopy & warm glowing lantern!
      const wood = hexColor('#6e4b3a'), cream = hexColor('#e8decb'), awning = hexColor('#c43b3b');
      addLocalBox(0, 0.12, 0, 2.4, 0.24, 1.85, hexColor('#525c6e'), 0, 0.68, 0, 0, 0, null, MAT.STONE);
      addLocalBox(0, 1.18, -0.16, 2.05, 1.95, 1.30, cream, 0, 0.72, 0, 0, 0, null, MAT.BRICK);
      addLocalBox(0, 0.65, -0.16, 2.10, 0.85, 1.34, wood, 0, 0.68, 0, 0, 0, null, MAT.WOOD);
      addLocalBox(0, 1.08, 0.56, 2.05, 0.14, 0.46, wood, 0, 0.62, 0, 0, 0, null, MAT.WOOD);
      addLocalBox(0, 1.65, 0.50, 1.55, 0.62, 0.12, hexColor('#ffca7a'), 0.85, 0.25);
      addLocalBox(0, 2.42, 0.10, 2.55, 0.20, 2.15, awning, 0, 0.55, 0, 0.18, 0, null, MAT.ROOF);
      addLocalCyl(-0.85, 2.12, 0.98, 0.16, 0.16, 0.38, 8, hexColor('#ff5545'), 1.15, 0.25);
      addLocalCyl( 0.85, 2.12, 0.98, 0.16, 0.16, 0.38, 8, hexColor('#ff5545'), 1.15, 0.25);
      break;
    }

    case 'highway_gantry': {
      const span = opts.span || 11.2, h = opts.height || 6.2;
      const steel = hexColor('#3d495e'), trim = hexColor('#6d7c96');
      const half = span * 0.5;
      for (const sd of [-1, 1]) {
        addLocalBox(sd * half, h * 0.5, 0, 0.52, h, 0.52, steel, 0, 0.5, 0, 0, 0, null, MAT.BRASS);
        addLocalBox(sd * half, 0.35, 0, 0.92, 0.7, 0.92, hexColor('#c9c0b1'), 0, 0.7, 0, 0, 0, null, MAT.STONE);
      }
      addLocalBox(0, h - 0.18, -0.20, span + 0.8, 0.22, 0.22, trim, 0, 0.45, 0, 0, 0, null, MAT.BRASS);
      addLocalBox(0, h - 0.18,  0.20, span + 0.8, 0.22, 0.22, trim, 0, 0.45, 0, 0, 0, null, MAT.BRASS);
      addLocalBox(0, h + 0.52, 0, span + 0.8, 0.20, 0.56, steel, 0, 0.48);
      addLocalBox(-span * 0.22, h + 0.22, 0.36, 3.2, 1.48, 0.16, hexColor('#1f384d'), 0, 0.4);
      addLocalBox(-span * 0.22, h + 0.22, 0.46, 2.8, 1.06, 0.08, hexColor('#40e8ff'), 1.05, 0.2);
      addLocalBox( span * 0.22, h + 0.22, 0.36, 2.8, 1.48, 0.16, hexColor('#451c29'), 0, 0.4);
      addLocalBox( span * 0.22, h + 0.22, 0.46, 2.4, 1.06, 0.08, hexColor('#ff425e'), 1.10, 0.2);
      break;
    }

    case 'cyber_bollard': {
      addLocalBox(0, 0.42, 0, 1.85, 0.84, 0.65, hexColor('#c7bfb0'), 0, 0.72, 0, 0, 0, hexColor('#dfd8ca'), MAT.STONE);
      addLocalBox(0, 0.68, 0, 1.88, 0.14, 0.68, hexColor('#e8384f'), 0.45, 0.35);
      for (const ox of [-0.62, 0.62]) {
        addLocalCyl(ox, 0.62, 0.48, 0.12, 0.10, 1.24, 8, hexColor('#364154'), 0, 0.45, 0, 0, 0, MAT.BRASS);
        addLocalCyl(ox, 1.05, 0.48, 0.13, 0.13, 0.22, 8, hexColor('#ffb545'), 1.15, 0.2);
      }
      break;
    }

    case 'radianite_stack': {
      const crate = (lx, ly, lz, sc, rY) => {
        addLocalBox(lx, ly + 0.72 * sc, lz, 1.45 * sc, 1.45 * sc, 1.45 * sc, hexColor('#344254'), 0, 0.48, rY, 0, 0, hexColor('#4d5f75'), MAT.STONE);
        addLocalBox(lx, ly + 0.72 * sc, lz, 1.50 * sc, 0.22 * sc, 1.06 * sc, hexColor('#2ee89b'), 1.1, 0.22, rY);
        addLocalBox(lx, ly + 0.72 * sc, lz, 1.06 * sc, 0.22 * sc, 1.50 * sc, hexColor('#2ee89b'), 1.1, 0.22, rY);
      };
      addLocalBox(0, 0.1, 0, 2.9, 0.2, 1.9, hexColor('#7a593e'), 0, 0.78, 0, 0, 0, null, MAT.WOOD);
      crate(-0.68, 0.2, 0.05, 0.86, 0.08);
      crate( 0.68, 0.2, -0.06, 0.82, -0.1);
      crate( 0.02, 1.45, 0, 0.78, 0.28);
      break;
    }

    // ==================== ACT II: MEDITERRANEAN GOLDEN-OCHRE SANDSTONE & TERRACOTTA RUINS ====================
    case 'ruined_colonnade': {
      // Sculpted warm golden-ochre Ascent/Mediterranean sandstone twin-column ruin with broken lintel & terracotta trim!
      const stone = hexColor('#d6ae7e'), dark = hexColor('#7a5948'), cap = hexColor('#ecd2ac'), tile = hexColor('#b84b39');
      addLocalBox(0, 0.38, 0, 2.2, 0.76, 2.2, dark, 0, 0.76, 0, 0, 0, stone, MAT.STONE);
      const h = 3.4 + (opts.extraH || 0);
      addLocalCyl(0, 0.76 + h * 0.5, 0, 0.56, 0.46, h, 8, stone, 0, 0.68, 0, 0, 0, MAT.STONE);
      // Stepped classical capital + partial lintel cornice with terracotta roof tiles!
      addLocalBox(0, 0.76 + h, 0, 1.25, 0.36, 1.25, cap, 0, 0.70, 0, 0, 0, null, MAT.STONE);
      addLocalBox(0.32, 0.76 + h + 0.36, 0, 1.85, 0.32, 1.15, tile, 0, 0.58, 0, 0, -0.08, null, MAT.ROOF);
      // Fallen weathered drum + glowing warm fire brazier bowl
      addLocalCyl(1.05, 0.44, 0.85, 0.40, 0.38, 1.25, 8, shadeColor(stone, 0.90), 0, 0.74, 1.42, 0.5, 0.2, MAT.STONE);
      addLocalCyl(-0.92, 0.85, 0.72, 0.24, 0.40, 0.42, 7, hexColor('#4a3c3a'), 0, 0.45, 0, 0, 0, MAT.BRASS);
      addLocalOct(-0.92, 1.15, 0.72, 0.26, 0.36, 0.26, hexColor('#ff8430'), 1.45, 0.18);
      break;
    }

    case 'broken_fortress_wall': {
      // Sun-baked ochre sandstone & terracotta parapet wall with crimson-gold banner & arched niche!
      const stone = hexColor('#cfa374'), trim = hexColor('#ead0aa'), tile = hexColor('#b84937'), banner = hexColor('#d9263e');
      addLocalBox(0, 1.45, 0, 3.0, 2.9, 1.12, stone, 0, 0.72, 0, 0, 0, trim, MAT.STONE);
      addLocalBox(0, 0.28, 0, 3.25, 0.56, 1.32, hexColor('#7a5a48'), 0, 0.78, 0, 0, 0, stone, MAT.STONE);
      // Stepped crenellations & terracotta tile coping
      addLocalBox(-0.88, 3.25, 0, 1.05, 0.85, 1.06, stone, 0, 0.72, 0, 0, 0.05, trim, MAT.STONE);
      addLocalBox(-0.88, 3.74, 0, 1.16, 0.24, 1.22, tile, 0, 0.56, 0, 0.14, 0.05, null, MAT.ROOF);
      addLocalBox( 0.85, 3.05, 0, 0.92, 0.55, 1.02, trim, 0, 0.72, 0, 0, -0.08, null, MAT.STONE);
      // Hanging crimson banner with antique gold trim bar & warm brazier torch!
      addLocalBox(0, 2.48, 0.62, 1.05, 0.14, 0.14, hexColor('#e0ae48'), 0.2, 0.3, 0, 0, 0, null, MAT.BRASS);
      addLocalBox(0, 1.52, 0.60, 0.84, 1.85, 0.08, banner, 0.12, 0.66);
      addLocalCyl(0.95, 3.45, 0.15, 0.16, 0.26, 0.35, 6, hexColor('#4a3c3a'), 0, 0.42, 0, 0, 0, MAT.BRASS);
      addLocalOct(0.95, 3.72, 0.15, 0.20, 0.30, 0.20, hexColor('#ff8a36'), 1.5, 0.2);
      break;
    }

    case 'strata_cliff': {
      // Sun-baked Monument Valley terracotta / ochre / warm-sandstone terraced cliff mesa!
      const c0 = opts.colBot || hexColor('#7a5343');
      const c1 = opts.colMid || hexColor('#b87c54');
      const c2 = opts.colTop || hexColor('#dfb688');
      addLocalCyl(0, 1.4, 0, 3.8, 3.3, 2.8, 7, c0, 0, 0.84, 0, 0.15, 0, MAT.STONE);
      addLocalCyl(0.35, 3.6, -0.25, 2.75, 2.35, 2.0, 7, c1, 0, 0.80, 0, 0.55, 0, MAT.STONE);
      addLocalCyl(-0.2, 5.2, 0.2, 1.75, 1.45, 1.4, 7, c2, 0, 0.76, 0, 0.95, 0, MAT.STONE);
      break;
    }

    case 'smoldering_crater_prop': {
      const rock = hexColor('#6e5144'), ash = hexColor('#b38b67');
      addLocalCyl(0, 0.22, 0, 1.75, 1.25, 0.44, 7, rock, 0, 0.85, 0, 0, 0, MAT.STONE);
      addLocalBox(-0.75, 0.52, 0.3, 0.72, 0.65, 0.62, ash, 0, 0.8, 0.3, 0.2, -0.3, null, MAT.STONE);
      addLocalBox( 0.72, 0.44, -0.35, 0.65, 0.55, 0.58, rock, 0, 0.8, -0.4, -0.15, 0.25, null, MAT.STONE);
      addLocalOct(0, 0.42, 0, 0.44, 0.26, 0.44, hexColor('#ff5e24'), 1.55, 0.2);
      break;
    }

    case 'cypress_tree': {
      // Iconic slender Mediterranean dark-emerald cypress tree in warm terracotta/sandstone planter — Ascent silhouette!
      const stone = hexColor('#d4aa7c'), bark = hexColor('#523a2c');
      const pineDeep = hexColor('#224a42'), pineMid = hexColor('#2d6150'), pineLit = hexColor('#427a58');
      addLocalCyl(0, 0.38, 0, 0.75, 0.92, 0.76, 7, stone, 0, 0.74, 0, 0, 0, MAT.STONE);
      addLocalCyl(0, 1.15, 0, 0.20, 0.16, 1.1, 6, bark, 0, 0.85, 0, 0, 0, MAT.WOOD);
      addLocalCyl(0, 2.35, 0, 0.95, 0.78, 1.9, 7, pineDeep, 0, 0.78, 0, 0.2, 0, MAT.GRASS);
      addLocalCyl(0, 3.95, 0, 0.78, 0.50, 1.8, 7, pineMid,  0, 0.76, 0, 0.6, 0, MAT.GRASS);
      addLocalCyl(0, 5.45, 0, 0.50, 0.08, 1.6, 7, pineLit,  0, 0.74, 0, 1.0, 0, MAT.GRASS);
      break;
    }

    // ==================== ACT III: PHOENIX SUNSET VOLCANIC SANCTUARY ====================
    case 'basalt_columns': {
      const dark = hexColor('#2d2030'), rim = hexColor('#5c343d'), ember = hexColor('#ff6a1a');
      const cols = [
        [0, 0, 0.56, 3.6], [-0.82, 0.28, 0.44, 2.4], [0.78, -0.25, 0.46, 2.9],
        [-0.35, -0.82, 0.42, 1.9], [0.45, 0.78, 0.40, 2.2],
      ];
      for (let i = 0; i < cols.length; i++) {
        const [lx, lz, r, h] = cols[i];
        addLocalCyl(lx, h * 0.5, lz, r, r * 0.94, h, 6, i % 2 === 0 ? dark : rim, 0.04, 0.72, 0, i * 0.4, 0, MAT.LAVA_ROCK);
      }
      addLocalBox(0, 0.14, 0, 1.5, 0.26, 1.5, ember, 1.45, 0.2);
      break;
    }

    case 'hanging_brazier_arch': {
      const span = opts.span || 8.6, h = opts.height || 8.6;
      const obs = hexColor('#2e1f2d'), brass = hexColor('#d49a45'), fire = hexColor('#ff731c');
      const half = span * 0.5;
      for (const sd of [-1, 1]) {
        addLocalBox(sd * half, h * 0.48, 0, 1.05, h * 0.96, 1.05, obs, 0.04, 0.5, 0, 0, 0, null, MAT.LAVA_ROCK);
        addLocalBox(sd * (half - 0.52), h * 0.48, 0, 0.18, h * 0.82, 0.35, brass, 0.25, 0.28, 0, 0, 0, null, MAT.BRASS);
        addLocalCyl(sd * (half - 1.35), h - 1.15, 0, 0.06, 0.06, 1.7, 6, hexColor('#423440'), 0, 0.4, 0, 0, 0, MAT.BRASS);
        addLocalCyl(sd * (half - 1.35), h - 2.15, 0, 0.28, 0.52, 0.48, 8, brass, 0.12, 0.3, 0, 0, 0, MAT.BRASS);
        addLocalOct(sd * (half - 1.35), h - 1.72, 0, 0.32, 0.45, 0.32, fire, 1.65, 0.15);
      }
      addLocalBox(0, h - 0.1, 0, span + 1.2, 0.72, 0.92, obs, 0.06, 0.45, 0, 0, 0, null, MAT.LAVA_ROCK);
      addLocalBox(0, h - 0.1, 0, span * 0.85, 0.24, 1.04, hexColor('#ffd054'), 1.35, 0.2);
      break;
    }

    case 'obsidian_obelisk': {
      // Sculpted volcanic basalt stele with antique bronze collars & deep ember runic core (no white candle tips!)
      const obs = hexColor('#2b1e2c'), brass = hexColor('#cf9540'), fire = hexColor('#ff5e18');
      addLocalBox(0, 0.30, 0, 1.85, 0.60, 1.85, hexColor('#422a38'), 0.03, 0.62, 0, 0, 0, brass, MAT.STONE);
      addLocalCyl(0, 2.05, 0, 0.66, 0.34, 2.95, 6, obs, 0.02, 0.52, 0, 0, 0, MAT.STONE);
      addLocalCyl(0, 1.55, 0, 0.64, 0.64, 0.20, 6, brass, 0.15, 0.26, 0, 0, 0, MAT.BRASS);
      addLocalCyl(0, 2.85, 0, 0.48, 0.48, 0.18, 6, brass, 0.15, 0.26, 0, 0, 0, MAT.BRASS);
      addLocalBox(0, 2.18, 0, 0.68, 1.05, 0.16, fire, 1.25, 0.2);
      addLocalBox(0, 2.18, 0, 0.16, 1.05, 0.68, fire, 1.25, 0.2);
      addLocalOct(0, 3.85, 0, 0.30, 0.48, 0.30, hexColor('#ff6e1f'), 1.35, 0.2);
      break;
    }

    case 'lava_vent': {
      addLocalCyl(0, 0.06, 0, 1.35, 0.95, 0.14, 6, hexColor('#36202a'), 0, 0.74, 0, 0, 0, MAT.LAVA_ROCK);
      addLocalOct(0, 0.10, 0, 0.55, 0.09, 0.55, hexColor('#ff6a1a'), 1.55, 0.2);
      break;
    }

    case 'fire_wall_arch': {
      const span = opts.span || 8.0, h = opts.height || 9.2;
      mb.addFireWallArch(x, y, z, span * s, h * s, rotY);
      break;
    }

    // ==================== ACT IV: GOLDEN-HOUR ZEN SAKURA & VERMILION SANCTUARY ====================
    case 'weeping_blossom_tree': {
      // ZERO emissive blowout! Warm chestnut trunk + layered rose-pink / blush / sakura-cream cloud puffs!
      const bark = hexColor('#52362a'), limb = hexColor('#634334');
      const roseDeep = hexColor('#e08ba6'), sakuraMid = hexColor('#ffb7ca'), blushTop = hexColor('#fff0f4');
      addLocalCyl(0, 0.35, 0, 0.58, 0.34, 0.72, 6, bark, 0, 0.88, 0, 0, 0, MAT.WOOD);
      addLocalCyl(0.08, 1.55, 0, 0.34, 0.20, 2.35, 6, bark, 0, 0.88, 0.06, 0, -0.08, MAT.WOOD);
      addLocalCyl( 0.65, 2.65, 0.22, 0.16, 0.08, 1.65, 5, limb, 0, 0.88, 0.20, 0, -0.52, MAT.WOOD);
      addLocalCyl(-0.58, 2.55,-0.22, 0.15, 0.08, 1.55, 5, limb, 0, 0.88,-0.22, 0,  0.48, MAT.WOOD);
      addLocalCyl( 0.05, 2.85,-0.52, 0.13, 0.07, 1.35, 5, limb, 0, 0.88,-0.46, 0,  0.08, MAT.WOOD);
      for (const [bx, by, bz, rx, ry, rz, col] of [
        [ 0.0,  3.75,  0.0,  1.85, 0.95, 1.80, sakuraMid],
        [ 1.25, 3.15,  0.45, 1.45, 0.82, 1.35, roseDeep],
        [-1.15, 3.10, -0.45, 1.40, 0.80, 1.35, sakuraMid],
        [ 0.15, 4.35, -0.20, 1.30, 0.74, 1.25, blushTop],
        [ 0.95, 3.85, -0.65, 1.15, 0.68, 1.15, blushTop],
        [-0.75, 3.75,  0.65, 1.10, 0.66, 1.10, roseDeep],
      ]) {
        const p = tp(bx, by, bz);
        mb.addFacetedBlob(p[0], p[1], p[2], rx * s, ry * s, rz * s, col, 0.0, 0.76, rng, 0.14);
      }
      // Fallen sakura petals scattered gently beneath the trunk
      for (const [px, pz, pw] of [[1.15, 0.65, 0.48], [-1.05, 0.82, 0.42], [0.55, -1.18, 0.45], [-0.85, -0.75, 0.36]]) {
        addLocalBox(px, 0.03, pz, pw, 0.03, pw * 0.78, sakuraMid, 0, 0.8, px * 1.3);
      }
      break;
    }

    case 'shrine_pagoda': {
      // Classic 3-tiered Japanese Kyoto Shrine Pagoda with vermilion lacquered walls, white plaster & upturned charcoal tiled eaves!
      const vermilion = hexColor('#c9392b'), plaster = hexColor('#f0e8d8'), roof = hexColor('#242c38'), gold = hexColor('#f2c44d');
      addLocalBox(0, 0.48, 0, 5.2, 0.96, 5.2, hexColor('#8c8578'), 0, 0.78, 0, 0, 0, hexColor('#cfc6b4'), MAT.STONE);
      const tiers = [
        { y0: 0.96, w: 3.8, h: 2.3, rw: 5.4 },
        { y0: 3.45, w: 3.0, h: 2.0, rw: 4.4 },
        { y0: 5.65, w: 2.2, h: 1.7, rw: 3.5 },
      ];
      for (const t of tiers) {
        addLocalBox(0, t.y0 + t.h * 0.5, 0, t.w, t.h, t.w, plaster, 0, 0.74, 0, 0, 0, null, MAT.BRICK);
        // Corner vermilion columns & warm shoji paper window glow
        for (const cx of [-t.w * 0.48, t.w * 0.48]) {
          for (const cz of [-t.w * 0.48, t.w * 0.48]) {
            addLocalBox(cx, t.y0 + t.h * 0.5, cz, 0.26, t.h + 0.08, 0.26, vermilion, 0, 0.5, 0, 0, 0, null, MAT.WOOD);
          }
        }
        addLocalBox(0, t.y0 + t.h * 0.5, t.w * 0.51, t.w * 0.38, t.h * 0.52, 0.08, hexColor('#ffd07a'), 0.65, 0.25);
        // Sweeping tiered charcoal roof cap with subtle upturned eaves
        addLocalBox(0, t.y0 + t.h + 0.14, 0, t.rw, 0.24, t.rw, roof, 0, 0.52, 0, 0, 0, null, MAT.ROOF);
        addLocalCyl(0, t.y0 + t.h + 0.42, 0, t.rw * 0.62, t.w * 0.52, 0.48, 4, roof, 0, 0.52, 0, Math.PI * 0.25, 0, MAT.ROOF);
      }
      // Golden Sorin temple finial spire
      addLocalCyl(0, 8.95, 0, 0.14, 0.06, 2.2, 6, gold, 0.45, 0.22, 0, 0, 0, MAT.BRASS);
      addLocalOct(0, 10.15, 0, 0.26, 0.38, 0.26, gold, 0.85, 0.2);
      break;
    }

    case 'stone_lantern': {
      // Warm cream carved sandstone Tōrō lantern with cozy golden candle core!
      const stone = hexColor('#d6cbb8'), cap = hexColor('#7a756b'), glow = hexColor('#ffcb6b');
      addLocalCyl(0, 0.18, 0, 0.62, 0.52, 0.36, 6, stone, 0, 0.78, 0, 0, 0, MAT.STONE);
      addLocalCyl(0, 0.88, 0, 0.22, 0.19, 1.12, 6, stone, 0, 0.76, 0, 0, 0, MAT.STONE);
      addLocalBox(0, 1.52, 0, 0.72, 0.16, 0.72, cap, 0, 0.74, 0, 0, 0, null, MAT.STONE);
      addLocalBox(0, 1.88, 0, 0.48, 0.54, 0.48, glow, 1.45, 0.2);
      addLocalCyl(0, 2.34, 0, 0.88, 0.22, 0.42, 6, cap, 0, 0.68, 0, 0, 0, MAT.ROOF);
      addLocalOct(0, 2.70, 0, 0.16, 0.24, 0.16, hexColor('#f0c050'), 0.4, 0.25);
      break;
    }

    case 'bamboo_grove': {
      // Natural slender tapered bamboo stalks with delicate angled leaf fans (NO lollipop hexagons!)
      const stalkA = hexColor('#4d9c56'), stalkB = hexColor('#63b564'), leaf = hexColor('#7ac767');
      for (let i = 0; i < 7; i++) {
        const a = (i / 7) * TAU;
        const dist = 0.22 + (i % 3) * 0.28;
        const bx = Math.cos(a) * dist, bz = Math.sin(a) * dist;
        const h = 3.8 + (i % 3) * 1.1;
        addLocalCyl(bx, h * 0.5, bz, 0.10, 0.04, h, 6, i % 2 === 0 ? stalkA : stalkB, 0, 0.6, Math.sin(a) * 0.07, a, -Math.cos(a) * 0.07, MAT.GRASS);
        // Delicate angled bamboo leaf spray fans near top nodes
        for (let f = 0; f < 2; f++) {
          const ly = h * (0.76 + f * 0.18);
          addLocalBox(bx + Math.cos(a + f) * 0.35, ly, bz + Math.sin(a + f) * 0.35, 0.72, 0.06, 0.30, leaf, 0, 0.68, a + f * 1.4, 0.25, -0.18, null, MAT.GRASS);
        }
      }
      break;
    }

    case 'jade_torii_arch': {
      // Iconic Vermilion Lacquered Red Shrine Torii Gate with charcoal curved eaves & warm lanterns!
      const span = opts.span || 9.0, h = opts.height || 8.0;
      const vermilion = hexColor('#cc392b'), darkBase = hexColor('#2e343d'), roof = hexColor('#232a33'), gold = hexColor('#f0c050');
      const half = span * 0.5;
      for (const sd of [-1, 1]) {
        addLocalCyl(sd * half, 0.55, 0, 0.64, 0.52, 1.1, 8, darkBase, 0, 0.72, 0, 0, 0, MAT.STONE);
        addLocalCyl(sd * (half - 0.12), h * 0.52, 0, 0.38, 0.32, h * 0.94, 8, vermilion, 0, 0.45, 0, 0, sd * 0.04, MAT.WOOD);
        // Hanging warm paper shrine lantern
        addLocalCyl(sd * (half - 0.85), h - 1.95, 0, 0.18, 0.18, 0.52, 8, hexColor('#ffd278'), 1.35, 0.2);
      }
      // Lower tie-beam (Nuki) + central sacred gold tablet
      addLocalBox(0, h - 1.35, 0, span + 1.8, 0.44, 0.42, vermilion, 0, 0.45, 0, 0, 0, null, MAT.WOOD);
      addLocalBox(0, h - 0.68, 0, 0.68, 0.92, 0.22, darkBase, 0, 0.4);
      addLocalBox(0, h - 0.68, 0.12, 0.46, 0.66, 0.08, gold, 0.35, 0.25, 0, 0, 0, null, MAT.BRASS);
      // Curved Kasagi upper vermilion beam + sweeping charcoal roof cap!
      addLocalBox(0, h + 0.02, 0, span + 2.4, 0.42, 0.68, vermilion, 0, 0.45, 0, 0, 0, null, MAT.WOOD);
      addLocalBox(0, h + 0.38, 0, span + 2.8, 0.34, 0.92, roof, 0, 0.52, 0, 0, 0, null, MAT.ROOF);
      addLocalBox(-(half + 1.35), h + 0.55, 0, 1.4, 0.36, 0.94, roof, 0, 0.52, 0, 0, -0.26, null, MAT.ROOF);
      addLocalBox( (half + 1.35), h + 0.55, 0, 1.4, 0.36, 0.94, roof, 0, 0.52, 0, 0,  0.26, null, MAT.ROOF);
      break;
    }

    case 'mossy_boulder_cluster': {
      // Warm river stone boulders with sunlit olive-emerald moss caps!
      const rock = hexColor('#827c72'), moss = hexColor('#5ca85e'), stone2 = hexColor('#9c9487');
      const p0 = tp(0, 0.68, 0);
      mb.addFacetedBlob(p0[0], p0[1], p0[2], 1.18 * s, 0.82 * s, 1.08 * s, rock, 0, 0.82, rng, 0.14, MAT.STONE);
      const p1 = tp(0.82, 0.45, 0.35);
      mb.addFacetedBlob(p1[0], p1[1], p1[2], 0.74 * s, 0.54 * s, 0.68 * s, stone2, 0, 0.78, rng, 0.15, MAT.STONE);
      const p2 = tp(-0.22, 1.25, -0.1);
      mb.addFacetedBlob(p2[0], p2[1], p2[2], 0.72 * s, 0.34 * s, 0.68 * s, moss, 0, 0.76, rng, 0.14, MAT.GRASS);
      break;
    }

    case 'sage_jade_barricade': {
      mb.addSageJadeWall(x, y, z, 2.5 * s, 2.9 * s, rotY, rng);
      break;
    }

    // ==================== ACT V: CHAMPIONS ROYAL IVORY-GOLD CITADEL ====================
    case 'floating_sky_island': {
      // Sculpted floating marble-topped sanctuary island with warm ivory colonnade & royal gold crystal!
      const indigo = hexColor('#202242'), ivory = hexColor('#dfd7ca'), gold = hexColor('#f5c542');
      addLocalCyl(0, -3.2, 0, 0.4, 5.2, 6.4, 7, indigo, 0, 0.76, 0, 0.25, 0, MAT.STONE);
      addLocalCyl(0, 0.25, 0, 5.2, 5.0, 0.78, 7, ivory, 0, 0.42, 0, 0.25, 0, MAT.MARBLE);
      addLocalBox(0, 0.66, 0, 5.8, 0.22, 5.8, shadeColor(ivory, 1.04), 0, 0.35, 0.4, 0, 0, null, MAT.MARBLE);
      // Mini ivory temple colonnade atop the floating island
      for (const ox of [-1.5, 1.5]) {
        for (const oz of [-1.5, 1.5]) {
          addLocalCyl(ox, 2.4, oz, 0.26, 0.22, 3.3, 6, ivory, 0, 0.45, 0, 0, 0, MAT.MARBLE);
        }
      }
      addLocalBox(0, 4.2, 0, 3.8, 0.42, 3.8, gold, 0.35, 0.25, 0, 0, 0, null, MAT.BRASS);
      mb.addCrystalCluster(x - 1.6 * s, y + 0.72 * s, z + 1.5 * s, 1.0 * s, rng, hexColor('#ff385c'), gold);
      break;
    }

    case 'champions_v_wing': {
      // Monumental Royal Ivory & Satin-Gold Triumphal Portal Sculpture (replaces repetitive little V-blocks!)
      const ivory = hexColor('#e6dfd2'), obs = hexColor('#1d1e38'), gold = hexColor('#f5c542'), crim = hexColor('#ff4264');
      addLocalBox(0, 0.35, 0, 3.2, 0.7, 1.8, obs, 0, 0.34, 0, 0, 0, ivory, MAT.MARBLE);
      for (const sd of [-1, 1]) {
        addLocalBox(sd * 1.15, 2.65, 0, 0.62, 4.2, 0.82, ivory, 0, 0.32, 0, 0, 0, gold, MAT.MARBLE);
        addLocalBox(sd * 1.15, 2.65, 0.43, 0.18, 3.5, 0.08, gold, 0.85, 0.22, 0, 0, 0, null, MAT.BRASS);
      }
      // Stepped classical gold-trimmed crown lintel + floating ruby-gold crest diamond
      addLocalBox(0, 4.88, 0, 3.2, 0.46, 1.05, obs, 0, 0.30, 0, 0, 0, gold, MAT.MARBLE);
      addLocalBox(0, 5.24, 0, 2.5, 0.24, 0.72, gold, 0.55, 0.22, 0, 0, 0, null, MAT.BRASS);
      addLocalOct(0, 3.55, 0, 0.38, 0.72, 0.38, crim, 1.35, 0.18);
      break;
    }

    case 'trophy_spire': {
      // Sculptural Champions Marble Sanctuary Column crowned with an angled satin-gold celestial halo ring!
      const ivory = hexColor('#e6dfd2'), gold = hexColor('#f5c542'), obs = hexColor('#1c1e38');
      addLocalCyl(0, 0.45, 0, 1.45, 1.22, 0.90, 8, obs, 0, 0.34, 0, 0, 0, MAT.MARBLE);
      addLocalCyl(0, 3.35, 0, 0.64, 0.52, 4.9, 8, ivory, 0, 0.30, 0, 0, 0, MAT.MARBLE);
      // Classical gold capital & plinth rings
      addLocalCyl(0, 1.05, 0, 0.82, 0.74, 0.26, 8, gold, 0.45, 0.22, 0, 0, 0, MAT.BRASS);
      addLocalCyl(0, 5.88, 0, 0.84, 0.92, 0.32, 8, gold, 0.55, 0.22, 0, 0, 0, MAT.BRASS);
      // Floating satin-gold diamond & subtle halo frame at apex
      addLocalOct(0, 6.85, 0, 0.34, 0.68, 0.34, gold, 1.35, 0.18);
      for (let i = 0; i < 6; i++) {
        const a = (i / 6) * TAU;
        addLocalBox(Math.cos(a) * 0.95, 6.85, Math.sin(a) * 0.95, 0.14, 0.14, 0.98, gold, 0.75, 0.22, -a);
      }
      break;
    }

    default: {
      addLocalBox(0, 0.9, 0, 1.4, 1.8, 1.4, accent, 0.4, 0.5, 0, 0, 0, null, MAT.STONE);
      break;
    }
  }
}
