// Declarative Multi-Topology Map Blueprint & Modeling Studio Presets
// Shared single source of truth across both the live Game Engine and the 3D Modeling Studio!

export const ROAD_ZONES = [
  { id: 'z1_plaza',    act: 1, startBeat: 0,     endBeat: 20,    mode: 'open_plaza',    name: 'Split 霓虹宽阔街区 (平地多路障)' },
  { id: 'z1_viaduct',  act: 1, startBeat: 20,    endBeat: 33,    mode: 'viaduct',       name: 'B-Heaven 高架天桥' },
  { id: 'z1_trench',   act: 1, startBeat: 33,    endBeat: 42,    mode: 'sunken_trench', name: 'Split 深巷夹道' },
  { id: 'z2_camo',     act: 2, startBeat: 42,    endBeat: 74.5,  mode: 'camouflaged',   name: '硝烟废墟 · 隐匿石径 (#1)' },
  { id: 'z2_viaduct',  act: 2, startBeat: 74.5,  endBeat: 110,   mode: 'viaduct',       name: '轨道陨坑飞跃 & 折纸高架' },
  { id: 'z2_trench',   act: 2, startBeat: 110,   endBeat: 130,   mode: 'sunken_trench', name: '断裂黑曜要塞战壕' },
  { id: 'z3_viaduct',  act: 3, startBeat: 130,   endBeat: 144,   mode: 'viaduct',       name: '玄武岩峡谷悬链大桥' },
  { id: 'z3_camo',     act: 3, startBeat: 144,   endBeat: 160,   mode: 'camouflaged',   name: '沉没熔岩台地 · 隐匿暗道 (#2)' },
  { id: 'z3_viaduct2', act: 3, startBeat: 160,   endBeat: 196,   mode: 'viaduct',       name: '凤凰火墙飞升栈道' },
  { id: 'z4_plaza',    act: 4, startBeat: 196,   endBeat: 210,   mode: 'open_plaza',    name: '翡翠圣林开阔庭院 (穿行自然林)' },
  { id: 'z4_camo',     act: 4, startBeat: 210,   endBeat: 224,   mode: 'camouflaged',   name: '翡翠幽谷 · 隐匿草径 (#3)' },
  { id: 'z4_viaduct',  act: 4, startBeat: 224,   endBeat: 235,   mode: 'viaduct',       name: '圣泉飞跃石台' },
  { id: 'z5_sky',      act: 5, startBeat: 235,   endBeat: 260,   mode: 'sky_bridge',    name: '冠军星光高空裂谷桥' },
  { id: 'z5_plaza',    act: 5, startBeat: 260,   endBeat: 284,   mode: 'open_plaza',    name: '黑曜星镜仪式广场' },
  { id: 'z5_summit',   act: 5, startBeat: 284,   endBeat: 308,   mode: 'sky_bridge',    name: '冠军巅峰神殿星盘' },
];

export function getRoadZoneAtBeat(beat) {
  for (let i = 0; i < ROAD_ZONES.length; i++) {
    if (beat < ROAD_ZONES[i].endBeat) return ROAD_ZONES[i];
  }
  return ROAD_ZONES[ROAD_ZONES.length - 1];
}

export const STUDIO_PRESETS = [
  { id: 'p1', label: 'I · Split 霓虹大街 (平地路障)',   beat: 10,    cam: 'game' },
  { id: 'p2', label: 'I · B点高架与爆能器',             beat: 25,    cam: 'game' },
  { id: 'p3', label: 'I · Split 深巷夹道下坠区',        beat: 36,    cam: 'game' },
  { id: 'p4', label: 'II · 硝烟废墟 隐匿石径 (#1)',     beat: 56,    cam: 'game' },
  { id: 'p5', label: 'II · 轨道炮陨坑飞跃',             beat: 75,    cam: 'game' },
  { id: 'p6', label: 'III · 熔岩台地 隐匿暗道 (#2)',    beat: 150,   cam: 'game' },
  { id: 'p7', label: 'III · 凤凰火墙飞升',              beat: 161,   cam: 'game' },
  { id: 'p8', label: 'IV · 翡翠圣林开阔庭院',           beat: 202,   cam: 'game' },
  { id: 'p9', label: 'IV · 翡翠幽谷 隐匿草径 (#3)',     beat: 216,   cam: 'game' },
  { id: 'p10',label: 'V · 星镜广场 & 冠军星盘终点',      beat: 272,   cam: 'game' },
];

