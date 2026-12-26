import type {
  ContainerType,
  OrderItem,
  Orientation,
  Placement,
  RuleConfig,
  ValidationReport,
} from '../types';
import { applyOrient, validatePlanTS } from '../validator/validator';

export type SnapDirection = 'rear' | 'door' | 'left' | 'right';

export interface SafeEditResult {
  ok: boolean;
  placements: Placement[];
  selected?: Placement | null;
  report: ValidationReport;
  message: string;
}

/** 按物理装载顺序 (X ASC, Z ASC, Y ASC) 重排 seq 与 step，防止手工调整触发 E08/E12 假阳性 */
export function reorderForLoading(placements: Placement[], maxItemsPerStep = 12): Placement[] {
  const limit = Math.max(1, maxItemsPerStep);
  const sorted = placements.slice().sort((a, b) => {
    if (a.x !== b.x) return a.x - b.x;
    if (a.z !== b.z) return a.z - b.z;
    if (a.y !== b.y) return a.y - b.y;
    return a.id.localeCompare(b.id);
  });
  let step = 0;
  let lastKey = '';
  let stepCount = 0;
  return sorted.map((p, idx) => {
    const key = `${p.itemCode}|${p.z}|${p.orient}`;
    if (key !== lastKey || stepCount >= limit) {
      step++;
      stepCount = 0;
      lastKey = key;
    }
    stepCount++;
    return { ...p, seq: idx + 1, step };
  });
}

/** 计算货物在当前 (x, y) 下方最高合法支撑面的 Z 坐标 (mm) */
export function computeDropZ(target: Placement, all: Placement[]): number {
  let maxTop = 0;
  const x1 = target.x;
  const x2 = target.x + target.l;
  const y1 = target.y;
  const y2 = target.y + target.w;
  for (const other of all) {
    if (other.id === target.id) continue;
    const ox = Math.min(x2, other.x + other.l) - Math.max(x1, other.x);
    const oy = Math.min(y2, other.y + other.w) - Math.max(y1, other.y);
    if (ox > 0 && oy > 0) {
      const top = other.z + other.h;
      if (top <= target.z + Math.max(2, Math.floor(target.h * 0.5)) && top > maxTop) {
        maxTop = top;
      }
    }
  }
  return maxTop;
}

/** 仅按下方任意重叠件的最高顶面计算落位 Z（适合从高处自由落位/平面拖拽落位） */
function computeLandingZ(x: number, y: number, l: number, w: number, all: Placement[], ignoreId?: string): number {
  let maxTop = 0;
  for (const other of all) {
    if (ignoreId && other.id === ignoreId) continue;
    const ox = Math.min(x + l, other.x + other.l) - Math.max(x, other.x);
    const oy = Math.min(y + w, other.y + other.w) - Math.max(y, other.y);
    if (ox > 0 && oy > 0) {
      const top = other.z + other.h;
      if (top > maxTop) maxTop = top;
    }
  }
  return maxTop;
}

/** 获取有效摆放边界（与后端 computeEffectiveBounds 保持一致） */
function getEffectiveBounds(container: ContainerType, rules: RuleConfig) {
  const cl = rules.clearanceMm ?? { rear: 0, left: 0, right: 0, top: 0, door: 0 };
  const effDoorW = container.doorWidthMm - 2 * cl.door;
  const effDoorH = container.doorHeightMm - cl.door;
  const doorMinY = Math.max(0, Math.ceil((container.widthMm - effDoorW) / 2));
  const doorMaxY = Math.min(container.widthMm, Math.floor((container.widthMm + effDoorW) / 2));

  let minY = cl.left;
  let maxY = container.widthMm - cl.right;
  let maxZ = container.heightMm - cl.top;
  if (!rules.allowLiftInsideDoor && !rules.relaxedLayout) {
    if (doorMinY > minY) minY = doorMinY;
    if (doorMaxY < maxY) maxY = doorMaxY;
    if (effDoorH < maxZ) maxZ = effDoorH;
  }
  return {
    minX: cl.rear,
    maxX: container.lengthMm,
    minY,
    maxY,
    minZ: 0,
    maxZ,
    effDoorW,
    effDoorH,
  };
}

