import type { ContainerType, OrderItem, Placement } from '../types';
import { getItemColorHex } from '../render/palette';

export interface LogicalLayerGroup {
  layerNo: number;
  placements: Placement[];
  minZ: number;
  maxZ: number;
}

export interface PlanarLegendItem {
  displayNo: string;
  itemCode: string;
  name: string;
  lengthMm: number;
  widthMm: number;
  heightMm: number;
  orderQty: number | null;
  placedQty: number;
  diff: number | null; // placedQty - orderQty; null when orderQty unknown
  color: string;
  orientsUsed: string[];
}

export interface PlanarRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * 按 docs/02-数据契约与测试规范_v2.2.md §15.6.2 与 docs/08 §5.4 计算每件货物的逻辑堆叠层（layerNo）：
 * - 地面货物 (z === 0)：layerNo = 1
 * - 非地面货物：layerNo = max(所有直接支撑货物的 layerNo) + 1
 * 不同真实高度 z 的货物允许归属同一逻辑层，不强制同层同 z。
 */
export function computeLogicalLayers(
  placements: Placement[],
  toleranceMm = 1,
): {
  layerById: Map<string, number>;
  layers: LogicalLayerGroup[];
} {
  const tol = Math.max(0, toleranceMm);
  const sorted = placements.slice().sort((a, b) => {
    if (a.z !== b.z) return a.z - b.z;
    if (a.x !== b.x) return a.x - b.x;
    if (a.y !== b.y) return a.y - b.y;
    return a.seq - b.seq;
  });

  const layerById = new Map<string, number>();

  for (let i = 0; i < sorted.length; i++) {
    const cur = sorted[i];
    if (cur.z <= tol) {
      layerById.set(cur.id, 1);
      continue;
    }

    let maxSupLayer = 0;
    const cx1 = cur.x;
    const cx2 = cur.x + cur.l;
    const cy1 = cur.y;
    const cy2 = cur.y + cur.w;

    for (let j = 0; j < i; j++) {
      const below = sorted[j];
      const belowTop = below.z + below.h;
      if (Math.abs(belowTop - cur.z) > tol) continue;
      if (below.x < cx2 && below.x + below.l > cx1 && below.y < cy2 && below.y + below.w > cy1) {
        const lno = layerById.get(below.id) ?? 1;
        if (lno > maxSupLayer) maxSupLayer = lno;
      }
    }

    layerById.set(cur.id, maxSupLayer > 0 ? maxSupLayer + 1 : 1);
  }

  const groupMap = new Map<number, Placement[]>();
  for (const p of sorted) {
    const lno = layerById.get(p.id) ?? 1;
    const arr = groupMap.get(lno);
    if (arr) arr.push(p);
    else groupMap.set(lno, [p]);
  }

  const layers: LogicalLayerGroup[] = Array.from(groupMap.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([layerNo, list]) => {
      let minZ = Infinity;
      let maxZ = -Infinity;
      for (const p of list) {
        if (p.z < minZ) minZ = p.z;
        if (p.z > maxZ) maxZ = p.z;
      }
      return {
        layerNo,
        placements: list,
        minZ: Number.isFinite(minZ) ? minZ : 0,
        maxZ: Number.isFinite(maxZ) ? maxZ : 0,
      };
    });

  return { layerById, layers };
}

/**
 * 按 docs/03 §16A.2 与 docs/08 §7.3 将正式 Placement 坐标映射为二维 SVG 平面矩形：
 * - 上方为箱内深处 (x = 0)，下方为箱门 (x = L)
 * - 左侧为 y 较小一侧，右侧为 y 较大一侧
 * - Placement.l / Placement.w 已是最终摆放尺寸，禁止按 orient 再次交换
 */
export function projectPlacementToPlanarRect(
  placement: Placement,
  container: ContainerType,
  drawingWidth: number,
  offsetX = 0,
  offsetY = 0,
): PlanarRect {
  const scale = container.widthMm > 0 ? drawingWidth / container.widthMm : 1;
  return {
    x: offsetX + placement.y * scale,
    y: offsetY + placement.x * scale,
    width: placement.w * scale,
    height: placement.l * scale,
  };
}

/**
 * 构建二维平面图右侧货物图例与订单数量差异表（docs/03 §16A.3 / docs/08 §7.4–7.5）。
 */
export function buildPlanarLegend(
  placements: Placement[],
  orderItems: OrderItem[] = [],
): {
  legend: PlanarLegendItem[];
  displayNoByCode: Map<string, string>;
} {
  const placedCountByCode = new Map<string, number>();
  const orientsByCode = new Map<string, Set<string>>();
  const sampleByCode = new Map<string, Placement>();

  for (const p of placements) {
    placedCountByCode.set(p.itemCode, (placedCountByCode.get(p.itemCode) ?? 0) + 1);
    if (!orientsByCode.has(p.itemCode)) orientsByCode.set(p.itemCode, new Set());
    orientsByCode.get(p.itemCode)!.add(p.orient);
    if (!sampleByCode.has(p.itemCode)) sampleByCode.set(p.itemCode, p);
  }

  const seenCodes = new Set<string>();
  const orderedCodes: string[] = [];
  const orderMap = new Map<string, OrderItem>();

  for (const it of orderItems) {
    orderMap.set(it.code, it);
    if (!seenCodes.has(it.code)) {
      seenCodes.add(it.code);
      orderedCodes.push(it.code);
    }
  }
  for (const code of placedCountByCode.keys()) {
    if (!seenCodes.has(code)) {
      seenCodes.add(code);
      orderedCodes.push(code);
    }
  }

  const displayNoByCode = new Map<string, string>();
  const legend: PlanarLegendItem[] = orderedCodes.map((code, idx) => {
    const ord = orderMap.get(code);
    const sample = sampleByCode.get(code);
    const displayNo = String(idx + 1);
    displayNoByCode.set(code, displayNo);

    const placedQty = placedCountByCode.get(code) ?? 0;
    const orderQty = ord ? ord.quantity : null;
    const diff = orderQty !== null ? placedQty - orderQty : null;

    return {
      displayNo,
      itemCode: code,
      name: ord?.name || code,
      lengthMm: ord?.lengthMm ?? sample?.l ?? 0,
      widthMm: ord?.widthMm ?? sample?.w ?? 0,
      heightMm: ord?.heightMm ?? sample?.h ?? 0,
      orderQty,
      placedQty,
      diff,
      color: getItemColorHex(code),
      orientsUsed: Array.from(orientsByCode.get(code) ?? []).sort(),
    };
  });

  return { legend, displayNoByCode };
}
