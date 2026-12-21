import type { ContainerType, OrderItem, Placement } from '../types';
import { getItemColorHex } from '../render/palette';

export interface LogicalLayerGroup {
  layerNo: number;
  placements: Placement[];
  minZ: number;
  maxZ: number;
}

export interface PlacedDimStat {
  l: number;
  w: number;
  h: number;
  count: number;
  orient: string;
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
  placedDims: PlacedDimStat[];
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
  const dimsByCode = new Map<string, Map<string, PlacedDimStat>>();
  const sampleByCode = new Map<string, Placement>();

  for (const p of placements) {
    placedCountByCode.set(p.itemCode, (placedCountByCode.get(p.itemCode) ?? 0) + 1);
    if (!orientsByCode.has(p.itemCode)) orientsByCode.set(p.itemCode, new Set());
    orientsByCode.get(p.itemCode)!.add(p.orient);
    if (!dimsByCode.has(p.itemCode)) dimsByCode.set(p.itemCode, new Map());
    const dimKey = `${p.l}x${p.w}x${p.h}`;
    const dimMap = dimsByCode.get(p.itemCode)!;
    const prev = dimMap.get(dimKey);
    if (prev) {
      prev.count += 1;
    } else {
      dimMap.set(dimKey, { l: p.l, w: p.w, h: p.h, count: 1, orient: p.orient });
    }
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

    const placedDims = Array.from(dimsByCode.get(code)?.values() ?? []).sort((a, b) => b.count - a.count);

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
      placedDims,
    };
  });

  return { legend, displayNoByCode };
}

/** 格式化单型号实际摆放的横(箱宽)×纵(箱长)×高(竖高)说明，与平面图贴边标注一一对应 (mm) */
export function formatLegendPlacedDims(item: PlanarLegendItem): string {
  if (item.placedDims.length === 0) {
    return `横${item.widthMm}×纵${item.lengthMm}×高${item.heightMm}`;
  }
  if (item.placedDims.length === 1) {
    const d = item.placedDims[0];
    return `横${d.w}×纵${d.l}×高${d.h}`;
  }
  return item.placedDims.map((d) => `横${d.w}×纵${d.l}×高${d.h}(${d.count})`).join(' / ');
}

/**
 * 为当前可见层中的每一种「型号 + 实际摆放尺寸(l×w×h)」仅挑选 1 个代表件 ID：
 * - 优先取最早出现的层（通常第 1 层）且靠箱底/靠左的件，避免同款 50+ 件重复标注造成画面杂乱
 * - 若同一型号存在横放与竖放两种朝向，会为每种朝向各标 1 个代表件
 */
export function selectRepresentativePlacementIds(layers: LogicalLayerGroup[]): Set<string> {
  const repIds = new Set<string>();
  const seenKey = new Set<string>();
  const sortedLayers = layers.slice().sort((a, b) => a.layerNo - b.layerNo);

  for (const ly of sortedLayers) {
    const ordered = ly.placements.slice().sort((a, b) => {
      if (a.x !== b.x) return a.x - b.x;
      if (a.y !== b.y) return a.y - b.y;
      return a.id.localeCompare(b.id);
    });
    for (const p of ordered) {
      const key = `${p.itemCode}|${p.l}x${p.w}x${p.h}`;
      if (!seenKey.has(key)) {
        seenKey.add(key);
        repIds.add(p.id);
      }
    }
  }
  return repIds;
}

export interface EdgeDimLayout {
  showTopW: boolean;
  showLeftL: boolean;
  showHeightH: boolean;
  edgeFontSize: number;
  heightFontSize: number;
  numFontSize: number;
  topWX: number;
  topWY: number;
  leftLX: number;
  leftLY: number;
  numX: number;
  numY: number;
  heightX: number;
  heightY: number;
}

/**
 * 计算代表件在二维平面矩形内的贴边尺寸布局：
 * - 上横边居中显示 p.w（沿箱宽方向尺寸）
 * - 左竖边竖排居中显示 p.l（沿箱长方向尺寸）
 * - 中心显示编号，其下方显示 H:{p.h}（竖高）
 */