/** 将物理校验报错翻译为简洁、面向现场人员的中文提示 */
export function summarizePhysicsError(report: ValidationReport): string {
  const err = report.issues.find((i) => i.level === 'ERROR');
  if (!err) return '';
  switch (err.code) {
    case 'E01':
      return '超出集装箱内部边界，已阻止';
    case 'E02':
      return '与相邻货物碰撞重叠，已阻止';
    case 'E03':
      return '底部支撑面积不足（会悬空倾倒），已阻止';
    case 'E04':
      return '违反 TOP 顶部禁压规则，已阻止';
    case 'E05':
      return 'BOTTOM 货物不能叠放在普通货物之上，已阻止';
    case 'E06':
      return '该货物不允许此摆放朝向，已阻止';
    case 'E07':
      return '超过下方货物最大承压限制，已阻止';
    case 'E08':
      return '装入路径被前方货物阻挡，已阻止';
    case 'E09':
      return '无法通过集装箱门口净高/净宽限制，已阻止';
    case 'E10':
      return '重心超出支撑面不稳定，已阻止';
    case 'E11':
      return '超过集装箱最大载重限制，已阻止';
    case 'E13':
      return '超过订单允许数量上限，已阻止';
    default:
      return err.message || '违反物理约束，已阻止';
  }
}

/** 还原原始尺寸并按新姿态计算 (l, w, h) */
export function rotatePlacementOrient(
  p: Placement,
  nextOrient: Orientation,
  items?: OrderItem[],
): Placement {
  const matched = items?.find((it) => it.code === p.itemCode);
  let orig: [number, number, number];
  if (matched) {
    orig = [matched.lengthMm, matched.widthMm, matched.heightMm];
  } else {
    switch (p.orient) {
      case 'xyz': orig = [p.l, p.w, p.h]; break;
      case 'xzy': orig = [p.l, p.h, p.w]; break;
      case 'yxz': orig = [p.w, p.l, p.h]; break;
      case 'yzx': orig = [p.h, p.l, p.w]; break;
      case 'zxy': orig = [p.w, p.h, p.l]; break;
      case 'zyx': orig = [p.h, p.w, p.l]; break;
      default: orig = [p.l, p.w, p.h];
    }
  }
  const dims = applyOrient(orig[0], orig[1], orig[2], nextOrient);
  if (!dims) return p;
  const [nl, nw, nh] = dims;
  return { ...p, l: nl, w: nw, h: nh, orient: nextOrient };
}

/** 统一物理门禁校验：只有不产生新物理 ERROR 才允许提交 */
function validateCandidate(
  container: ContainerType,
  rules: RuleConfig,
  candidatePlacements: Placement[],
  orderItems: OrderItem[],
  baselineErrorCount: number,
): { ok: boolean; ordered: Placement[]; report: ValidationReport } {
  const ordered = reorderForLoading(candidatePlacements, rules.maxItemsPerStep ?? 12);
  const report = validatePlanTS(container, rules, ordered, orderItems);
  const ok = report.valid || report.errorCount <= baselineErrorCount;
  return { ok: report.valid && ok, ordered, report };
}

function getBaselineErrors(
  container: ContainerType,
  rules: RuleConfig,
  placements: Placement[],
  orderItems: OrderItem[],
): number {
  const ordered = reorderForLoading(placements, rules.maxItemsPerStep ?? 12);
  return validatePlanTS(container, rules, ordered, orderItems).errorCount;
}

/**
 * 严格物理移动单件货物到目标 (targetX, targetY, optional targetZ)：
 * - 自动裁剪在箱内边界
 * - 自动贴合到当前高度层（或落地支撑面）
 * - 完整通过 E01–E14 物理校验才生效，绝不穿模/越界/悬空
 */
