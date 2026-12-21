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

export interface PlanarExportSvgOptions {
  title: string;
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
 * 生成包含「左侧多层并排平面图 + 右侧型号图例与数量核对表」的完整矢量 SVG（docs/03 §16A / docs/08 §7.2）。
 * 严格依据正式 Placement 坐标按真实比例绘制，并确保 SVG 高度自动适配两侧较高者、所有文本经 XML 转义。
 */
export function buildPlanarExportSvg(opts: PlanarExportSvgOptions): {
  svg: string;
  width: number;
  height: number;
} {
  const {
    title,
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

  const baseWidthPx = Math.max(140, Math.round(opts.baseWidthPx ?? 210));
  const scale = container.widthMm > 0 ? baseWidthPx / container.widthMm : 0.1;
  const baseHeightPx = Math.max(120, Math.round(container.lengthMm * scale));
  const padX = 16;
  const padTop = 26;
  const padBottom = 34;
  const layerBoxW = baseWidthPx + padX * 2;
  const layerBoxH = baseHeightPx + padTop + padBottom;

  const outerPad = 20;
  const headerH = 38;
  const layerGap = 24;
  const legendGap = 28;
  const legendW = 452;

  const layerCount = Math.max(1, layers.length);
  const layersAreaW = layerCount * layerBoxW + (layerCount - 1) * layerGap;

  // 右侧图例面板尺寸计算
  const legendHeaderH = 34;
  const legendColHeaderH = 26;
  const legendRowH = 40;
  const legendFooterH = 32;
  const legendBodyRows = Math.max(1, legend.length);
  const legendH = legendHeaderH + legendColHeaderH + legendBodyRows * legendRowH + legendFooterH;

  const contentH = Math.max(layerBoxH, legendH);
  const totalW = outerPad * 2 + layersAreaW + legendGap + legendW;
  const totalH = outerPad + headerH + contentH + outerPad;

  const doorMinY = (container.widthMm - container.doorWidthMm) / 2;
  const doorX = padX + doorMinY * scale;
  const doorW = container.doorWidthMm * scale;

  const legendByCode = new Map(legend.map((l) => [l.itemCode, l]));
  const fontSans = 'Microsoft YaHei, PingFang SC, Inter, sans-serif';
  const fontMono = 'Consolas, Menlo, Monaco, monospace';

  const parts: string[] = [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<svg xmlns="http://www.w3.org/2000/svg" width="${totalW}" height="${totalH}" viewBox="0 0 ${totalW} ${totalH}">`,
    `<rect x="0" y="0" width="${totalW}" height="${totalH}" fill="#ffffff"/>`,
    `<text x="${outerPad}" y="${outerPad + 18}" font-family="${fontSans}" font-size="16" font-weight="700" fill="#0f172a">${escapeXml(title)}</text>`,
    `<line x1="${outerPad}" y1="${outerPad + headerH - 8}" x2="${totalW - outerPad}" y2="${outerPad + headerH - 8}" stroke="#e2e8f0" stroke-width="1"/>`,
  ];

  // 1. 左侧：多层并排平面图
  const contentTopY = outerPad + headerH;
  if (layers.length === 0) {
    parts.push(
      `<rect x="${outerPad}" y="${contentTopY}" width="${layerBoxW}" height="${layerBoxH}" rx="6" fill="#f8fafc" stroke="#cbd5e1" stroke-width="1"/>`,
    );
    parts.push(
      `<text x="${outerPad + layerBoxW / 2}" y="${contentTopY + layerBoxH / 2}" text-anchor="middle" font-family="${fontSans}" font-size="12" fill="#64748b">当前方案暂无已装货物</text>`,
    );
  } else {
    layers.forEach((ly, idx) => {
      const ox = outerPad + idx * (layerBoxW + layerGap);
      const oy = contentTopY;
      const zRange = ly.minZ === ly.maxZ ? `${ly.minZ}` : `${ly.minZ}~${ly.maxZ}`;

      parts.push(`<g transform="translate(${ox}, ${oy})">`);
      parts.push(
        `<text x="${layerBoxW / 2}" y="11" text-anchor="middle" font-family="${fontSans}" font-size="12" font-weight="700" fill="#0f172a">第 ${ly.layerNo} 层（${ly.placements.length} 件）</text>`,
      );
      parts.push(
        `<text x="${layerBoxW / 2}" y="22" text-anchor="middle" font-family="${fontSans}" font-size="9" fill="#64748b">箱内深处 X=0 · Z=${zRange}mm</text>`,
      );
      parts.push(
        `<rect x="${padX}" y="${padTop}" width="${baseWidthPx}" height="${baseHeightPx}" fill="#ffffff" stroke="#0f172a" stroke-width="2"/>`,
      );
      parts.push(
        `<line x1="${doorX.toFixed(1)}" y1="${padTop + baseHeightPx}" x2="${(doorX + doorW).toFixed(1)}" y2="${padTop + baseHeightPx}" stroke="#16a34a" stroke-width="3.5"/>`,
      );
      parts.push(
        `<text x="${padX + baseWidthPx / 2}" y="${padTop + baseHeightPx + 20}" text-anchor="middle" font-family="${fontSans}" font-size="10.5" font-weight="600" fill="#16803d">箱门方向 ↓ (${container.doorWidthMm}mm)</text>`,
      );

      for (const p of ly.placements) {
        const r = projectPlacementToPlanarRect(p, container, baseWidthPx, padX, padTop);
        const itemColor = legendByCode.get(p.itemCode)?.color ?? '#3b82f6';
        const fill = bwMode ? '#ffffff' : `${itemColor}33`;
        const stroke = bwMode ? '#0f172a' : itemColor;
        const label = displayNoByCode.get(p.itemCode) ?? p.itemCode;

        parts.push(
          `<rect x="${r.x.toFixed(1)}" y="${r.y.toFixed(1)}" width="${r.width.toFixed(1)}" height="${r.height.toFixed(1)}" fill="${fill}" stroke="${stroke}" stroke-width="1"/>`,
        );

        const showDimsInside = showDims && r.width >= 32 && r.height >= 26;
        if (showNumbers && r.width >= 10 && r.height >= 10) {
          const fs = Math.max(8, Math.min(13, Math.min(r.width, r.height) * 0.44));
          const textY = r.y + r.height / 2 + (showDimsInside ? -2 : 3.5);
          parts.push(
            `<text x="${(r.x + r.width / 2).toFixed(1)}" y="${textY.toFixed(1)}" text-anchor="middle" font-family="${fontSans}" font-size="${fs.toFixed(0)}" font-weight="600" fill="#0f172a">${escapeXml(label)}</text>`,
          );
        }
        if (showDimsInside) {
          parts.push(
            `<text x="${(r.x + r.width / 2).toFixed(1)}" y="${(r.y + r.height / 2 + 10).toFixed(1)}" text-anchor="middle" font-family="${fontSans}" font-size="7.5" fill="#334155">${p.l}×${p.w}</text>`,
          );
        }
      }
      parts.push(`</g>`);
    });
  }

  // 2. 右侧：型号图例与数量核对面板
  const legendX = outerPad + layersAreaW + legendGap;
  const legendY = contentTopY;

  const colNoCenter = 24;
  const colModelX = 48;
  const colOrderRight = 324;
  const colPlacedRight = 382;
  const colDiffRight = 438;

  parts.push(`<g id="planar-legend-panel" transform="translate(${legendX}, ${legendY})">`);
  // 外框背景
  parts.push(
    `<rect x="0" y="0" width="${legendW}" height="${legendH}" rx="6" fill="#ffffff" stroke="#cbd5e1" stroke-width="1.2"/>`,
  );
  // 面板标题栏
  parts.push(
    `<rect x="0" y="0" width="${legendW}" height="${legendHeaderH}" rx="6" fill="#f8fafc"/>`,
  );
  parts.push(
    `<rect x="0" y="${legendHeaderH - 6}" width="${legendW}" height="6" fill="#f8fafc"/>`,
  );
  parts.push(
    `<line x1="0" y1="${legendHeaderH}" x2="${legendW}" y2="${legendHeaderH}" stroke="#cbd5e1" stroke-width="1"/>`,
  );
  parts.push(
    `<text x="12" y="21" font-family="${fontSans}" font-size="12.5" font-weight="700" fill="#0f172a">型号图例与数量核对（${legend.length} 种）</text>`,
  );

  // 表头行
  const colHeaderTop = legendHeaderH;
  parts.push(
    `<rect x="0" y="${colHeaderTop}" width="${legendW}" height="${legendColHeaderH}" fill="#f1f5f9"/>`,
  );
  parts.push(
    `<line x1="0" y1="${colHeaderTop + legendColHeaderH}" x2="${legendW}" y2="${colHeaderTop + legendColHeaderH}" stroke="#cbd5e1" stroke-width="1"/>`,
  );
  const colHeaderTextY = colHeaderTop + 17;
  parts.push(
    `<text x="${colNoCenter}" y="${colHeaderTextY}" text-anchor="middle" font-family="${fontSans}" font-size="10.5" font-weight="600" fill="#475569">号</text>`,
  );
  parts.push(
    `<text x="${colModelX}" y="${colHeaderTextY}" font-family="${fontSans}" font-size="10.5" font-weight="600" fill="#475569">型号 / 规格尺寸 (mm)</text>`,
  );
  parts.push(
    `<text x="${colOrderRight}" y="${colHeaderTextY}" text-anchor="end" font-family="${fontSans}" font-size="10.5" font-weight="600" fill="#475569">订单</text>`,
  );
  parts.push(
    `<text x="${colPlacedRight}" y="${colHeaderTextY}" text-anchor="end" font-family="${fontSans}" font-size="10.5" font-weight="600" fill="#475569">本箱</text>`,
  );
  parts.push(
    `<text x="${colDiffRight}" y="${colHeaderTextY}" text-anchor="end" font-family="${fontSans}" font-size="10.5" font-weight="600" fill="#475569">差异</text>`,
  );

  // 逐行图例明细
  const rowsTop = colHeaderTop + legendColHeaderH;
  let totalOrderKnown = true;
  let totalOrderQty = 0;

  if (legend.length === 0) {
    parts.push(
      `<text x="${legendW / 2}" y="${rowsTop + 24}" text-anchor="middle" font-family="${fontSans}" font-size="11" fill="#64748b">暂无货物图例数据</text>`,
    );
  } else {
    legend.forEach((item, idx) => {
      const ry = rowsTop + idx * legendRowH;
      if (idx % 2 === 1) {
        parts.push(
          `<rect x="1" y="${ry}" width="${legendW - 2}" height="${legendRowH}" fill="#f8fafc"/>`,
        );
      }
      if (idx > 0) {
        parts.push(
          `<line x1="0" y1="${ry}" x2="${legendW}" y2="${ry}" stroke="#e2e8f0" stroke-width="1"/>`,
        );
      }

      // 编号徽章（与左侧平面图色块/边框一致）
      const badgeSize = 22;
      const badgeX = colNoCenter - badgeSize / 2;
      const badgeY = ry + (legendRowH - badgeSize) / 2;
      const badgeFill = bwMode ? '#ffffff' : `${item.color}30`;
      const badgeStroke = bwMode ? '#0f172a' : item.color;
      parts.push(
        `<rect x="${badgeX}" y="${badgeY}" width="${badgeSize}" height="${badgeSize}" rx="4" fill="${badgeFill}" stroke="${badgeStroke}" stroke-width="1.2"/>`,
      );
      parts.push(
        `<text x="${colNoCenter}" y="${badgeY + 15}" text-anchor="middle" font-family="${fontSans}" font-size="11" font-weight="700" fill="#0f172a">${escapeXml(item.displayNo)}</text>`,
      );

      // 型号编码 + 名称/尺寸
      const codeLabel = truncateLabel(item.itemCode, 28);
      const namePrefix = item.name && item.name !== item.itemCode ? `${item.name} · ` : '';
      const orientSuffix = item.orientsUsed.length > 0 ? ` [${item.orientsUsed.join('/')}]` : '';
      const subLabel = truncateLabel(
        `${namePrefix}${item.lengthMm}×${item.widthMm}×${item.heightMm}${orientSuffix}`,
        36,
      );

      parts.push(
        `<text x="${colModelX}" y="${ry + 16}" font-family="${fontMono}" font-size="11" font-weight="700" fill="#0f172a">${escapeXml(codeLabel)}</text>`,
      );
      parts.push(
        `<text x="${colModelX}" y="${ry + 31}" font-family="${fontSans}" font-size="9.5" fill="#475569">${escapeXml(subLabel)}</text>`,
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
        item.diff === null ? '#64748b' : item.diff !== 0 ? '#cf1322' : '#16803d';

      const numY = ry + 24;
      parts.push(
        `<text x="${colOrderRight}" y="${numY}" text-anchor="end" font-family="${fontSans}" font-size="11" fill="#334155">${orderStr}</text>`,
      );
      parts.push(
        `<text x="${colPlacedRight}" y="${numY}" text-anchor="end" font-family="${fontSans}" font-size="11" font-weight="700" fill="#0f172a">${item.placedQty}</text>`,
      );
      parts.push(
        `<text x="${colDiffRight}" y="${numY}" text-anchor="end" font-family="${fontSans}" font-size="11" font-weight="700" fill="${diffFill}">${diffStr}</text>`,
      );
    });
  }

  // 底部合计汇总行
  const footerTop = rowsTop + legendBodyRows * legendRowH;
  parts.push(
    `<rect x="1" y="${footerTop}" width="${legendW - 2}" height="${legendFooterH - 1}" rx="4" fill="#f1f5f9"/>`,
  );
  parts.push(
    `<line x1="0" y1="${footerTop}" x2="${legendW}" y2="${footerTop}" stroke="#cbd5e1" stroke-width="1"/>`,
  );
  const footerTextY = footerTop + 20;
  parts.push(
    `<text x="12" y="${footerTextY}" font-family="${fontSans}" font-size="11" font-weight="700" fill="#0f172a">合计（逻辑 ${totalLayerCount} 层）</text>`,
  );
  parts.push(
    `<text x="${colOrderRight}" y="${footerTextY}" text-anchor="end" font-family="${fontSans}" font-size="11" font-weight="600" fill="#334155">${totalOrderKnown && legend.length > 0 ? totalOrderQty : '-'}</text>`,
  );
  parts.push(
    `<text x="${colPlacedRight}" y="${footerTextY}" text-anchor="end" font-family="${fontSans}" font-size="11" font-weight="700" fill="#0f172a">${totalPlaced}</text>`,
  );
  if (totalOrderKnown && legend.length > 0) {
    const totalDiff = totalPlaced - totalOrderQty;
    const totalDiffStr = totalDiff > 0 ? `+${totalDiff}` : String(totalDiff);
    const totalDiffFill = totalDiff !== 0 ? '#cf1322' : '#16803d';
    parts.push(
      `<text x="${colDiffRight}" y="${footerTextY}" text-anchor="end" font-family="${fontSans}" font-size="11" font-weight="700" fill="${totalDiffFill}">${totalDiffStr}</text>`,
    );
  } else {
    parts.push(
      `<text x="${colDiffRight}" y="${footerTextY}" text-anchor="end" font-family="${fontSans}" font-size="11" fill="#64748b">-</text>`,
    );
  }

  parts.push(`</g>`);
  parts.push(`</svg>`);

  return {
    svg: parts.join('\n'),
    width: totalW,
    height: totalH,
  };
}
