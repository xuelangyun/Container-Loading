import type { ContainerType, Issue, OrderItem, Orientation, Placement, RuleConfig, ValidationReport } from '../types';

interface Rect2D {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

const VALID_ORIENTS = new Set<Orientation>(['xyz', 'xzy', 'yxz', 'yzx', 'zxy', 'zyx']);

export function applyOrient(origL: number, origW: number, origH: number, o: Orientation): [number, number, number] | null {
  switch (o) {
    case 'xyz': return [origL, origW, origH];
    case 'xzy': return [origL, origH, origW];
    case 'yxz': return [origW, origL, origH];
    case 'yzx': return [origW, origH, origL];
    case 'zxy': return [origH, origL, origW];
    case 'zyx': return [origH, origW, origL];
    default: return null;
  }
}

function overlap1D(a1: number, a2: number, b1: number, b2: number): number {
  return Math.max(0, Math.min(a2, b2) - Math.max(a1, b1));
}

function unionRectArea(rects: Rect2D[]): number {
  if (rects.length === 0) return 0;
  if (rects.length === 1) {
    const r = rects[0];
    return Math.max(0, r.x2 - r.x1) * Math.max(0, r.y2 - r.y1);
  }
  const xs = Array.from(new Set(rects.flatMap((r) => [r.x1, r.x2]))).sort((a, b) => a - b);
  const ys = Array.from(new Set(rects.flatMap((r) => [r.y1, r.y2]))).sort((a, b) => a - b);
  let area = 0;
  for (let i = 0; i + 1 < xs.length; i++) {
    const x1 = xs[i], x2 = xs[i + 1];
    for (let j = 0; j + 1 < ys.length; j++) {
      const y1 = ys[j], y2 = ys[j + 1];
      if (rects.some((r) => r.x1 <= x1 && r.x2 >= x2 && r.y1 <= y1 && r.y2 >= y2)) {
        area += (x2 - x1) * (y2 - y1);
      }
    }
  }
  return area;
}

function convexHull(pts: [number, number][]): [number, number][] {
  if (pts.length <= 1) return pts;
  const sorted = [...pts].sort((a, b) => (a[0] !== b[0] ? a[0] - b[0] : a[1] - b[1]));
  const uniq: [number, number][] = [];
  for (const p of sorted) {
    if (uniq.length === 0 || uniq[uniq.length - 1][0] !== p[0] || uniq[uniq.length - 1][1] !== p[1]) {
      uniq.push(p);
    }
  }
  if (uniq.length <= 2) return uniq;
  const cross = (o: [number, number], a: [number, number], b: [number, number]) =>
    (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const lower: [number, number][] = [];
  for (const p of uniq) {
    while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) lower.pop();
    lower.push(p);
  }
  const upper: [number, number][] = [];
  for (let i = uniq.length - 1; i >= 0; i--) {
    const p = uniq[i];
    while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) upper.pop();
    upper.push(p);
  }
  return [...lower.slice(0, -1), ...upper.slice(0, -1)];
}

function pointInConvexPolygon(p: [number, number], hull: [number, number][]): boolean {
  if (hull.length === 0) return false;
  const eps = 1e-6;
  if (hull.length === 1) return Math.abs(p[0] - hull[0][0]) <= eps && Math.abs(p[1] - hull[0][1]) <= eps;
  if (hull.length === 2) {
    const cross = (hull[1][0] - hull[0][0]) * (p[1] - hull[0][1]) - (hull[1][1] - hull[0][1]) * (p[0] - hull[0][0]);
    if (Math.abs(cross) > eps) return false;
    return (
      p[0] >= Math.min(hull[0][0], hull[1][0]) - eps &&
      p[0] <= Math.max(hull[0][0], hull[1][0]) + eps &&
      p[1] >= Math.min(hull[0][1], hull[1][1]) - eps &&
      p[1] <= Math.max(hull[0][1], hull[1][1]) + eps
    );
  }
  for (let i = 0; i < hull.length; i++) {
    const a = hull[i];
    const b = hull[(i + 1) % hull.length];
    const cross = (b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0]);
    if (cross < -eps) return false;
  }
  return true;
}