export function trySafeMovePlacement(
  container: ContainerType,
  rules: RuleConfig,
  placements: Placement[],
  orderItems: OrderItem[],
  targetId: string,
  targetX: number,
  targetY: number,
  targetZ?: number,
): SafeEditResult {
  const cur = placements.find((p) => p.id === targetId);
  const baseErr = getBaselineErrors(container, rules, placements, orderItems);
  const curReport = validatePlanTS(
    container,
    rules,
    reorderForLoading(placements, rules.maxItemsPerStep ?? 12),
    orderItems,
  );
  if (!cur) {
    return { ok: false, placements, selected: null, report: curReport, message: '未找到选中的货物' };
  }

  const b = getEffectiveBounds(container, rules);
  const clampedX = Math.max(b.minX, Math.min(b.maxX - cur.l, Math.round(targetX)));
  const clampedY = Math.max(b.minY, Math.min(b.maxY - cur.w, Math.round(targetY)));

  // 候选 Z 顺序：优先保持指定/当前 Z，其次按下方支撑自动落位 Z
  const zCandidates: number[] = [];
  const addZ = (zv: number) => {
    const zInt = Math.max(b.minZ, Math.min(b.maxZ - cur.h, Math.round(zv)));
    if (!zCandidates.includes(zInt)) zCandidates.push(zInt);
  };
  if (targetZ !== undefined) addZ(targetZ);
  addZ(cur.z);
  const dropped = computeDropZ({ ...cur, x: clampedX, y: clampedY }, placements);
  addZ(dropped);
  const landed = computeLandingZ(clampedX, clampedY, cur.l, cur.w, placements, cur.id);
  addZ(landed);

  let lastReport = curReport;
  for (const z of zCandidates) {
    const moved: Placement = { ...cur, x: clampedX, y: clampedY, z };
    const next = placements.map((p) => (p.id === targetId ? moved : p));
    const check = validateCandidate(container, rules, next, orderItems, baseErr);
    lastReport = check.report;
    if (check.ok) {
      const updated = check.ordered.find((p) => p.id === targetId) ?? moved;
      return {
        ok: true,
        placements: check.ordered,
        selected: updated,
        report: check.report,
        message: `已移动至 (${updated.x}, ${updated.y}, ${updated.z}) mm`,
      };
    }
  }

  return {
    ok: false,
    placements,
    selected: cur,
    report: lastReport,
    message: summarizePhysicsError(lastReport),
  };
}

/**
 * 一键方向贴靠（往箱底/箱门/左壁/右壁滑动到碰到边界或相邻货物的最大合法位置），
 * 过程使用二分逼近，自动防穿模、防悬空、防超界。
 */
