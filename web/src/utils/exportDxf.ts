import type { Plan, Placement } from '../types';

/**
 * 导出标准 AutoCAD ASCII DXF（毫米 mm 单位，兼容 AutoCAD / 中望CAD / 浩辰CAD / LibreCAD / SolidWorks / FreeCAD）：
 * - 图层 CONTAINER：集装箱内部 3D 线框
 * - 图层 DOOR：箱门真实开口轮廓（X = L）
 * - 图层 CARGO_3D：全部已装货物的 1:1 真实 3D 线框与顶面 3DFACE
 * - 图层 CARGO_LABEL：每件货物编号与步骤文字标注
 * - 图层 VIEW_2D_TOP / VIEW_2D_SIDE / VIEW_2D_DOOR：正交三视图（俯视 X-Y / 侧视 X-Z / 箱门 Y-Z）
 */

const ACI_PALETTE = [1, 2, 3, 4, 5, 6, 30, 40, 90, 140, 170, 210];

function itemAciColor(code: string): number {
  let hash = 0;
  for (let i = 0; i < code.length; i++) {
    hash = (hash * 31 + code.charCodeAt(i)) >>> 0;
  }
  return ACI_PALETTE[hash % ACI_PALETTE.length];
}

function fmt(n: number): string {
  return Number.isFinite(n) ? n.toFixed(2) : '0.00';
}

function pushLine(
  out: string[],
  layer: string,
  x1: number,
  y1: number,
  z1: number,
  x2: number,
  y2: number,
  z2: number,
  color?: number,
): void {
  out.push('0', 'LINE', '8', layer);
  if (color !== undefined) out.push('62', String(color));
  out.push(
    '10', fmt(x1), '20', fmt(y1), '30', fmt(z1),
    '11', fmt(x2), '21', fmt(y2), '31', fmt(z2),
  );
}

function pushBoxWireframe(
  out: string[],
  layer: string,
  x: number,
  y: number,
  z: number,
  l: number,
  w: number,
  h: number,
  color?: number,
): void {
  const x2 = x + l;
  const y2 = y + w;
  const z2 = z + h;
  // 底面 4 条
  pushLine(out, layer, x, y, z, x2, y, z, color);
  pushLine(out, layer, x2, y, z, x2, y2, z, color);
  pushLine(out, layer, x2, y2, z, x, y2, z, color);
  pushLine(out, layer, x, y2, z, x, y, z, color);
  // 顶面 4 条
  pushLine(out, layer, x, y, z2, x2, y, z2, color);
  pushLine(out, layer, x2, y, z2, x2, y2, z2, color);
  pushLine(out, layer, x2, y2, z2, x, y2, z2, color);
  pushLine(out, layer, x, y2, z2, x, y, z2, color);
  // 竖边 4 条
  pushLine(out, layer, x, y, z, x, y, z2, color);
  pushLine(out, layer, x2, y, z, x2, y, z2, color);
  pushLine(out, layer, x2, y2, z, x2, y2, z2, color);
  pushLine(out, layer, x, y2, z, x, y2, z2, color);
}

function pushRect2D(
  out: string[],
  layer: string,
  x: number,
  y: number,
  w: number,
  h: number,
  color?: number,
): void {
  const x2 = x + w;
  const y2 = y + h;
  pushLine(out, layer, x, y, 0, x2, y, 0, color);
  pushLine(out, layer, x2, y, 0, x2, y2, 0, color);
  pushLine(out, layer, x2, y2, 0, x, y2, 0, color);
  pushLine(out, layer, x, y2, 0, x, y, 0, color);
}

function push3DFace(
  out: string[],
  layer: string,
  p1: [number, number, number],
  p2: [number, number, number],
  p3: [number, number, number],
  p4: [number, number, number],
  color?: number,
): void {
  out.push('0', '3DFACE', '8', layer);
  if (color !== undefined) out.push('62', String(color));
  out.push(
    '10', fmt(p1[0]), '20', fmt(p1[1]), '30', fmt(p1[2]),
    '11', fmt(p2[0]), '21', fmt(p2[1]), '31', fmt(p2[2]),
    '12', fmt(p3[0]), '22', fmt(p3[1]), '32', fmt(p3[2]),
    '13', fmt(p4[0]), '23', fmt(p4[1]), '33', fmt(p4[2]),
  );
}

function pushText(
  out: string[],
  layer: string,
  x: number,
  y: number,
  z: number,
  height: number,
  text: string,
  color?: number,
): void {
  // DXF R12 ASCII 兼容：移除换行符
  const clean = text.replace(/[\r\n]+/g, ' ');
  out.push('0', 'TEXT', '8', layer);
  if (color !== undefined) out.push('62', String(color));
  out.push(
    '10', fmt(x), '20', fmt(y), '30', fmt(z),
    '40', fmt(height),
    '1', clean,
  );
}

function pushLayerDef(out: string[], name: string, color: number): void {
  out.push(
    '0', 'LAYER',
    '2', name,
    '70', '0',
    '62', String(color),
    '6', 'CONTINUOUS',
  );
}