// Curated hero landmark placements anchored by beat, lateral offset (units perpendicular to travel),
// vertical offset, relative yaw, uniform scale, and optional prefab params.
export const DEFAULT_BLUEPRINT_PROPS = [
  // ---- Act I: Overhead Highway Gantries & Shophouse Backdrop (placed on camera-far side or wide back-edge!) ----
  { kind: 'highway_gantry', beat: 5.0,  lat: 0, dy: 0, rotRel: 1.5708, scale: 1.0, span: 11.2, height: 6.2 },
  { kind: 'highway_gantry', beat: 15.0, lat: 0, dy: 0, rotRel: 1.5708, scale: 1.0, span: 11.2, height: 6.2 },
  { kind: 'split_shophouse', beat: 3.2,  lat: -12.0, dy: 0, rotRel: 0,      scale: 1.08, extraH: 2.0 },
  { kind: 'split_shophouse', beat: 7.2,  lat: -12.8, dy: 0, rotRel: 0,      scale: 1.05, extraH: 0.5 },
  { kind: 'split_shophouse', beat: 11.2, lat: -12.0, dy: 0, rotRel: 0,      scale: 1.12, extraH: 3.0 },
  { kind: 'split_shophouse', beat: 17.0, lat: -12.5, dy: 0, rotRel: 0,      scale: 1.06, extraH: 1.5 },
  { kind: 'sakura_planter',  beat: 9.2,  lat: -7.2,  dy: 0, rotRel: 0,      scale: 1.05 },
  { kind: 'sakura_planter',  beat: 13.8, lat: -7.5,  dy: 0, rotRel: 0.4,    scale: 1.05 },
  { kind: 'sakura_planter',  beat: 18.2, lat: -7.2,  dy: 0, rotRel: 0.8,    scale: 1.0 },
  // Flanking alley storefronts inside Split Sunken Trench (Beats 34–40)
  { kind: 'split_shophouse', beat: 35.5, lat: -9.0,  dy: -0.4, rotRel: 0,      scale: 0.90, extraH: 1.0 },
  { kind: 'split_shophouse', beat: 37.5, lat:  9.0,  dy: -0.4, rotRel: 3.1416, scale: 0.90, extraH: 1.5 },

  // ---- Act II: Brimstone Hidden Ruins Landmarks ----
  { kind: 'strata_cliff',    beat: 48.0, lat: -15.5, dy: -1.0, rotRel: 0.3, scale: 1.35 },
  { kind: 'strata_cliff',    beat: 63.0, lat:  15.5, dy: -1.0, rotRel: 1.1, scale: 1.45 },
  { kind: 'ruined_colonnade', beat: 53.0, lat: -5.2, dy: 0, rotRel: 0.2, scale: 1.15, extraH: 1.2 },
  { kind: 'ruined_colonnade', beat: 61.0, lat:  5.4, dy: 0, rotRel: 1.6, scale: 1.2,  extraH: 0.8 },
  { kind: 'smoldering_crater_prop', beat: 68.5, lat: -6.2, dy: 0, rotRel: 0.5, scale: 1.25 },
  { kind: 'broken_fortress_wall', beat: 115.0, lat: -5.4, dy: 0, rotRel: 0, scale: 1.15 },
  { kind: 'broken_fortress_wall', beat: 120.0, lat:  5.4, dy: 0, rotRel: 3.1416, scale: 1.15 },

  // ---- Act III: Phoenix Hanging Braziers & Magma Landmarks ----
  { kind: 'hanging_brazier_arch', beat: 134.0, lat: 0, dy: 0, rotRel: 1.5708, scale: 1.0, span: 8.6, height: 8.6 },
  { kind: 'hanging_brazier_arch', beat: 140.0, lat: 0, dy: 0, rotRel: 1.5708, scale: 1.0, span: 8.6, height: 8.6 },
  { kind: 'obsidian_obelisk', beat: 147.0, lat: -5.4, dy: 0, rotRel: 0.4, scale: 1.15 },
  { kind: 'obsidian_obelisk', beat: 155.0, lat:  5.4, dy: 0, rotRel: 1.1, scale: 1.15 },
  { kind: 'basalt_columns',   beat: 151.0, lat: -7.8, dy: 0, rotRel: 0.2, scale: 1.25 },
  { kind: 'fire_wall_arch',   beat: 170.0, lat: 0,    dy: 0, rotRel: 1.5708, scale: 1.0, span: 8.2, height: 9.2 },
  { kind: 'fire_wall_arch',   beat: 186.0, lat: 0,    dy: 0, rotRel: 1.5708, scale: 1.0, span: 8.2, height: 9.2 },

  // ---- Act IV: Sage's Sanctuary Torii Gates & Courtyard Centerpieces ----
  { kind: 'jade_torii_arch',  beat: 199.0, lat: 0, dy: 0, rotRel: 1.5708, scale: 1.0, span: 9.2, height: 8.2 },
  { kind: 'jade_torii_arch',  beat: 207.0, lat: 0, dy: 0, rotRel: 1.5708, scale: 1.0, span: 9.2, height: 8.2 },
  { kind: 'jade_torii_arch',  beat: 228.0, lat: 0, dy: 0, rotRel: 1.5708, scale: 1.0, span: 8.4, height: 7.8 },
  { kind: 'weeping_blossom_tree', beat: 201.0, lat: -10.8, dy: 0, rotRel: 0.4, scale: 1.25 },
  { kind: 'weeping_blossom_tree', beat: 205.0, lat: -11.2, dy: 0, rotRel: 1.8, scale: 1.25 },
  { kind: 'bamboo_grove',     beat: 215.0, lat:  10.2, dy: 0, rotRel: 0.2, scale: 1.15 },
  { kind: 'bamboo_grove',     beat: 219.0, lat:  10.2, dy: 0, rotRel: 0.9, scale: 1.15 },

  // ---- Act V: Champions V-Wings, Sky Islands & Trophy Spires ----
  { kind: 'floating_sky_island', beat: 243.0, lat: -13.5, dy: -2.0, rotRel: 0.3, scale: 1.15 },
  { kind: 'floating_sky_island', beat: 251.0, lat:  13.5, dy: -1.5, rotRel: 1.9, scale: 1.2 },
  { kind: 'champions_v_wing',    beat: 264.0, lat: -8.2, dy: 0, rotRel: 0,      scale: 1.25 },
  { kind: 'champions_v_wing',    beat: 268.0, lat:  8.2, dy: 0, rotRel: 3.1416, scale: 1.25 },
  { kind: 'champions_v_wing',    beat: 276.0, lat: -8.2, dy: 0, rotRel: 0,      scale: 1.25 },
  { kind: 'champions_v_wing',    beat: 280.0, lat:  8.2, dy: 0, rotRel: 3.1416, scale: 1.25 },
  { kind: 'trophy_spire',        beat: 292.0, lat: -8.5, dy: 0, rotRel: 0,      scale: 1.1 },
  { kind: 'trophy_spire',        beat: 297.0, lat:  8.5, dy: 0, rotRel: 0,      scale: 1.1 },
];

export function mergeCustomBlueprint(customJson = null) {
  const customProps = customJson && Array.isArray(customJson.props) ? customJson.props : [];
  return {
    props: [...DEFAULT_BLUEPRINT_PROPS, ...customProps],
    customProps,
    zoneOverrides: customJson && Array.isArray(customJson.zoneOverrides) ? customJson.zoneOverrides : [],
  };
}