export function trySafeSlidePlacement(
  container: ContainerType,
  rules: RuleConfig,
  placements: Placement[],
  orderItems: OrderItem[],
  targetId: string,
  direction: SnapDirection,
  stepMm?: number,
): SafeEditResult {
  const cur = placements.find((p) => p.id === targetId);
  const curReport = validatePlanTS(
    container,
    rules,
    reorderForLoading(placements, rules.maxItemsPerStep ?? 12),
    orderItems,
  );
  if (!cur) {
    return { ok: false, placements, selected: null, report: curReport, message: '未找到选中的货物' };
  }

  const b = getEffectiveBounds(container, rules);
  const dx = direction === 'rear' ? -1 : direction === 'door' ? 1 : 0;
  const dy = direction === 'left' ? -1 : direction === 'right' ? 1 : 0;

  // 若指定了步进距离，直接按步进尝试，否则滑动到最大贴靠距离
  if (stepMm && stepMm > 0) {
    const nx = cur.x + dx * stepMm;
    const ny = cur.y + dy * stepMm;
    const direct = trySafeMovePlacement(container, rules, placements, orderItems, targetId, nx, ny);
    if (direct.ok) return direct;
    // 如果一步跨过障碍，自动二分退让找到最大可走距离（贴紧箱壁或相邻件）
    let lo = 0;
    let hi = stepMm;
    let best: SafeEditResult | null = null;
    for (let iter = 0; iter < 8 && hi - lo > 1; iter++) {
      const mid = Math.floor((lo + hi) / 2);
      const res = trySafeMovePlacement(
        container,
        rules,
        placements,
        orderItems,
        targetId,
        cur.x + dx * mid,
        cur.y + dy * mid,
      );
      if (res.ok) {
        best = res;
        lo = mid;
      } else {
        hi = mid;
      }
    }
    return best ?? direct;
  }

  // 无步进（一键贴靠）：计算沿该方向到箱壁或同高度相邻货物的精确障碍距离
  let maxDist = 0;
  if (direction === 'rear') maxDist = cur.x - b.minX;
  else if (direction === 'door') maxDist = b.maxX - (cur.x + cur.l);
  else if (direction === 'left') maxDist = cur.y - b.minY;
  else maxDist = b.maxY - (cur.y + cur.w);

  for (const o of placements) {
    if (o.id === cur.id) continue;
    const zOverlap = Math.min(cur.z + cur.h, o.z + o.h) - Math.max(cur.z, o.z) > 0;
    if (!zOverlap) continue;
    if (dx !== 0) {
      const yOverlap = Math.min(cur.y + cur.w, o.y + o.w) - Math.max(cur.y, o.y) > 0;
      if (!yOverlap) continue;
      if (direction === 'rear' && o.x + o.l <= cur.x) {
        maxDist = Math.min(maxDist, cur.x - (o.x + o.l));
      } else if (direction === 'door' && o.x >= cur.x + cur.l) {
        maxDist = Math.min(maxDist, o.x - (cur.x + cur.l));
      }
    } else {
      const xOverlap = Math.min(cur.x + cur.l, o.x + o.l) - Math.max(cur.x, o.x) > 0;
      if (!xOverlap) continue;
      if (direction === 'left' && o.y + o.w <= cur.y) {
        maxDist = Math.min(maxDist, cur.y - (o.y + o.w));
      } else if (direction === 'right' && o.y >= cur.y + cur.w) {
        maxDist = Math.min(maxDist, o.y - (cur.y + cur.w));
      }
    }
  }

  if (maxDist <= 0) {
    return {
      ok: false,
      placements,
      selected: cur,
      report: curReport,
      message: '该方向已贴紧箱壁或相邻货物',
    };
  }

  const fullTry = trySafeMovePlacement(
    container,
    rules,
    placements,
    orderItems,
    targetId,
    cur.x + dx * maxDist,
    cur.y + dy * maxDist,
  );
  if (fullTry.ok) return fullTry;

  // 若贴到底会导致支撑不足（如顶层滑出下方支撑），二分找最大合法贴靠距离
  let lo = 0;
  let hi = maxDist;
  let best: SafeEditResult | null = null;
  for (let iter = 0; iter < 12 && hi - lo > 1; iter++) {
    const mid = Math.floor((lo + hi) / 2);
    const res = trySafeMovePlacement(
      container,
      rules,
      placements,
      orderItems,
      targetId,
      cur.x + dx * mid,
      cur.y + dy * mid,
    );
    if (res.ok) {
      best = res;
      lo = mid;
    } else {
      hi = mid;
    }
  }
  return best ?? fullTry;
}

/**
 * 一键旋转 90°（在订单允许朝向间切换；若原地旋转稍微超壁则自动向箱内微退让并校验物理合法性）
 */