export function buildPlanDxfString(plan: Plan, placements?: Placement[]): string {
  const list = placements ?? plan.placements ?? [];
  const c = plan.container;
  const L = c.lengthMm;
  const W = c.widthMm;
  const H = c.heightMm;

  const out: string[] = [];

  // HEADER（AC1009 = R12 通用兼容，$INSUNITS = 4 毫米）
  out.push(
    '0', 'SECTION',
    '2', 'HEADER',
    '9', '$ACADVER', '1', 'AC1009',
    '9', '$INSUNITS', '70', '4',
    '9', '$MEASUREMENT', '70', '1',
    '0', 'ENDSEC',
  );

  // TABLES（先定义 LTYPE 线型表，再定义 LAYER 图层表，确保严格 R12 CAD 兼容）
  out.push(
    '0', 'SECTION',
    '2', 'TABLES',
    '0', 'TABLE',
    '2', 'LTYPE',
    '70', '1',
    '0', 'LTYPE',
    '2', 'CONTINUOUS',
    '70', '0',
    '3', 'Solid line',
    '72', '65',
    '73', '0',
    '40', '0.0',
    '0', 'ENDTAB',
    '0', 'TABLE',
    '2', 'LAYER',
    '70', '7',
  );
  pushLayerDef(out, 'CONTAINER', 8);
  pushLayerDef(out, 'DOOR', 3);
  pushLayerDef(out, 'CARGO_3D', 7);
  pushLayerDef(out, 'CARGO_LABEL', 4);
  pushLayerDef(out, 'VIEW_2D_TOP', 7);
  pushLayerDef(out, 'VIEW_2D_SIDE', 7);
  pushLayerDef(out, 'VIEW_2D_DOOR', 7);
  out.push('0', 'ENDTAB', '0', 'ENDSEC');

  // ENTITIES
  out.push('0', 'SECTION', '2', 'ENTITIES');

  // 1. 3D 集装箱内腔线框（mm）
  pushBoxWireframe(out, 'CONTAINER', 0, 0, 0, L, W, H, 8);
  pushText(out, 'CARGO_LABEL', 0, W + 280, 0, 140, `3D MODEL: ${c.name} (${L}x${W}x${H} mm) Box#${plan.containerNo}`, 8);

  // 2. 箱门真实开口轮廓（位于 X = L）
  const doorMinY = (W - c.doorWidthMm) / 2;
  const doorMaxY = (W + c.doorWidthMm) / 2;
  pushLine(out, 'DOOR', L, doorMinY, 0, L, doorMaxY, 0, 3);
  pushLine(out, 'DOOR', L, doorMaxY, 0, L, doorMaxY, c.doorHeightMm, 3);
  pushLine(out, 'DOOR', L, doorMaxY, c.doorHeightMm, L, doorMinY, c.doorHeightMm, 3);
  pushLine(out, 'DOOR', L, doorMinY, c.doorHeightMm, L, doorMinY, 0, 3);
  pushText(out, 'DOOR', L + 180, doorMinY, 0, 120, `DOOR ${c.doorWidthMm}x${c.doorHeightMm}mm`, 3);

  // 3. 3D 货物线框 + 顶面 3DFACE + 标注
  for (const p of list) {
    const aci = itemAciColor(p.itemCode);
    pushBoxWireframe(out, 'CARGO_3D', p.x, p.y, p.z, p.l, p.w, p.h, aci);
    // 顶面 3DFACE，便于在 CAD 着色视图下直观辨识
    push3DFace(
      out,
      'CARGO_3D',
      [p.x, p.y, p.z + p.h],
      [p.x + p.l, p.y, p.z + p.h],
      [p.x + p.l, p.y + p.w, p.z + p.h],
      [p.x, p.y + p.w, p.z + p.h],
      aci,
    );
    const labelH = Math.max(40, Math.min(100, Math.min(p.l, p.w) * 0.16));
    pushText(out, 'CARGO_LABEL', p.x + 25, p.y + 25, p.z + p.h + 5, labelH, `${p.id} S${p.step}`, aci);
  }

  // 4. 2D 工程三视图（偏移放置在负 Y 区域，Z = 0 平面，方便直接出图打印）
  const gap = 1200;
  const topOriginY = -(W + gap);
  pushRect2D(out, 'VIEW_2D_TOP', 0, topOriginY, L, W, 8);
  pushText(out, 'CARGO_LABEL', 0, topOriginY + W + 160, 0, 130, `TOP VIEW (X-Y) ${L}x${W}mm`, 8);
  for (const p of list) {
    const aci = itemAciColor(p.itemCode);
    pushRect2D(out, 'VIEW_2D_TOP', p.x, topOriginY + p.y, p.l, p.w, aci);
  }

  const sideOriginY = topOriginY - H - gap;
  pushRect2D(out, 'VIEW_2D_SIDE', 0, sideOriginY, L, H, 8);
  pushText(out, 'CARGO_LABEL', 0, sideOriginY + H + 160, 0, 130, `SIDE VIEW (X-Z) ${L}x${H}mm`, 8);
  for (const p of list) {
    const aci = itemAciColor(p.itemCode);
    pushRect2D(out, 'VIEW_2D_SIDE', p.x, sideOriginY + p.z, p.l, p.h, aci);
  }

  const doorOriginX = L + gap;
  pushRect2D(out, 'VIEW_2D_DOOR', doorOriginX, sideOriginY, W, H, 8);
  pushRect2D(out, 'DOOR', doorOriginX + doorMinY, sideOriginY, c.doorWidthMm, c.doorHeightMm, 3);
  pushText(out, 'CARGO_LABEL', doorOriginX, sideOriginY + H + 160, 0, 130, `DOOR VIEW (Y-Z) ${W}x${H}mm`, 8);
  for (const p of list) {
    const aci = itemAciColor(p.itemCode);
    pushRect2D(out, 'VIEW_2D_DOOR', doorOriginX + p.y, sideOriginY + p.z, p.w, p.h, aci);
  }

  out.push('0', 'ENDSEC', '0', 'EOF', '');
  return out.join('\r\n');
}

export function exportPlanDxf(plan: Plan, placements?: Placement[]): void {
  const dxf = buildPlanDxfString(plan, placements);
  const blob = new Blob([dxf], { type: 'application/dxf;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `container-plan-${plan.planId}-box${plan.containerNo}.dxf`;
  a.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}
