import type { ContainerType, Orientation, Placement, StepInfo } from '../types';

export function orientationLabel(o: Orientation): string {
  switch (o) {
    case 'xyz': return '原始方向（长、宽、高）';
    case 'xzy': return '原始长度沿箱长，原始宽度朝上（长、高、宽）';
    case 'yxz': return '水平旋转，原始高度保持不变（宽、长、高）';
    case 'yzx': return '原始长度朝上（宽、高、长）';
    case 'zxy': return '原始宽度朝上（高、长、宽）';
    case 'zyx': return '原始长度朝上（高、宽、长）';
    default: return o;
  }
}

export function formatStepsLocal(container: ContainerType, placements: Placement[]): StepInfo[] {
  if (!placements.length) return [];
  const grouped = new Map<number, Placement[]>();
  let maxStep = 0;
  for (const p of placements) {
    const st = Math.max(1, p.step || 1);
    if (st > maxStep) maxStep = st;
    const arr = grouped.get(st) ?? [];
    arr.push(p);
    grouped.set(st, arr);
  }

  const out: StepInfo[] = [];
  for (let s = 1; s <= maxStep; s++) {
    const list = (grouped.get(s) ?? []).slice().sort((a, b) => a.seq - b.seq);
    if (!list.length) continue;
    const first = list[0];
    let minX = first.x, maxX = first.x + first.l;
    let minY = first.y, maxY = first.y + first.w;
    let minZ = first.z;
    const xs = new Set<number>();
    const ys = new Set<number>();
    let weightSum = 0;
    let hasUnknown = false;
    let hasTop = false, hasBottom = false, hasMust = false;
    let minMaxLoad: number | null = null;

    for (const p of list) {
      minX = Math.min(minX, p.x);
      maxX = Math.max(maxX, p.x + p.l);
      minY = Math.min(minY, p.y);
      maxY = Math.max(maxY, p.y + p.w);
      minZ = Math.min(minZ, p.z);
      xs.add(p.x);
      ys.add(p.y);
      if (p.weightKg == null) hasUnknown = true;
      else weightSum += p.weightKg;
      if (p.levelTag === 'TOP') hasTop = true;
      if (p.levelTag === 'BOTTOM') hasBottom = true;
      if (p.priority === 'MUST') hasMust = true;
      if (p.maxLoadKg != null) {
        minMaxLoad = minMaxLoad == null ? p.maxLoadKg : Math.min(minMaxLoad, p.maxLoadKg);
      }
    }

    const distanceDoorMm = container.lengthMm - maxX;
    const distanceLeftMm = minY;
    const distanceRightMm = container.widthMm - maxY;
    const distanceFloorMm = minZ;
    const stepWeightKg = hasUnknown ? null : Math.round(weightSum * 100) / 100;

    const warnings: string[] = [];
    if (hasTop) warnings.push('顶面禁止叠放其他货物');
    if (hasBottom && minZ === 0) warnings.push('当前货物放置在集装箱地面');
    else if (hasBottom && minZ > 0) warnings.push('当前货物叠放在其他 BOTTOM 货物上');
    if (hasMust) warnings.push('必装货物');
    if (minMaxLoad != null) warnings.push(`最大允许承压 ${minMaxLoad} kg`);
    if (hasUnknown) warnings.push('当前货物重量未提供');

    const orientDesc = orientationLabel(first.orient);
    const description =
      `第 ${s}/${maxStep} 步 · 装入 ${first.itemCode} × ${list.length} 件（横向 ${ys.size} 列，纵深 ${xs.size} 排，${orientDesc}）` +
      `；距门 ${distanceDoorMm}mm / 距左 ${distanceLeftMm}mm / 距右 ${distanceRightMm}mm / 距底 ${distanceFloorMm}mm` +
      `；本步重量 ${stepWeightKg == null ? '未知' : `${stepWeightKg} kg`}`;

    out.push({
      step: s,
      totalSteps: maxStep,
      itemCode: first.itemCode,
      quantity: list.length,
      columns: ys.size,
      rows: xs.size,
      orient: first.orient,
      orientationDescription: orientDesc,
      distanceDoorMm,
      distanceLeftMm,
      distanceRightMm,
      distanceFloorMm,
      stepWeightKg,
      warnings,
      description,
      itemIds: list.map((p) => p.id),
    });
  }
  return out;
}

export interface StepPrefixStats {
  step: number;
  placedCount: number;
  utilization: number;
  totalWeightKg: number;
  hasUnknownWeight: boolean;
}

/** §11.12 前缀和增量统计：避免播放每一步时重复全量扫描 */
export function buildStepPrefixStats(container: ContainerType, placements: Placement[]): StepPrefixStats[] {
  const cVol = container.lengthMm * container.widthMm * container.heightMm;
  let maxStep = 0;
  for (const p of placements) maxStep = Math.max(maxStep, p.step || 1);

  const byStep = new Map<number, Placement[]>();
  for (const p of placements) {
    const st = Math.max(1, p.step || 1);
    const arr = byStep.get(st) ?? [];
    arr.push(p);
    byStep.set(st, arr);
  }

  const stats: StepPrefixStats[] = [
    { step: 0, placedCount: 0, utilization: 0, totalWeightKg: 0, hasUnknownWeight: false },
  ];
  let cumCount = 0;
  let cumVol = 0;
  let cumWt = 0;
  let hasUnk = false;

  for (let s = 1; s <= maxStep; s++) {
    const list = byStep.get(s) ?? [];
    for (const p of list) {
      cumCount++;
      cumVol += p.l * p.w * p.h;
      if (p.weightKg == null) hasUnk = true;
      else cumWt += p.weightKg;
    }
    stats.push({
      step: s,
      placedCount: cumCount,
      utilization: cVol > 0 ? cumVol / cVol : 0,
      totalWeightKg: Math.round(cumWt * 100) / 100,
      hasUnknownWeight: hasUnk,
    });
  }
  return stats;
}