/** 前端 v2.0 独立快速复检器（E01~E14 + W01~W02，与 Go 校验器语义一致） */
export function validatePlanTS(
  container: ContainerType,
  rawRules: Partial<RuleConfig>,
  placements: Placement[],
  items: OrderItem[] = [],
): ValidationReport {
  const rules: RuleConfig = {
    minSupportRatio: rawRules.minSupportRatio ?? 0.75,
    toleranceMm: rawRules.toleranceMm ?? 1,
    requireCogInSupport: rawRules.requireCogInSupport ?? true,
    topPolicy: rawRules.topPolicy ?? 'NO_CARGO_ABOVE',
    topMustBeRaised: rawRules.topMustBeRaised ?? false,
    strictWeightRequired: rawRules.strictWeightRequired ?? false,
    allowLiftInsideDoor: rawRules.allowLiftInsideDoor ?? false,
    relaxedLayout: rawRules.relaxedLayout ?? false,
    maxItemsPerStep: rawRules.maxItemsPerStep ?? 12,
    cogLimit: rawRules.cogLimit ?? { x: 0.1, y: 0.05 },
    clearanceMm: rawRules.clearanceMm ?? { rear: 0, left: 0, right: 0, top: 0, door: 0 },
  };

  const issues: Issue[] = [];
  const addErr = (code: string, itemIds: string[], message: string) =>
    issues.push({ code, level: 'ERROR', itemIds, message });
  const addWarn = (code: string, itemIds: string[], message: string) =>
    issues.push({ code, level: 'WARNING', itemIds, message });
  const addPhys = (code: string, itemIds: string[], message: string) =>
    rules.relaxedLayout ? addWarn(code, itemIds, message) : addErr(code, itemIds, message);
  const relaxedBridgeIds: string[] = [];
  const relaxedBlockedIds: string[] = [];
  const relaxedDoorIds: string[] = [];
  const relaxedLateSupIds: string[] = [];

  const n = placements.length;
  const tol = Math.max(0, rules.toleranceMm);
  const itemMap = new Map(items.map((it) => [it.code, it]));

  // E01 边界
  for (const p of placements) {
    if (
      p.l <= 0 || p.w <= 0 || p.h <= 0 ||
      p.x < rules.clearanceMm.rear || p.x + p.l > container.lengthMm ||
      p.y < rules.clearanceMm.left || p.y + p.w > container.widthMm - rules.clearanceMm.right ||
      p.z < 0 || p.z + p.h > container.heightMm - rules.clearanceMm.top
    ) {
      addErr('E01', [p.id], `货物 ${p.id} 超出集装箱边界`);
    }
  }

  // E02 重叠
  for (let i = 0; i < n; i++) {
    const a = placements[i];
    for (let j = i + 1; j < n; j++) {
      const b = placements[j];
      if (
        overlap1D(a.x, a.x + a.l, b.x, b.x + b.l) > 0 &&
        overlap1D(a.y, a.y + a.w, b.y, b.y + b.w) > 0 &&
        overlap1D(a.z, a.z + a.h, b.z, b.z + b.h) > 0
      ) {
        addErr('E02', [a.id, b.id], `货物 ${a.id} 与 ${b.id} 重叠`);
      }
    }
  }

  // E06 & E13
  const seenUID = new Set<string>();
  const placedByCode = new Map<string, number>();
  for (const p of placements) {
    if (!VALID_ORIENTS.has(p.orient)) {
      addErr('E06', [p.id], `货物 ${p.id} 朝向 ${p.orient} 非法`);
    }
    if (p.itemCode) {
      const key = `${p.itemCode}#${p.itemNo}`;
      if (seenUID.has(key)) addErr('E13', [p.id], `货物 ${p.id} 重复`);
      seenUID.add(key);
      placedByCode.set(p.itemCode, (placedByCode.get(p.itemCode) ?? 0) + 1);
    }
    if (itemMap.size > 0) {
      const it = itemMap.get(p.itemCode);
      if (!it) {
        addErr('E13', [p.id], `货物 ${p.id} 不在订单明细中`);
      } else {
        const dims = applyOrient(it.lengthMm, it.widthMm, it.heightMm, p.orient);
        if (!it.orientations.includes(p.orient) || !dims || dims[0] !== p.l || dims[1] !== p.w || dims[2] !== p.h) {
          addErr('E06', [p.id], `货物 ${p.id} 朝向或尺寸不合法`);
        }
      }
    }
  }

  // 支撑关系
  const supporters: { idx: number; rect: Rect2D; area: number }[][] = Array.from({ length: n }, () => []);
  for (let i = 0; i < n; i++) {
    const a = placements[i];
    if (a.z === 0) continue;
    for (let j = 0; j < n; j++) {
      if (i === j) continue;
      const b = placements[j];
      if (Math.abs(b.z + b.h - a.z) <= tol) {
        const x1 = Math.max(a.x, b.x), x2 = Math.min(a.x + a.l, b.x + b.l);
        const y1 = Math.max(a.y, b.y), y2 = Math.min(a.y + a.w, b.y + b.w);
        if (x2 > x1 && y2 > y1) {
          supporters[i].push({ idx: j, rect: { x1, y1, x2, y2 }, area: (x2 - x1) * (y2 - y1) });
        }
      }
    }
  }

  // E03, E05, E10, E12
  for (let i = 0; i < n; i++) {
    const a = placements[i];
    if (a.z === 0) continue;
    const edges = supporters[i];
    const ratio = unionRectArea(edges.map((e) => e.rect)) / (a.l * a.w);
    if (ratio + 1e-9 < rules.minSupportRatio) {
      addErr('E03', [a.id], `货物 ${a.id} 支撑率不足`);
    } else if (rules.relaxedLayout && ratio + 1e-9 < 0.75) {
      relaxedBridgeIds.push(a.id);
    }
    if (a.levelTag === 'BOTTOM') {
      const bad = edges.filter((e) => placements[e.idx].levelTag !== 'BOTTOM');
      if (bad.length > 0) addPhys('E05', [a.id], `BOTTOM 货物 ${a.id} 下方存在非 BOTTOM 支撑`);
    }
    if (rules.requireCogInSupport && edges.length > 0) {
      const pts: [number, number][] = edges.flatMap((e) => [
        [e.rect.x1, e.rect.y1],
        [e.rect.x2, e.rect.y1],
        [e.rect.x2, e.rect.y2],
        [e.rect.x1, e.rect.y2],
      ]);
      const hull = convexHull(pts);
      if (!pointInConvexPolygon([a.x + a.l / 2, a.y + a.w / 2], hull)) {
        addPhys('E10', [a.id], `货物 ${a.id} 重心投影位于支撑凸包之外`);
      }
    }
    if (a.seq > 0) {
      const late = edges.filter((e) => placements[e.idx].seq >= a.seq);
      if (late.length > 0) {
        if (rules.relaxedLayout) relaxedLateSupIds.push(a.id);
        else addErr('E12', [a.id], `货物 ${a.id} 装入时支撑物尚未就位`);
      }
    }
  }

  // E04 严格 TOP
  for (let i = 0; i < n; i++) {
    const a = placements[i];
    if (a.levelTag !== 'TOP') continue;
    for (let j = 0; j < n; j++) {
      if (i === j) continue;
      const b = placements[j];
      if (
        b.z >= a.z + a.h - tol &&
        overlap1D(a.x, a.x + a.l, b.x, b.x + b.l) > 0 &&
        overlap1D(a.y, a.y + a.w, b.y, b.y + b.w) > 0
      ) {
        addPhys('E04', [a.id, b.id], `TOP 货物 ${a.id} 上方存在货物 ${b.id}`);
      }
    }
  }

  // E07 累计承压
  const orderDesc = Array.from({ length: n }, (_, i) => i).sort(
    (a, b) => placements[b].z + placements[b].h - (placements[a].z + placements[a].h),
  );
  const loadOnKg = new Array<number>(n).fill(0);
  for (const idx of orderDesc) {
    const a = placements[idx];
    if (a.z === 0 || supporters[idx].length === 0) continue;
    const totalDown = (a.weightKg ?? 0) + loadOnKg[idx];
    const sumArea = supporters[idx].reduce((s, e) => s + e.area, 0);
    if (sumArea <= 0) continue;
    for (const e of supporters[idx]) {
      loadOnKg[e.idx] += totalDown * (e.area / sumArea);
    }
  }
  for (let i = 0; i < n; i++) {
    const p = placements[i];
    if (p.maxLoadKg != null && loadOnKg[i] > p.maxLoadKg + 1e-6) {
      addPhys('E07', [p.id], `货物 ${p.id} 累计承压超限`);
    }
  }

  // E08 可达性
  for (let i = 0; i < n; i++) {
    const a = placements[i];
    if (a.seq <= 0) continue;
    for (let j = 0; j < n; j++) {
      const b = placements[j];
      if (i === j || b.seq <= 0 || b.seq >= a.seq) continue;
      if (
        overlap1D(a.x, container.lengthMm, b.x, b.x + b.l) > 0 &&
        overlap1D(a.y, a.y + a.w, b.y, b.y + b.w) > 0 &&
        overlap1D(a.z, a.z + a.h, b.z, b.z + b.h) > 0
      ) {
        if (rules.relaxedLayout) {
          relaxedBlockedIds.push(a.id);
          break;
        }
        addErr('E08', [a.id, b.id], `货物 ${a.id} 路径被 ${b.id} 阻挡`);
      }
    }
  }

  // E09 门口
  if (!container.loadingMode || container.loadingMode === 'DOOR') {
    const effDoorW = container.doorWidthMm - 2 * rules.clearanceMm.door;
    const effDoorH = container.doorHeightMm - rules.clearanceMm.door;
    for (const p of placements) {
      if (rules.relaxedLayout) {
        if (
          2 * p.y < container.widthMm - effDoorW ||
          2 * (p.y + p.w) > container.widthMm + effDoorW ||
          p.z < 0 ||
          p.z + p.h > effDoorH
        ) {
          relaxedDoorIds.push(p.id);
        }
      } else if (rules.allowLiftInsideDoor) {
        if (p.w > effDoorW || p.h > effDoorH || p.z < 0) {
          addErr('E09', [p.id], `货物 ${p.id} 单件尺寸无法通过门口`);
        }
      } else if (
        2 * p.y < container.widthMm - effDoorW ||
        2 * (p.y + p.w) > container.widthMm + effDoorW ||
        p.z < 0 ||
        p.z + p.h > effDoorH
      ) {
        addErr('E09', [p.id], `货物 ${p.id} 无法通过门口`);
      }
    }
  }

  if (rules.relaxedLayout) {
    if (relaxedDoorIds.length > 0) {
      addWarn('E09', relaxedDoorIds, `自由参考模式：${relaxedDoorIds.length} 件货物超出直线箱门净空，需箱内举升/侧移装入`);
    }
    if (relaxedBridgeIds.length > 0) {
      addWarn('W07', relaxedBridgeIds, `自由参考模式：${relaxedBridgeIds.length} 件货物采用跨列搭接（支撑率 30%~75%），现场请注意垫板/加固`);
    }
    if (relaxedBlockedIds.length > 0) {
      addWarn('E08', relaxedBlockedIds, `自由参考模式：${relaxedBlockedIds.length} 件货物未限制直线推入顺序`);
    }
    if (relaxedLateSupIds.length > 0) {
      addWarn('E12', relaxedLateSupIds, `自由参考模式：${relaxedLateSupIds.length} 件货物参考序号与支撑顺序存在交叉`);
    }
  }

  // E14 seq/step
  if (n > 0) {
    const bySeq = [...placements].sort((a, b) => a.seq - b.seq);
    if (bySeq.some((p, i) => p.seq !== i + 1)) {
      addPhys('E14', [], 'seq 不连续');
    }
    let prevStep = 0;
    for (const p of bySeq) {
      if (p.step < 1 || p.step < prevStep || p.step > prevStep + 1) {
        addPhys('E14', [], 'step 不连续或倒退');
        break;
      }
      prevStep = p.step;
    }
  }

  // E11 & W01 & W02
  let totalWeight = 0;
  let sumWX = 0, sumWY = 0, sumWZ = 0;
  const unknownIds: string[] = [];
  for (const p of placements) {
    if (p.weightKg == null) {
      unknownIds.push(p.id);
    } else {
      totalWeight += p.weightKg;
      sumWX += p.weightKg * (p.x + p.l / 2);
      sumWY += p.weightKg * (p.y + p.w / 2);
      sumWZ += p.weightKg * (p.z + p.h / 2);
    }
  }
  const fullyVerified = unknownIds.length === 0;
  if (!fullyVerified) {
    addWarn('W01', unknownIds, '存在未知重量货物');
  }
  if (container.maxWeightKg > 0 && totalWeight > container.maxWeightKg + 1e-6) {
    addErr('E11', [], '总载重超限');
  }
  if (fullyVerified && totalWeight > 0) {
    const cx = sumWX / totalWeight;
    const cy = sumWY / totalWeight;
    const offX = Math.abs(cx - container.lengthMm / 2) / container.lengthMm;
    const offY = Math.abs(cy - container.widthMm / 2) / container.widthMm;
    if (offX > rules.cogLimit.x || offY > rules.cogLimit.y) {
      addWarn('W02', [], '整箱重心偏移超限');
    }
  }

  const errorCount = issues.filter((i) => i.level === 'ERROR').length;
  const warningCount = issues.filter((i) => i.level === 'WARNING').length;
  return {
    valid: errorCount === 0,
    fullyVerified,
    errorCount,
    warningCount,
    issues,
  };
}