export function computeEdgeDimLayout(rect: PlanarRect, isRepresentative: boolean, showDims: boolean): EdgeDimLayout {
  const minSide = Math.min(rect.width, rect.height);
  if (!isRepresentative || !showDims) {
    return {
      showTopW: false,
      showLeftL: false,
      showHeightH: false,
      edgeFontSize: 0,
      heightFontSize: 0,
      numFontSize: Math.max(8, Math.min(13, minSide * 0.44)),
      topWX: 0,
      topWY: 0,
      leftLX: 0,
      leftLY: 0,
      numX: rect.x + rect.width / 2,
      numY: rect.y + rect.height / 2 + 3.5,
      heightX: 0,
      heightY: 0,
    };
  }

  const showTopW = rect.width >= 24 && rect.height >= 22;
  const showLeftL = rect.height >= 24 && rect.width >= 22;
  const showHeightH = rect.width >= 28 && rect.height >= 32;

  const edgeFontSize = Math.max(5.6, Math.min(8, minSide * 0.17));
  const heightFontSize = Math.max(5.4, Math.min(7.2, rect.width * 0.15));
  const numFontSize = Math.max(7.2, Math.min(11.5, minSide * 0.3));

  const leftPad = showLeftL ? edgeFontSize + 2 : 0;
  const topPad = showTopW ? edgeFontSize + 2 : 0;

  const innerCenterX = rect.x + leftPad + (rect.width - leftPad) / 2;
  const innerCenterY = rect.y + topPad + (rect.height - topPad) / 2;

  return {
    showTopW,
    showLeftL,
    showHeightH,
    edgeFontSize,
    heightFontSize,
    numFontSize,
    topWX: showLeftL ? rect.x + leftPad * 0.55 + (rect.width - leftPad * 0.55) / 2 : rect.x + rect.width / 2,
    topWY: rect.y + edgeFontSize + 1.2,
    leftLX: rect.x + edgeFontSize + 0.8,
    leftLY: showTopW ? rect.y + topPad * 0.5 + (rect.height - topPad * 0.5) / 2 : rect.y + rect.height / 2,
    numX: innerCenterX,
    numY: innerCenterY + (showHeightH ? -1.2 : numFontSize * 0.34),
    heightX: innerCenterX,
    heightY: innerCenterY + heightFontSize + 1.4,
  };
}

