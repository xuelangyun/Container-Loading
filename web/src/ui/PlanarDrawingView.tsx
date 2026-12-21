import { useMemo, useRef, useState } from 'react';
import {
  Download,
  FileText,
  ImageDown,
  Layers,
  Palette,
  Printer,
  RotateCcw,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import type { OrderItem, Plan, Placement } from '../types';
import { exportPlanarPdf } from '../utils/exportPdf';
import {
  buildPlanarExportSvg,
  buildPlanarLegend,
  computeLogicalLayers,
  projectPlacementToPlanarRect,
} from '../utils/layoutLayers';

export interface PlanarDrawingViewProps {
  plan: Plan;
  placements: Placement[];
  orderItems?: OrderItem[];
  orderName?: string;
  selectedIds: string[];
  highlightedItemCode: string | null;
  onSelectPlacement: (p: Placement) => void;
  onHighlightCode: (code: string | null) => void;
}

/**
 * M9 二维平面装箱图视图（docs/03 §16A & docs/08 §7）：
 * - 严格按正式 Placement 坐标与真实比例 (w × l) 绘制，严禁模拟数据或二次交换长宽
 * - 按逻辑堆叠层 (layerNo) 并排展示，同比例缩放，上方为箱内深处 (x=0)，下方为箱门 (x=L)
 * - 支持黑白工程图 / 彩色模式、编号与尺寸开关、缩放、导出 SVG、打印
 * - 右侧型号图例与订单数量差异表（0 正常，少装/多装红字警示），支持与 3D 视图双向选中高亮联动
 */
export function PlanarDrawingView({
  plan,
  placements,
  orderItems = [],
  orderName,
  selectedIds,
  highlightedItemCode,
  onSelectPlacement,
  onHighlightCode,
}: PlanarDrawingViewProps) {
  const [bwMode, setBwMode] = useState(false);
  const [showNumbers, setShowNumbers] = useState(true);
  const [showDims, setShowDims] = useState(false);
  const [zoom, setZoom] = useState(1);
  const [activeLayerFilter, setActiveLayerFilter] = useState<number | null>(null);
  const [hovered, setHovered] = useState<Placement | null>(null);
  const [exportingPdf, setExportingPdf] = useState(false);
  const svgContainerRef = useRef<HTMLDivElement | null>(null);

  const selectedSet = useMemo(() => new Set(selectedIds), [selectedIds]);
  const tol = plan.rules?.toleranceMm ?? 1;

  const { layers } = useMemo(
    () => computeLogicalLayers(placements, tol),
    [placements, tol],
  );

  const { legend, displayNoByCode } = useMemo(
    () => buildPlanarLegend(placements, orderItems),
    [placements, orderItems],
  );

  const visibleLayers = useMemo(
    () => (activeLayerFilter === null ? layers : layers.filter((l) => l.layerNo === activeLayerFilter)),
    [layers, activeLayerFilter],
  );

  const container = plan.container;
  const baseWidthPx = Math.round(210 * zoom);
  const scale = container.widthMm > 0 ? baseWidthPx / container.widthMm : 0.1;
  const baseHeightPx = Math.max(120, Math.round(container.lengthMm * scale));
  const padX = 16;
  const padTop = 14;
  const padBottom = 34;
  const svgW = baseWidthPx + padX * 2;
  const svgH = baseHeightPx + padTop + padBottom;

  // 箱门开口位置 (Y 方向居中)
  const doorMinY = (container.widthMm - container.doorWidthMm) / 2;
  const doorX = padX + doorMinY * scale;
  const doorW = container.doorWidthMm * scale;

  const createExportSvg = (overrideBaseWidthPx?: number) =>
    buildPlanarExportSvg({
      title: `${orderName || `Plan #${plan.planId}`} · ${container.name} 第 ${plan.containerNo} 箱（共 ${placements.length} 件 · 利用率 ${(plan.summary.utilization * 100).toFixed(2)}%）`,
      container,
      layers: visibleLayers,
      legend,
      displayNoByCode,
      totalPlaced: placements.length,
      totalLayerCount: layers.length,
      bwMode,
      showNumbers,
      showDims,
      baseWidthPx: overrideBaseWidthPx ?? baseWidthPx,
    });

  const handleExportSvg = () => {
    const { svg } = createExportSvg();
    const blob = new Blob([svg], { type: 'image/svg+xml;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `planar-layout-plan-${plan.planId}-box${plan.containerNo}.svg`;
    a.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1200);
  };

  const handleExportPng = () => {
    const { svg, width, height } = createExportSvg();
    const blob = new Blob([svg], { type: 'image/svg+xml;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = () => {
      const pixelRatio = 2;
      const canvas = document.createElement('canvas');
      canvas.width = Math.round(width * pixelRatio);
      canvas.height = Math.round(height * pixelRatio);
      const ctx = canvas.getContext('2d');
      if (ctx) {
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.scale(pixelRatio, pixelRatio);
        ctx.drawImage(img, 0, 0, width, height);
        const a = document.createElement('a');
        a.href = canvas.toDataURL('image/png');
        a.download = `planar-layout-plan-${plan.planId}-box${plan.containerNo}.png`;
        a.click();
      }
      URL.revokeObjectURL(url);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
    };
    img.src = url;
  };

  const handleExportPdf = async () => {
    if (exportingPdf) return;
    setExportingPdf(true);
    try {
      const { svg, width, height } = createExportSvg(Math.max(210, baseWidthPx));
      await exportPlanarPdf({
        svg,
        width,
        height,
        filename: `planar-layout-plan-${plan.planId}-box${plan.containerNo}.pdf`,
      });
    } catch (err) {
      console.error('导出二维平面图 PDF 失败:', err);
    } finally {
      setExportingPdf(false);
    }
  };

  const handlePrintPlanar = () => {
    const { svg } = createExportSvg();
    const iframe = document.createElement('iframe');
    iframe.style.position = 'fixed';
    iframe.style.right = '0';
    iframe.style.bottom = '0';
    iframe.style.width = '0';
    iframe.style.height = '0';
    iframe.style.border = '0';
    document.body.appendChild(iframe);

    const doc = iframe.contentWindow?.document;
    if (!doc) {
      document.body.removeChild(iframe);
      window.print();
      return;
    }

    doc.open();
    doc.write(`<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8" />
<title>二维平面装箱图 - ${orderName || `Plan #${plan.planId}`}</title>
<style>
  @page { size: landscape; margin: 10mm; }
  html, body { margin: 0; padding: 0; background: #ffffff; }
  svg { width: 100%; height: auto; max-height: 100vh; display: block; }
</style>
</head>
<body>${svg}</body>
</html>`);
    doc.close();

    window.setTimeout(() => {
      iframe.contentWindow?.focus();
      iframe.contentWindow?.print();
      window.setTimeout(() => {
        if (iframe.parentNode) iframe.parentNode.removeChild(iframe);
      }, 1500);
    }, 150);
  };

  return (
    <div className="h-full w-full flex flex-col bg-[var(--color-page-bg)] text-[var(--color-text-primary)] overflow-hidden">
      {/* 顶部二维工程图工具栏 */}
      <div className="px-3 py-2 border-b ind-border ind-panel flex flex-wrap items-center justify-between gap-2 text-xs shrink-0">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="font-semibold flex items-center gap-1 mr-1">
            <Layers className="w-3.5 h-3.5 text-[#1677ff]" />
            二维平面装箱图（{layers.length} 个逻辑层）
          </span>
          <button
            type="button"
            onClick={() => setActiveLayerFilter(null)}
            className={`h-7 px-2 rounded border cursor-pointer ${
              activeLayerFilter === null
                ? 'border-[#1677ff] bg-[var(--color-selected-bg)] text-[#1677ff] font-medium'
                : 'ind-border ind-subtle'
            }`}
          >
            全部层并排
          </button>
          {layers.map((ly) => (
            <button
              key={ly.layerNo}
              type="button"
              onClick={() => setActiveLayerFilter(activeLayerFilter === ly.layerNo ? null : ly.layerNo)}
              className={`h-7 px-2 rounded border tabular-nums cursor-pointer ${
                activeLayerFilter === ly.layerNo
                  ? 'border-[#1677ff] bg-[var(--color-selected-bg)] text-[#1677ff] font-medium'
                  : 'ind-border ind-subtle'
              }`}
            >
              第 {ly.layerNo} 层 ({ly.placements.length})
            </button>
          ))}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            onClick={() => setBwMode((v) => !v)}
            className={`h-7 px-2 rounded border flex items-center gap-1 cursor-pointer ${
              bwMode
                ? 'border-[#1677ff] bg-[var(--color-selected-bg)] text-[#1677ff]'
                : 'ind-border ind-subtle'
            }`}
            title="切换黑白工程图 / 彩色模式"
          >
            <Palette className="w-3.5 h-3.5" /> {bwMode ? '黑白工程图' : '彩色图纸'}
          </button>
          <label className="flex items-center gap-1 px-2 h-7 rounded border ind-border ind-subtle cursor-pointer">
            <input type="checkbox" checked={showNumbers} onChange={(e) => setShowNumbers(e.target.checked)} />
            编号
          </label>
          <label className="flex items-center gap-1 px-2 h-7 rounded border ind-border ind-subtle cursor-pointer">
            <input type="checkbox" checked={showDims} onChange={(e) => setShowDims(e.target.checked)} />
            尺寸
          </label>

          <div className="flex items-center border ind-border rounded overflow-hidden">
            <button
              type="button"
              onClick={() => setZoom((z) => Math.max(0.6, +(z - 0.15).toFixed(2)))}
              className="h-7 w-7 flex items-center justify-center hover:bg-slate-500/10 cursor-pointer"
              title="缩小图纸"
            >
              <ZoomOut className="w-3.5 h-3.5" />
            </button>
            <span className="px-1.5 tabular-nums text-[11px]">{Math.round(zoom * 100)}%</span>
            <button
              type="button"
              onClick={() => setZoom((z) => Math.min(2.2, +(z + 0.15).toFixed(2)))}
              className="h-7 w-7 flex items-center justify-center hover:bg-slate-500/10 cursor-pointer"
              title="放大图纸"
            >
              <ZoomIn className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={() => setZoom(1)}
              className="h-7 w-7 flex items-center justify-center hover:bg-slate-500/10 border-l ind-border cursor-pointer"
              title="重置缩放"
            >
              <RotateCcw className="w-3 h-3" />
            </button>
          </div>

          <button
            type="button"
            onClick={handleExportSvg}
            className="h-7 px-2.5 rounded border ind-border hover:border-[#1677ff] flex items-center gap-1 cursor-pointer"
            title="导出矢量 SVG 二维装箱图（含右侧型号图例与数量核对）"
          >
            <Download className="w-3.5 h-3.5" /> 导出 SVG
          </button>
          <button
            type="button"
            onClick={handleExportPng}
            className="h-7 px-2.5 rounded border ind-border hover:border-[#1677ff] flex items-center gap-1 cursor-pointer"
            title="导出高清 PNG 二维装箱图（含右侧型号图例与数量核对）"
          >
            <ImageDown className="w-3.5 h-3.5" /> 导出 PNG
          </button>
          <button
            type="button"
            disabled={exportingPdf}
            onClick={() => {
              void handleExportPdf();
            }}
            className="h-7 px-2.5 rounded border ind-border hover:border-[#1677ff] disabled:opacity-50 flex items-center gap-1 cursor-pointer"
            title="导出高清 A4 横向 PDF 二维装箱图（含右侧型号图例与数量核对）"
          >
            <FileText className="w-3.5 h-3.5" /> {exportingPdf ? '导出中...' : '导出 PDF'}
          </button>
          <button
            type="button"
            onClick={handlePrintPlanar}
            className="h-7 px-2.5 rounded border ind-border hover:border-[#1677ff] flex items-center gap-1 cursor-pointer"
            title="横向打印完整二维平面图（含右侧型号图例与数量核对）"
          >
            <Printer className="w-3.5 h-3.5" /> 打印
          </button>
        </div>
      </div>

      {/* 主体：左侧多层并排 SVG 图纸 + 右侧型号图例与数量差异 */}
      <div className="flex-1 min-h-0 flex flex-col xl:flex-row overflow-hidden">
        {/* 多层 SVG 工程图画布区 */}
        <div
          ref={svgContainerRef}
          className="flex-1 min-w-0 min-h-0 overflow-auto p-4"
        >
          {visibleLayers.length === 0 ? (
            <div className="h-full flex items-center justify-center text-xs ind-text-secondary">
              当前方案暂无已装货物，无法生成二维平面图。
            </div>
          ) : (
            <div className="flex flex-wrap items-start gap-5">
              {visibleLayers.map((ly) => (
                <div
                  key={ly.layerNo}
                  className="ind-panel border rounded-lg p-3 shadow-xs flex flex-col items-center shrink-0"
                >
                  <div className="w-full flex items-center justify-between text-xs mb-2 pb-1.5 border-b ind-border tabular-nums">
                    <span className="font-semibold">第 {ly.layerNo} 层</span>
                    <span className="ind-text-secondary">
                      {ly.placements.length} 件 · Z={ly.minZ === ly.maxZ ? `${ly.minZ}` : `${ly.minZ}~${ly.maxZ}`}mm
                    </span>
                  </div>

                  <svg
                    width={svgW}
                    height={svgH}
                    viewBox={`0 0 ${svgW} ${svgH}`}
                    className="select-none rounded"
                    style={{ background: bwMode ? '#ffffff' : 'var(--color-panel-subtle)' }}
                  >
                    {/* 集装箱外轮廓（粗线） */}
                    <rect
                      x={padX}
                      y={padTop}
                      width={baseWidthPx}
                      height={baseHeightPx}
                      fill={bwMode ? '#ffffff' : 'transparent'}
                      stroke={bwMode ? '#0f172a' : '#475569'}
                      strokeWidth={2.2}
                    />

                    {/* 顶部箱底标识 (x = 0) */}
                    <text
                      x={padX + baseWidthPx / 2}
                      y={10}
                      textAnchor="middle"
                      fontSize={9}
                      fill={bwMode ? '#334155' : '#64748b'}
                    >
                      箱内最深处 (X=0) · 宽 {container.widthMm}mm
                    </text>

                    {/* 底部箱门开口绿线 (x = L) */}
                    <line
                      x1={doorX}
                      y1={padTop + baseHeightPx}
                      x2={doorX + doorW}
                      y2={padTop + baseHeightPx}
                      stroke="#16a34a"
                      strokeWidth={3.5}
                    />
                    <text
                      x={padX + baseWidthPx / 2}
                      y={padTop + baseHeightPx + 18}
                      textAnchor="middle"
                      fontSize={10}
                      fontWeight={600}
                      fill="#16803d"
                    >
                      箱门方向 ↓（门宽 {container.doorWidthMm}mm）
                    </text>

                    {/* 货物真实比例矩形 */}
                    {ly.placements.map((p) => {
                      const r = projectPlacementToPlanarRect(p, container, baseWidthPx, padX, padTop);
                      const isSelected = selectedSet.has(p.id);
                      const isHlCode = highlightedItemCode === p.itemCode;
                      const dimmed = highlightedItemCode !== null && !isHlCode;
                      const itemColor = legend.find((l) => l.itemCode === p.itemCode)?.color ?? '#3b82f6';
                      const dispNo = displayNoByCode.get(p.itemCode) ?? p.itemCode;

                      const fillColor = bwMode
                        ? isSelected || isHlCode
                          ? '#dbeafe'
                          : '#ffffff'
                        : isSelected
                          ? `${itemColor}88`
                          : isHlCode
                            ? `${itemColor}66`
                            : `${itemColor}30`;

                      const strokeColor = isSelected
                        ? '#1677ff'
                        : bwMode
                          ? '#0f172a'
                          : itemColor;

                      const fontSize = Math.max(8, Math.min(13, Math.min(r.width, r.height) * 0.42));

                      return (
                        <g
                          key={p.id}
                          onClick={() => onSelectPlacement(p)}
                          onMouseEnter={() => setHovered(p)}
                          onMouseLeave={() => setHovered((cur) => (cur?.id === p.id ? null : cur))}
                          style={{ cursor: 'pointer', opacity: dimmed ? 0.25 : 1 }}
                        >
                          <rect
                            x={r.x}
                            y={r.y}
                            width={r.width}
                            height={r.height}
                            fill={fillColor}
                            stroke={strokeColor}
                            strokeWidth={isSelected ? 2.2 : 1}
                          />
                          {showNumbers && r.width >= 10 && r.height >= 10 && (
                            <text
                              x={r.x + r.width / 2}
                              y={r.y + r.height / 2 + (showDims && r.height >= 26 ? -2 : 3.5)}
                              textAnchor="middle"
                              fontSize={fontSize}
                              fontWeight={isSelected ? 700 : 600}
                              fill={bwMode ? '#0f172a' : 'currentColor'}
                            >
                              {dispNo}
                            </text>
                          )}
                          {showDims && r.width >= 32 && r.height >= 26 && (
                            <text
                              x={r.x + r.width / 2}
                              y={r.y + r.height / 2 + 10}
                              textAnchor="middle"
                              fontSize={7.5}
                              fill={bwMode ? '#334155' : '#64748b'}
                            >
                              {p.l}×{p.w}
                            </text>
                          )}
                        </g>
                      );
                    })}
                  </svg>
                </div>
              ))}
            </div>
          )}

          {/* 底部悬停单件实时信息栏 */}
          {hovered && (
            <div className="mt-3 inline-flex flex-wrap items-center gap-3 px-3 py-1.5 rounded-md ind-panel border text-xs tabular-nums shadow-xs">
              <span className="font-semibold text-[#1677ff]">{hovered.id}</span>
              <span>型号：{hovered.itemCode}</span>
              <span>摆放尺寸：{hovered.l}×{hovered.w}×{hovered.h} mm ({hovered.orient})</span>
              <span>坐标：({hovered.x}, {hovered.y}, {hovered.z}) mm</span>
              <span>第 {hovered.step} 步 · seq #{hovered.seq}</span>
            </div>
          )}
        </div>

        {/* 右侧型号图例与订单数量差异表（§16A.3） */}
        <aside className="xl:w-80 border-t xl:border-t-0 xl:border-l ind-border ind-panel flex flex-col min-h-0 shrink-0">
          <div className="px-3 py-2.5 border-b ind-border flex items-center justify-between text-xs">
            <span className="font-semibold">型号图例与数量核对（{legend.length} 种）</span>
            {highlightedItemCode && (
              <button
                type="button"
                onClick={() => onHighlightCode(null)}
                className="text-[#1677ff] hover:underline cursor-pointer"
              >
                清除高亮
              </button>
            )}
          </div>
          <div className="flex-1 overflow-auto">
            <table className="w-full text-[11px] text-left border-collapse tabular-nums">
              <thead className="ind-subtle ind-text-secondary border-b ind-border sticky top-0">
                <tr>
                  <th className="px-2 py-1.5 font-medium">号</th>
                  <th className="px-2 py-1.5 font-medium">型号 / 尺寸(mm)</th>
                  <th className="px-2 py-1.5 font-medium text-right">订单</th>
                  <th className="px-2 py-1.5 font-medium text-right">本箱</th>
                  <th className="px-2 py-1.5 font-medium text-right">差异</th>
                </tr>
              </thead>
              <tbody className="divide-y ind-border">
                {legend.map((item) => {
                  const active = highlightedItemCode === item.itemCode;
                  const diffBad = item.diff !== null && item.diff !== 0;
                  return (
                    <tr
                      key={item.itemCode}
                      onClick={() => onHighlightCode(active ? null : item.itemCode)}
                      className={`cursor-pointer transition ${
                        active ? 'bg-[var(--color-selected-bg)]' : 'hover:bg-blue-500/5'
                      }`}
                    >
                      <td className="px-2 py-1.5">
                        <span
                          className="inline-flex items-center justify-center w-5 h-5 rounded text-[11px] font-bold border"
                          style={{
                            backgroundColor: bwMode ? '#ffffff' : `${item.color}28`,
                            borderColor: bwMode ? '#0f172a' : item.color,
                            color: bwMode ? '#0f172a' : 'inherit',
                          }}
                        >
                          {item.displayNo}
                        </span>
                      </td>
                      <td className="px-2 py-1.5">
                        <div className="font-mono font-semibold truncate max-w-[130px]" title={item.itemCode}>
                          {item.itemCode}
                        </div>
                        <div className="ind-text-secondary truncate max-w-[130px]" title={item.name}>
                          {item.name !== item.itemCode ? `${item.name} · ` : ''}
                          {item.lengthMm}×{item.widthMm}×{item.heightMm}
                        </div>
                      </td>
                      <td className="px-2 py-1.5 text-right">{item.orderQty ?? '-'}</td>
                      <td className="px-2 py-1.5 text-right font-semibold">{item.placedQty}</td>
                      <td
                        className={`px-2 py-1.5 text-right font-semibold ${
                          diffBad
                            ? 'text-[#cf1322] dark:text-[#ff7875]'
                            : 'text-[#16803d] dark:text-[#52c41a]'
                        }`}
                      >
                        {item.diff === null ? '-' : item.diff > 0 ? `+${item.diff}` : String(item.diff)}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <div className="px-3 py-2 border-t ind-border ind-subtle text-[11px] ind-text-secondary flex items-center justify-between tabular-nums">
            <span>本箱合计：{placements.length} 件</span>
            <span>逻辑层数：{layers.length} 层</span>
          </div>
        </aside>
      </div>
    </div>
  );
}