export function trySafeRotatePlacement(
  container: ContainerType,
  rules: RuleConfig,
  placements: Placement[],
  orderItems: OrderItem[],
  targetId: string,
  explicitOrient?: Orientation,
): SafeEditResult {
  const cur = placements.find((p) => p.id === targetId);
  const baseErr = getBaselineErrors(container, rules, placements, orderItems);
  const curReport = validatePlanTS(
    container,
    rules,
    reorderForLoading(placements, rules.maxItemsPerStep ?? 12),
    orderItems,
  );
  if (!cur) {
    return { ok: false, placements, selected: null, report: curReport, message: '未找到选中的货物' };
  }

  const ordItem = orderItems.find((it) => it.code === cur.itemCode);
  const allowed: Orientation[] =
    ordItem && ordItem.orientations.length > 0 ? ordItem.orientations : ['xyz', 'yxz'];

  let nextOrient: Orientation;
  if (explicitOrient) {
    if (!allowed.includes(explicitOrient)) {
      return {
        ok: false,
        placements,
        selected: cur,
        report: curReport,
        message: `该型号不允许朝向 ${explicitOrient}`,
      };
    }
    nextOrient = explicitOrient;
  } else {
    if (allowed.length <= 1) {
      return {
        ok: false,
        placements,
        selected: cur,
        report: curReport,
        message: '该型号仅允许固定朝向，无法旋转',
      };
    }
    const curIdx = allowed.indexOf(cur.orient);
    nextOrient = allowed[(curIdx + 1) % allowed.length];
  }

  const rotated = rotatePlacementOrient(cur, nextOrient, orderItems);
  if (rotated.l === cur.l && rotated.w === cur.w && rotated.h === cur.h && rotated.orient === cur.orient) {
    return { ok: false, placements, selected: cur, report: curReport, message: '旋转后尺寸未变化' };
  }

  const b = getEffectiveBounds(container, rules);
  // 尝试：原地、向内退让贴边、中心对齐
  const offsets: [number, number][] = [
    [cur.x, cur.y],
    [Math.min(cur.x, b.maxX - rotated.l), Math.min(cur.y, b.maxY - rotated.w)],
    [cur.x + cur.l - rotated.l, cur.y],
    [cur.x, cur.y + cur.w - rotated.w],
    [cur.x + Math.round((cur.l - rotated.l) / 2), cur.y + Math.round((cur.w - rotated.w) / 2)],
  ];

  let lastReport = curReport;
  for (const [ox, oy] of offsets) {
    const cx = Math.max(b.minX, Math.min(b.maxX - rotated.l, ox));
    const cy = Math.max(b.minY, Math.min(b.maxY - rotated.w, oy));
    const cz = Math.min(cur.z, b.maxZ - rotated.h);
    const cand: Placement = { ...rotated, x: cx, y: cy, z: Math.max(b.minZ, cz) };
    const next = placements.map((p) => (p.id === targetId ? cand : p));
    const check = validateCandidate(container, rules, next, orderItems, baseErr);
    lastReport = check.report;
    if (check.ok) {
      const updated = check.ordered.find((p) => p.id === targetId) ?? cand;
      return {
        ok: true,
        placements: check.ordered,
        selected: updated,
        report: check.report,
        message: `已旋转为 ${updated.l}×${updated.w}×${updated.h} mm`,
      };
    }
  }

  return {
    ok: false,
    placements,
    selected: cur,
    report: lastReport,
    message: `无法旋转：${summarizePhysicsError(lastReport)}`,
  };
}

/**
 * 一键交换两件货物位置（严格校验 E01–E14：若两件尺寸或承压不兼容则自动拒绝）
 */
export function trySafeSwapPlacements(
  container: ContainerType,
  rules: RuleConfig,
  placements: Placement[],
  orderItems: OrderItem[],
  idA: string,
  idB: string,
): SafeEditResult {
  const a = placements.find((p) => p.id === idA);
  const b = placements.find((p) => p.id === idB);
  const baseErr = getBaselineErrors(container, rules, placements, orderItems);
  const curReport = validatePlanTS(
    container,
    rules,
    reorderForLoading(placements, rules.maxItemsPerStep ?? 12),
    orderItems,
  );
  if (!a || !b || a.id === b.id) {
    return { ok: false, placements, selected: a ?? null, report: curReport, message: '请选择两件不同货物进行交换' };
  }

  const next = placements.map((p) => {
    if (p.id === a.id) return { ...p, x: b.x, y: b.y, z: b.z };
    if (p.id === b.id) return { ...p, x: a.x, y: a.y, z: a.z };
    return p;
  });

  const check = validateCandidate(container, rules, next, orderItems, baseErr);
  if (check.ok) {
    const updatedA = check.ordered.find((p) => p.id === a.id) ?? null;
    return {
      ok: true,
      placements: check.ordered,
      selected: updatedA,
      report: check.report,
      message: `已互换 ${a.id} 与 ${b.id} 的位置`,
    };
  }

  return {
    ok: false,
    placements,
    selected: a,
    report: check.report,
    message: `无法互换：${summarizePhysicsError(check.report)}`,
  };
}