export interface PlanarExportSvgOptions {
  title: string;
  subtitle?: string;
  container: ContainerType;
  layers: LogicalLayerGroup[];
  legend: PlanarLegendItem[];
  displayNoByCode: Map<string, string>;
  totalPlaced: number;
  totalLayerCount: number;
  bwMode: boolean;
  showNumbers: boolean;
  showDims: boolean;
  baseWidthPx?: number;
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function truncateLabel(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  return `${value.slice(0, Math.max(1, maxChars - 1))}…`;
}

/**
 * 生成美观简洁的完整矢量 SVG（左侧多层并排平面图 + 右侧型号图例与数量核对）：
 * - 严格按正式 Placement 坐标真实比例绘制，清晰标注实际摆放长×宽×高 (L×W×H)
 * - 留白克制、层次分明，适合直接导出 PNG/SVG/A4 横向 PDF 打印给现场装柜使用
 */
export function buildPlanarExportSvg(opts: PlanarExportSvgOptions): {
  svg: string;
  width: number;
  height: number;
} {
  const {
    title,
    subtitle,
    container,
    layers,
    legend,
    displayNoByCode,
    totalPlaced,
    totalLayerCount,
    bwMode,
    showNumbers,
    showDims,
  } = opts;

  const baseWidthPx = Math.max(160, Math.round(opts.baseWidthPx ?? 220));
  const scale = container.widthMm > 0 ? baseWidthPx / container.widthMm : 0.1;
  const baseHeightPx = Math.max(140, Math.round(container.lengthMm * scale));
  const cardPadX = 14;
  const cardTopHeaderH = 30;
  const cardInnerPadTop = 10;
  const cardBottomH = 26;
  const layerCardW = baseWidthPx + cardPadX * 2;
  const layerCardH = cardTopHeaderH + cardInnerPadTop + baseHeightPx + cardBottomH;

  const outerPad = 28;
  const headerH = subtitle ? 52 : 40;
  const footerNoteH = 24;
  const layerGap = 20;
  const legendGap = 28;
  const legendW = 468;

  const layerCount = Math.max(1, layers.length);
  const layersAreaW = layerCount * layerCardW + (layerCount - 1) * layerGap;

  // 右侧图例面板尺寸计算
  const legendHeaderH = 36;
  const legendColHeaderH = 26;
  const legendRowH = 44;
  const legendFooterH = 34;
  const legendBodyRows = Math.max(1, legend.length);
  const legendH = legendHeaderH + legendColHeaderH + legendBodyRows * legendRowH + legendFooterH;

  const contentH = Math.max(layerCardH, legendH);
  const totalW = outerPad * 2 + layersAreaW + legendGap + legendW;
  const totalH = outerPad + headerH + contentH + footerNoteH + outerPad;

  const doorMinY = (container.widthMm - container.doorWidthMm) / 2;
  const doorX = cardPadX + doorMinY * scale;
  const doorW = container.doorWidthMm * scale;
  const rectTopY = cardTopHeaderH + cardInnerPadTop;

  const legendByCode = new Map(legend.map((l) => [l.itemCode, l]));
  const repIds = selectRepresentativePlacementIds(layers);
  const fontSans = 'Microsoft YaHei, PingFang SC, Inter, Segoe UI, sans-serif';
  const fontMono = 'Consolas, Menlo, Monaco, monospace';

  const parts: string[] = [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<svg xmlns="http://www.w3.org/2000/svg" width="${totalW}" height="${totalH}" viewBox="0 0 ${totalW} ${totalH}">`,
    `<rect x="0" y="0" width="${totalW}" height="${totalH}" fill="#ffffff"/>`,
    // 顶部极简标题栏
    `<text x="${outerPad}" y="${outerPad + 18}" font-family="${fontSans}" font-size="16" font-weight="700" fill="#0f172a">${escapeXml(title)}</text>`,
  ];

  if (subtitle) {
    parts.push(
      `<text x="${outerPad}" y="${outerPad + 36}" font-family="${fontSans}" font-size="10.5" fill="#64748b">${escapeXml(subtitle)}</text>`,
    );
  }
  const containerSpecText = `${container.name} · 内尺寸 ${container.lengthMm}×${container.widthMm}×${container.heightMm} mm · 门 ${container.doorWidthMm}×${container.doorHeightMm} mm`;
  parts.push(
    `<text x="${totalW - outerPad}" y="${outerPad + 18}" text-anchor="end" font-family="${fontSans}" font-size="10.5" fill="#475569">${escapeXml(containerSpecText)}</text>`,
  );
  parts.push(
    `<line x1="${outerPad}" y1="${outerPad + headerH - 8}" x2="${totalW - outerPad}" y2="${outerPad + headerH - 8}" stroke="#e2e8f0" stroke-width="1"/>`,
  );

  // 1. 左侧：多层并排平面图卡片
  const contentTopY = outerPad + headerH;
  if (layers.length === 0) {
    parts.push(
      `<rect x="${outerPad}" y="${contentTopY}" width="${layerCardW}" height="${layerCardH}" rx="8" fill="#f8fafc" stroke="#e2e8f0" stroke-width="1"/>`,
    );
    parts.push(
      `<text x="${outerPad + layerCardW / 2}" y="${contentTopY + layerCardH / 2}" text-anchor="middle" font-family="${fontSans}" font-size="12" fill="#94a3b8">当前方案暂无已装货物</text>`,
    );
  } else {
    layers.forEach((ly, idx) => {
      const ox = outerPad + idx * (layerCardW + layerGap);
      const oy = contentTopY;
      const zRange = ly.minZ === ly.maxZ ? `${ly.minZ}` : `${ly.minZ}~${ly.maxZ}`;

      parts.push(`<g transform="translate(${ox}, ${oy})">`);
      // 清爽外层轻卡片
      parts.push(
        `<rect x="0" y="0" width="${layerCardW}" height="${layerCardH}" rx="8" fill="#ffffff" stroke="#e2e8f0" stroke-width="1"/>`,
      );
      // 卡片抬头：左层号、右件数与Z高度
      parts.push(
        `<text x="${cardPadX}" y="20" font-family="${fontSans}" font-size="12" font-weight="700" fill="#0f172a">第 ${ly.layerNo} 层</text>`,
      );
      parts.push(
        `<text x="${layerCardW - cardPadX}" y="20" text-anchor="end" font-family="${fontSans}" font-size="10" fill="#64748b">${ly.placements.length} 件 · Z=${zRange}</text>`,
      );
      parts.push(
        `<line x1="${cardPadX}" y1="${cardTopHeaderH}" x2="${layerCardW - cardPadX}" y2="${cardTopHeaderH}" stroke="#f1f5f9" stroke-width="1"/>`,
      );

      // 集装箱内腔外轮廓
      parts.push(
        `<rect x="${cardPadX}" y="${rectTopY}" width="${baseWidthPx}" height="${baseHeightPx}" fill="#ffffff" stroke="#1e293b" stroke-width="1.8"/>`,
      );
      // 箱门开口绿线
      parts.push(
        `<line x1="${doorX.toFixed(1)}" y1="${rectTopY + baseHeightPx}" x2="${(doorX + doorW).toFixed(1)}" y2="${rectTopY + baseHeightPx}" stroke="#16a34a" stroke-width="3"/>`,
      );
      parts.push(
        `<text x="${cardPadX + baseWidthPx / 2}" y="${rectTopY + baseHeightPx + 17}" text-anchor="middle" font-family="${fontSans}" font-size="9.5" font-weight="600" fill="#15803d">箱门 ↓</text>`,
      );

      for (const p of ly.placements) {
        const r = projectPlacementToPlanarRect(p, container, baseWidthPx, cardPadX, rectTopY);
        const itemColor = legendByCode.get(p.itemCode)?.color ?? '#3b82f6';
        const isRep = showDims && repIds.has(p.id);
        const fill = bwMode ? '#ffffff' : isRep ? `${itemColor}34` : `${itemColor}1e`;
        const stroke = bwMode ? '#1e293b' : itemColor;
        const label = displayNoByCode.get(p.itemCode) ?? p.itemCode;
        const dimLayout = computeEdgeDimLayout(r, isRep, showDims);

        parts.push(
          `<rect x="${r.x.toFixed(1)}" y="${r.y.toFixed(1)}" width="${r.width.toFixed(1)}" height="${r.height.toFixed(1)}" fill="${fill}" stroke="${stroke}" stroke-width="${isRep ? '1.35' : '0.85'}"/>`,
        );

        // 代表件：将沿箱宽(w)标在上横边、沿箱长(l)竖排标在左竖边、竖高(h)标在编号下方
        if (dimLayout.showTopW) {
          parts.push(
            `<text x="${dimLayout.topWX.toFixed(1)}" y="${dimLayout.topWY.toFixed(1)}" text-anchor="middle" font-family="${fontMono}" font-size="${dimLayout.edgeFontSize.toFixed(1)}" font-weight="600" fill="#1e293b">${p.w}</text>`,
          );
        }
        if (dimLayout.showLeftL) {
          const lx = dimLayout.leftLX.toFixed(1);
          const lyPos = dimLayout.leftLY.toFixed(1);
          parts.push(
            `<text x="${lx}" y="${lyPos}" text-anchor="middle" transform="rotate(-90 ${lx} ${lyPos})" font-family="${fontMono}" font-size="${dimLayout.edgeFontSize.toFixed(1)}" font-weight="600" fill="#1e293b">${p.l}</text>`,
          );
        }
        if (showNumbers && r.width >= 10 && r.height >= 10) {
          parts.push(
            `<text x="${dimLayout.numX.toFixed(1)}" y="${dimLayout.numY.toFixed(1)}" text-anchor="middle" font-family="${fontSans}" font-size="${dimLayout.numFontSize.toFixed(1)}" font-weight="700" fill="#0f172a">${escapeXml(label)}</text>`,
          );
        }
        if (dimLayout.showHeightH) {
          parts.push(
            `<text x="${dimLayout.heightX.toFixed(1)}" y="${dimLayout.heightY.toFixed(1)}" text-anchor="middle" font-family="${fontMono}" font-size="${dimLayout.heightFontSize.toFixed(1)}" fill="#475569">H:${p.h}</text>`,
          );
        }
      }
      parts.push(`</g>`);
    });
  }

  // 2. 右侧：美化精简版「型号图例与数量核对」面板
  const legendX = outerPad + layersAreaW + legendGap;
  const legendY = contentTopY;

  const colNoCenter = 24;
  const colModelX = 48;
  const colOrderRight = 342;
  const colPlacedRight = 398;
  const colDiffRight = 452;

  parts.push(`<g id="planar-legend-panel" transform="translate(${legendX}, ${legendY})">`);
  parts.push(
    `<rect x="0" y="0" width="${legendW}" height="${legendH}" rx="8" fill="#ffffff" stroke="#e2e8f0" stroke-width="1"/>`,
  );
  // 标题栏
  parts.push(
    `<text x="14" y="23" font-family="${fontSans}" font-size="12.5" font-weight="700" fill="#0f172a">型号图例与数量核对（${legend.length} 种）</text>`,
  );
  parts.push(
    `<line x1="0" y1="${legendHeaderH}" x2="${legendW}" y2="${legendHeaderH}" stroke="#e2e8f0" stroke-width="1"/>`,
  );

  // 表头行
  const colHeaderTop = legendHeaderH;
  parts.push(
    `<rect x="1" y="${colHeaderTop}" width="${legendW - 2}" height="${legendColHeaderH}" fill="#f8fafc"/>`,
  );
  parts.push(
    `<line x1="0" y1="${colHeaderTop + legendColHeaderH}" x2="${legendW}" y2="${colHeaderTop + legendColHeaderH}" stroke="#e2e8f0" stroke-width="1"/>`,
  );
  const colHeaderTextY = colHeaderTop + 17;
  parts.push(
    `<text x="${colNoCenter}" y="${colHeaderTextY}" text-anchor="middle" font-family="${fontSans}" font-size="10" font-weight="600" fill="#64748b">号</text>`,
  );
  parts.push(
    `<text x="${colModelX}" y="${colHeaderTextY}" font-family="${fontSans}" font-size="10" font-weight="600" fill="#64748b">型号 / 摆法（横×纵×高 mm）</text>`,
  );
  parts.push(
    `<text x="${colOrderRight}" y="${colHeaderTextY}" text-anchor="end" font-family="${fontSans}" font-size="10" font-weight="600" fill="#64748b">订单</text>`,
  );
  parts.push(
    `<text x="${colPlacedRight}" y="${colHeaderTextY}" text-anchor="end" font-family="${fontSans}" font-size="10" font-weight="600" fill="#64748b">本箱</text>`,
  );
  parts.push(
    `<text x="${colDiffRight}" y="${colHeaderTextY}" text-anchor="end" font-family="${fontSans}" font-size="10" font-weight="600" fill="#64748b">差异</text>`,
  );

  const rowsTop = colHeaderTop + legendColHeaderH;
  let totalOrderKnown = true;
  let totalOrderQty = 0;

  if (legend.length === 0) {
    parts.push(
      `<text x="${legendW / 2}" y="${rowsTop + 26}" text-anchor="middle" font-family="${fontSans}" font-size="11" fill="#94a3b8">暂无货物图例数据</text>`,
    );
  } else {
    legend.forEach((item, idx) => {
      const ry = rowsTop + idx * legendRowH;
      if (idx % 2 === 1) {
        parts.push(
          `<rect x="1" y="${ry}" width="${legendW - 2}" height="${legendRowH}" fill="#fafafa"/>`,
        );
      }
      if (idx > 0) {
        parts.push(
          `<line x1="12" y1="${ry}" x2="${legendW - 12}" y2="${ry}" stroke="#f1f5f9" stroke-width="1"/>`,
        );
      }

      // 编号圆角徽章
      const badgeSize = 22;
      const badgeX = colNoCenter - badgeSize / 2;
      const badgeY = ry + (legendRowH - badgeSize) / 2;
      const badgeFill = bwMode ? '#ffffff' : `${item.color}26`;
      const badgeStroke = bwMode ? '#1e293b' : item.color;
      parts.push(
        `<rect x="${badgeX}" y="${badgeY}" width="${badgeSize}" height="${badgeSize}" rx="5" fill="${badgeFill}" stroke="${badgeStroke}" stroke-width="1.2"/>`,
      );
      parts.push(
        `<text x="${colNoCenter}" y="${badgeY + 15}" text-anchor="middle" font-family="${fontSans}" font-size="11" font-weight="700" fill="#0f172a">${escapeXml(item.displayNo)}</text>`,
      );

      // 第一行：编码 + 名称；第二行：实际摆放长×宽×高
      const titleName =
        item.name && item.name !== item.itemCode
          ? `${item.itemCode} · ${item.name}`
          : item.itemCode;
      const codeLabel = truncateLabel(titleName, 30);
      const dimsLabel = truncateLabel(formatLegendPlacedDims(item), 42);

      parts.push(
        `<text x="${colModelX}" y="${ry + 18}" font-family="${fontMono}" font-size="10.8" font-weight="700" fill="#0f172a">${escapeXml(codeLabel)}</text>`,
      );
      parts.push(
        `<text x="${colModelX}" y="${ry + 33}" font-family="${fontSans}" font-size="9.5" fill="#475569">${escapeXml(dimsLabel)}</text>`,
      );

      // 订单 / 本箱 / 差异
      const orderStr = item.orderQty !== null ? String(item.orderQty) : '-';
      if (item.orderQty === null) {
        totalOrderKnown = false;
      } else {
        totalOrderQty += item.orderQty;
      }
      const diffStr =
        item.diff === null ? '-' : item.diff > 0 ? `+${item.diff}` : String(item.diff);
      const diffFill =
        item.diff === null ? '#94a3b8' : item.diff !== 0 ? '#cf1322' : '#15803d';

      const numY = ry + 26;
      parts.push(
        `<text x="${colOrderRight}" y="${numY}" text-anchor="end" font-family="${fontSans}" font-size="11" fill="#475569">${orderStr}</text>`,
      );
      parts.push(
        `<text x="${colPlacedRight}" y="${numY}" text-anchor="end" font-family="${fontSans}" font-size="11" font-weight="700" fill="#0f172a">${item.placedQty}</text>`,
      );
      parts.push(
        `<text x="${colDiffRight}" y="${numY}" text-anchor="end" font-family="${fontSans}" font-size="11" font-weight="700" fill="${diffFill}">${diffStr}</text>`,
      );
    });
  }

  // 底部合计行
  const footerTop = rowsTop + legendBodyRows * legendRowH;
  parts.push(
    `<rect x="1" y="${footerTop}" width="${legendW - 2}" height="${legendFooterH - 1}" rx="6" fill="#f8fafc"/>`,
  );
  parts.push(
    `<line x1="0" y1="${footerTop}" x2="${legendW}" y2="${footerTop}" stroke="#e2e8f0" stroke-width="1"/>`,
  );
  const footerTextY = footerTop + 21;
  parts.push(
    `<text x="14" y="${footerTextY}" font-family="${fontSans}" font-size="11" font-weight="700" fill="#0f172a">合计（逻辑 ${totalLayerCount} 层）</text>`,
  );
  parts.push(
    `<text x="${colOrderRight}" y="${footerTextY}" text-anchor="end" font-family="${fontSans}" font-size="11" font-weight="600" fill="#475569">${totalOrderKnown && legend.length > 0 ? totalOrderQty : '-'}</text>`,
  );
  parts.push(
    `<text x="${colPlacedRight}" y="${footerTextY}" text-anchor="end" font-family="${fontSans}" font-size="11" font-weight="700" fill="#0f172a">${totalPlaced}</text>`,
  );
  if (totalOrderKnown && legend.length > 0) {
    const totalDiff = totalPlaced - totalOrderQty;
    const totalDiffStr = totalDiff > 0 ? `+${totalDiff}` : String(totalDiff);
    const totalDiffFill = totalDiff !== 0 ? '#cf1322' : '#15803d';
    parts.push(
      `<text x="${colDiffRight}" y="${footerTextY}" text-anchor="end" font-family="${fontSans}" font-size="11" font-weight="700" fill="${totalDiffFill}">${totalDiffStr}</text>`,
    );
  } else {
    parts.push(
      `<text x="${colDiffRight}" y="${footerTextY}" text-anchor="end" font-family="${fontSans}" font-size="11" fill="#94a3b8">-</text>`,
    );
  }

  parts.push(`</g>`);

  // 底部极简图注
  const noteY = outerPad + headerH + contentH + 18;
  parts.push(
    `<text x="${outerPad}" y="${noteY}" font-family="${fontSans}" font-size="9.5" fill="#94a3b8">注：同款同朝向仅标1个代表件（上横边=沿箱宽，左竖边=沿箱长，H=竖高，单位mm）· 上为箱底，下绿线为箱门</text>`,
  );

  parts.push(`</svg>`);

  return {
    svg: parts.join('\n'),
    width: totalW,
    height: totalH,
  };
}