/**
 * 一键移出单件货物（自动校验移除后上方不能悬空，绝不破坏物理支撑）
 */
export function trySafeRemovePlacement(
  container: ContainerType,
  rules: RuleConfig,
  placements: Placement[],
  orderItems: OrderItem[],
  targetId: string,
): SafeEditResult {
  const cur = placements.find((p) => p.id === targetId);
  const baseErr = getBaselineErrors(container, rules, placements, orderItems);
  const curReport = validatePlanTS(
    container,
    rules,
    reorderForLoading(placements, rules.maxItemsPerStep ?? 12),
    orderItems,
  );
  if (!cur) {
    return { ok: false, placements, selected: null, report: curReport, message: '未找到选中的货物' };
  }

  const next = placements.filter((p) => p.id !== targetId);
  const check = validateCandidate(container, rules, next, orderItems, baseErr);
  if (check.ok) {
    return {
      ok: true,
      placements: check.ordered,
      selected: null,
      report: check.report,
      message: `已移出 ${cur.id}（剩余 ${check.ordered.length} 件）`,
    };
  }

  return {
    ok: false,
    placements,
    selected: cur,
    report: check.report,
    message: `不能移出 ${cur.id}：上方还有其他货物压在上面`,
  };
}

/**
 * 一键自动补装 1 件指定型号的未装货物：
 * 扫描箱内所有候选空位（箱底角落 + 相邻件边角 + 各货物顶面）与全部允许朝向，
 * 找到严格通过 E01–E14 的最优靠深位置并放入；若确实放不下则提示原因。
 */
export function trySafeAddUnplacedItem(
  container: ContainerType,
  rules: RuleConfig,
  placements: Placement[],
  orderItems: OrderItem[],
  itemCode: string,
): SafeEditResult {
  const baseErr = getBaselineErrors(container, rules, placements, orderItems);
  const curReport = validatePlanTS(
    container,
    rules,
    reorderForLoading(placements, rules.maxItemsPerStep ?? 12),
    orderItems,
  );
  const ordItem = orderItems.find((it) => it.code === itemCode);
  if (!ordItem) {
    return { ok: false, placements, selected: null, report: curReport, message: '订单中不存在该型号' };
  }

  const usedNos = new Set(placements.filter((p) => p.itemCode === itemCode).map((p) => p.itemNo));
  if (usedNos.size >= ordItem.quantity) {
    return { ok: false, placements, selected: null, report: curReport, message: '该型号已全部装完，不能超过订单数量' };
  }
  let nextNo = 1;
  while (usedNos.has(nextNo)) nextNo++;

  const b = getEffectiveBounds(container, rules);
  const orients: Orientation[] = ordItem.orientations.length > 0 ? ordItem.orientations : ['xyz', 'yxz'];

  // 构造极值候选点（箱底 + 现有货物右侧/前侧/顶面角点）
  const ptSet = new Set<string>();
  const pts: [number, number, number][] = [];
  const addPt = (x: number, y: number, z: number) => {
    if (x < b.minX || y < b.minY || z < b.minZ) return;
    const key = `${x}|${y}|${z}`;
    if (ptSet.has(key)) return;
    ptSet.add(key);
    pts.push([x, y, z]);
  };

  addPt(b.minX, b.minY, b.minZ);
  for (const p of placements) {
    // 优先同型号顶部堆叠，再扫描箱底和其余顶面
    addPt(p.x, p.y, p.z + p.h);
    addPt(p.x + p.l, p.y, p.z);
    addPt(p.x, p.y + p.w, p.z);
    addPt(p.x + p.l, b.minY, b.minZ);
    addPt(b.minX, p.y + p.w, b.minZ);
  }
  // 贴右壁角点也纳入候选
  for (const orient of orients) {
    const dims = applyOrient(ordItem.lengthMm, ordItem.widthMm, ordItem.heightMm, orient);
    if (!dims) continue;
    const [, nw] = dims;
    if (b.maxY - nw >= b.minY) {
      addPt(b.minX, b.maxY - nw, b.minZ);
      for (const p of placements) {
        addPt(p.x + p.l, b.maxY - nw, p.z);
        addPt(p.x, b.maxY - nw, p.z + p.h);
      }
    }
  }

  // 按最深(X小) -> 同型号上方优先 -> 高度低(Z小) -> 左到右排序
  pts.sort((a, c) => {
    if (a[0] !== c[0]) return a[0] - c[0];
    if (a[2] !== c[2]) return a[2] - c[2];
    return a[1] - c[1];
  });

  // 限制最大测试次数，确保 UI 响应 < 30ms
  let tried = 0;
  for (const [px, py, pz] of pts) {
    if (tried > 240) break;
    for (const orient of orients) {
      const dims = applyOrient(ordItem.lengthMm, ordItem.widthMm, ordItem.heightMm, orient);
      if (!dims) continue;
      const [nl, nw, nh] = dims;
      if (px + nl > b.maxX || py + nw > b.maxY || pz + nh > b.maxZ) continue;
      if (nw > b.effDoorW || nh > b.effDoorH) continue;

      // 快速 O(N) 碰撞 + 支撑必要条件 + TOP 禁压剪枝，避免无效候选触发全量 O(N^2) 校验
      const tol = rules.toleranceMm ?? 1;
      const minSupArea = (rules.minSupportRatio > 0 ? rules.minSupportRatio : 0.75) * nl * nw;
      let hit = false;
      let sumSupArea = 0;
      for (const o of placements) {
        const ox = Math.min(px + nl, o.x + o.l) - Math.max(px, o.x);
        const oy = Math.min(py + nw, o.y + o.w) - Math.max(py, o.y);
        if (ox <= 0 || oy <= 0) continue;
        // 3D 重叠碰撞
        if (pz < o.z + o.h && pz + nh > o.z) {
          hit = true;
          break;
        }
        // 严格 TOP 禁压：不能放到 TOP 货正上方，且 TOP 货不能放到其他货下方
        if (o.levelTag === 'TOP' && pz >= o.z + o.h - tol) {
          hit = true;
          break;
        }
        if (ordItem.levelTag === 'TOP' && o.z >= pz + nh - tol) {
          hit = true;
          break;
        }
        // 累计下方接触面支撑面积（作为并集面积上界进行无损剪枝）
        if (pz > 0 && Math.abs(o.z + o.h - pz) <= tol) {
          if (ordItem.levelTag === 'BOTTOM' && o.levelTag !== 'BOTTOM') {
            hit = true;
            break;
          }
          sumSupArea += ox * oy;
        }
      }
      if (hit) continue;
      if (pz > 0 && sumSupArea + 1e-6 < minSupArea) continue;
      if (ordItem.levelTag === 'TOP' && rules.topMustBeRaised && pz === 0) continue;

      tried++;
      const newPlacement: Placement = {
        id: `${itemCode}-${String(nextNo).padStart(2, '0')}`,
        itemCode,
        itemNo: nextNo,
        x: px,
        y: py,
        z: pz,
        l: nl,
        w: nw,
        h: nh,
        orient,
        weightKg: ordItem.weightKg,
        maxLoadKg: ordItem.maxLoadKg,
        levelTag: ordItem.levelTag,
        priority: ordItem.priority,
        seq: placements.length + 1,
        step: 1,
      };
      const next = [...placements, newPlacement];
      const check = validateCandidate(container, rules, next, orderItems, baseErr);
      if (check.ok) {
        const placed = check.ordered.find((p) => p.id === newPlacement.id) ?? newPlacement;
        return {
          ok: true,
          placements: check.ordered,
          selected: placed,
          report: check.report,
          message: `已自动补装 ${placed.id} (${placed.l}×${placed.w}×${placed.h} mm)`,
        };
      }
    }
  }

  return {
    ok: false,
    placements,
    selected: null,
    report: curReport,
    message: `箱内暂无满足物理约束的空位可装入 ${itemCode}`,
  };
}
