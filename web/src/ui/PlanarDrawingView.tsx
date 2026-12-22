import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowDown,
  ArrowLeft,
  ArrowLeftRight,
  ArrowRight,
  ArrowUp,
  ChevronDown,
  Download,
  FileText,
  ImageDown,
  Layers,
  Move,
  Palette,
  Plus,
  Printer,
  RotateCcw,
  RotateCw,
  Save,
  Trash2,
  Undo2,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import type { OrderItem, Plan, Placement } from '../types';
import {
  buildPlanarExportSvg,
  buildPlanarLegend,
  computeEdgeDimLayout,
  computeLogicalLayers,
  formatLegendPlacedDims,
  projectPlacementToPlanarRect,
  selectRepresentativePlacementIds,
} from '../utils/layoutLayers';
import type { SnapDirection } from '../utils/safeEdit';

export interface PlanarDrawingViewProps {
  plan: Plan;
  placements: Placement[];
  orderItems?: OrderItem[];
  orderName?: string;
  selectedIds: string[];
  highlightedItemCode: string | null;
  onSelectPlacement: (p: Placement) => void;
  onHighlightCode: (code: string | null) => void;
  editMode?: boolean;
  onToggleEditMode?: () => void;
  canUndo?: boolean;
  savingDraft?: boolean;
  hasPhysicsErrors?: boolean;
  onSafeMove?: (id: string, x: number, y: number) => void;
  onSafeSlide?: (id: string, dir: SnapDirection, stepMm?: number) => void;
  onSafeRotate?: (id: string) => void;
  onSafeSwap?: (idA: string, idB: string) => void;
  onSafeRemove?: (id: string) => void;
  onSafeAdd?: (itemCode: string) => void;
  onUndo?: () => void;
  onReset?: () => void;
  onSaveDraft?: () => void;
}

interface DragPreviewState {
  id: string;
  layerNo: number;
  startClientX: number;
  startClientY: number;
  origX: number;
  origY: number;
  curX: number;
  curY: number;
  moved: boolean;
}

/** 独立悬停状态栏：鼠标扫过数百个 SVG 货物块时仅刷新此轻量条，零整图重渲染 */
function PlanarHoverBar({
  subscribe,
  selectedItem,
  displayNoByCode,
}: {
  subscribe: (setter: (p: Placement | null) => void) => () => void;
  selectedItem: Placement | null;
  displayNoByCode: Map<string, string>;
}) {
  const [hovered, setHovered] = useState<Placement | null>(null);
  useEffect(() => subscribe(setHovered), [subscribe]);
  const active = hovered ?? selectedItem;

  return (
    <div className="mt-3 pt-2 border-t ind-border flex flex-wrap items-center justify-between gap-2 text-xs tabular-nums">
      {active ? (
        <div className="flex flex-wrap items-center gap-3">
          <span className="font-semibold text-[#1677ff]">
            #{displayNoByCode.get(active.itemCode) ?? ''} {active.id}
          </span>
          <span>型号：{active.itemCode}</span>
          <span className="font-medium">
            摆法：横 {active.w} × 纵 {active.l} × 高 {active.h} mm
            <span className="ind-text-secondary font-normal ml-1">
              (上横边=沿箱宽 · 左竖边=沿箱长 · H=竖高)
            </span>
          </span>
          <span className="ind-text-secondary">
            坐标：({active.x}, {active.y}, {active.z}) mm
          </span>
        </div>
      ) : (
        <span className="ind-text-secondary">
          同款同朝向仅在 1 个代表件的对应边上标注宽/长/高（上横边=沿箱宽，左竖边=沿箱长，H=竖高）；Ctrl+滚轮缩放，点选或悬停查看详情。
        </span>
      )}
    </div>
  );
}

/**
 * 二维平面装箱图视图（含摆放长×宽×高展示、美化简洁导出、严格物理约束手动调整）：
 * - 严格按正式 Placement 坐标与真实比例 (w × l) 绘制
 * - 默认清晰展示每件货物的实际摆放长×宽×高（沿箱长 L × 沿箱宽 W × 竖高 H）
 * - 支持美化简洁的 SVG / PNG / A4 横向 PDF 导出与打印（左侧多层平面图 + 右侧型号图例与数量核对）
 * - 支持简单化手动调整（拖动、一键贴靠、旋转 90°、互换位置、移出、自动补装），全部受 E01–E14 物理校验保护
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
  editMode = false,
  onToggleEditMode,
  canUndo = false,
  savingDraft = false,
  hasPhysicsErrors = false,
  onSafeMove,
  onSafeSlide,
  onSafeRotate,
  onSafeSwap,
  onSafeRemove,
  onSafeAdd,
  onUndo,
  onReset,
  onSaveDraft,
}: PlanarDrawingViewProps) {
  const [bwMode, setBwMode] = useState(false);
  const [showNumbers, setShowNumbers] = useState(true);
  const [showDims, setShowDims] = useState(true);
  const [zoom, setZoom] = useState(1);
  const [activeLayerFilter, setActiveLayerFilter] = useState<number | null>(null);
  const [exportingPdf, setExportingPdf] = useState(false);
  const [showExportMenu, setShowExportMenu] = useState(false);
  const [swapSourceId, setSwapSourceId] = useState<string | null>(null);
  const [dragState, setDragState] = useState<DragPreviewState | null>(null);
  const svgContainerRef = useRef<HTMLDivElement | null>(null);
  const exportMenuRef = useRef<HTMLDivElement | null>(null);
  const hoverSetterRef = useRef<((p: Placement | null) => void) | null>(null);

  const subscribeHover = useMemo(
    () => (setter: (p: Placement | null) => void) => {
      hoverSetterRef.current = setter;
      return () => {
        if (hoverSetterRef.current === setter) hoverSetterRef.current = null;
      };
    },
    [],
  );

  useEffect(() => {
    if (!showExportMenu) return;
    const onDocDown = (e: MouseEvent) => {
      if (exportMenuRef.current && !exportMenuRef.current.contains(e.target as Node)) {
        setShowExportMenu(false);
      }
    };
    document.addEventListener('mousedown', onDocDown);
    return () => document.removeEventListener('mousedown', onDocDown);
  }, [showExportMenu]);

  const selectedSet = useMemo(() => new Set(selectedIds), [selectedIds]);
  const selectedItem = useMemo(
    () => (selectedIds.length === 1 ? placements.find((p) => p.id === selectedIds[0]) ?? null : null),
    [placements, selectedIds],
  );
  const tol = plan.rules?.toleranceMm ?? 1;

  const { layers } = useMemo(
    () => computeLogicalLayers(placements, tol),
    [placements, tol],
  );

  const { legend, displayNoByCode } = useMemo(
    () => buildPlanarLegend(placements, orderItems),
    [placements, orderItems],
  );

  const legendColorByCode = useMemo(
    () => new Map(legend.map((l) => [l.itemCode, l.color])),
    [legend],
  );

  const visibleLayers = useMemo(
    () => (activeLayerFilter === null ? layers : layers.filter((l) => l.layerNo === activeLayerFilter)),
    [layers, activeLayerFilter],
  );

  // 每种「型号 + 摆放朝向」在当前可见层中只选 1 个代表件贴边标注长宽高，其余同款只留编号保持极简
  const repIds = useMemo(
    () => selectRepresentativePlacementIds(visibleLayers),
    [visibleLayers],
  );

  const container = plan.container;
  const baseWidthPx = Math.round(220 * zoom);
  const scale = container.widthMm > 0 ? baseWidthPx / container.widthMm : 0.1;
  const baseHeightPx = Math.max(120, Math.round(container.lengthMm * scale));
  const padX = 14;
  const padTop = 14;
  const padBottom = 28;
  const svgW = baseWidthPx + padX * 2;
  const svgH = baseHeightPx + padTop + padBottom;

  const doorMinY = (container.widthMm - container.doorWidthMm) / 2;
  const doorX = padX + doorMinY * scale;
  const doorW = container.doorWidthMm * scale;

  // 实时计算当前方案利用率（手动调整时同步更新）
  const liveUtilization = useMemo(() => {
    const cVol = container.lengthMm * container.widthMm * container.heightMm;
    if (cVol <= 0) return plan.summary.utilization;
    const sumVol = placements.reduce((s, p) => s + p.l * p.w * p.h, 0);
    return sumVol / cVol;
  }, [container, placements, plan.summary.utilization]);

  const createExportSvg = (overrideBaseWidthPx?: number) =>
    buildPlanarExportSvg({
      title: `${orderName || `方案 #${plan.planId}`} · 第 ${plan.containerNo} 箱平面装箱图`,
      subtitle: `本箱装入 ${placements.length} 件 · 体积利用率 ${(liveUtilization * 100).toFixed(2)}% · 逻辑 ${layers.length} 层`,
      container,
      layers: visibleLayers,
      legend,
      displayNoByCode,
      totalPlaced: placements.length,
      totalLayerCount: layers.length,
      bwMode,
      showNumbers,
      showDims,
      baseWidthPx: overrideBaseWidthPx ?? Math.max(220, baseWidthPx),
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
      const { svg, width, height } = createExportSvg(Math.max(220, baseWidthPx));
      const { exportPlanarPdf } = await import('../utils/exportPdf');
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

  // 二维平面图直接鼠标拖拽（松手时走严格物理约束校验，绝不穿模/越界/悬空）
  const beginPlanarDrag = (e: React.PointerEvent, p: Placement, layerNo: number) => {
    if (!editMode || !onSafeMove || swapSourceId) return;
    if (e.button !== 0) return;
    e.stopPropagation();
    (e.currentTarget as Element).setPointerCapture?.(e.pointerId);
    onSelectPlacement(p);
    setDragState({
      id: p.id,
      layerNo,
      startClientX: e.clientX,
      startClientY: e.clientY,
      origX: p.x,
      origY: p.y,
      curX: p.x,
      curY: p.y,
      moved: false,
    });
  };

  const movePlanarDrag = (e: React.PointerEvent) => {
    if (!dragState) return;
    const dxPx = e.clientX - dragState.startClientX; // 对应 Y 轴（箱宽）
    const dyPx = e.clientY - dragState.startClientY; // 对应 X 轴（箱长）
    if (!dragState.moved && Math.hypot(dxPx, dyPx) < 4) return;
    const snap = 10;
    const nextY = Math.round((dragState.origY + dxPx / scale) / snap) * snap;
    const nextX = Math.round((dragState.origX + dyPx / scale) / snap) * snap;
    setDragState((prev) => (prev ? { ...prev, curX: nextX, curY: nextY, moved: true } : null));
  };

  const endPlanarDrag = () => {
    if (!dragState) return;
    const st = dragState;
    setDragState(null);
    if (st.moved && (st.curX !== st.origX || st.curY !== st.origY)) {
      onSafeMove?.(st.id, st.curX, st.curY);
    }
  };

  const handleBoxClick = (p: Placement) => {
    if (editMode && swapSourceId) {
      if (swapSourceId === p.id) {
        setSwapSourceId(null);
        return;
      }
      onSafeSwap?.(swapSourceId, p.id);
      setSwapSourceId(null);
      return;
    }
    onSelectPlacement(p);
  };

  return (
    <div className="h-full w-full flex flex-col bg-[var(--color-page-bg)] text-[var(--color-text-primary)] overflow-hidden">
      {/* 顶部简洁工具栏 */}
      <div className="px-3 py-2 border-b ind-border ind-panel flex flex-wrap items-center justify-between gap-2 text-xs shrink-0">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="font-semibold flex items-center gap-1 mr-1">
            <Layers className="w-3.5 h-3.5 text-[#1677ff]" />
            二维平面图（{layers.length} 层）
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
            全部层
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
          {onToggleEditMode && (
            <button
              type="button"
              onClick={() => {
                setSwapSourceId(null);
                onToggleEditMode();
              }}
              className={`h-7 px-2.5 rounded border flex items-center gap-1 cursor-pointer font-medium ${
                editMode
                  ? 'border-[#1677ff] bg-[#1677ff] text-white'
                  : 'ind-border hover:border-[#1677ff] text-[#1677ff]'
              }`}
              title="开启/退出简单化手动调整（严格受物理限制保护，防穿模防悬空）"
            >
              <Move className="w-3.5 h-3.5" /> {editMode ? '退出调整' : '手动调整'}
            </button>
          )}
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
            <Palette className="w-3.5 h-3.5" /> {bwMode ? '黑白' : '彩色'}
          </button>
          <label className="flex items-center gap-1 px-2 h-7 rounded border ind-border ind-subtle cursor-pointer">
            <input type="checkbox" checked={showNumbers} onChange={(e) => setShowNumbers(e.target.checked)} />
            编号
          </label>
          <label
            className="flex items-center gap-1 px-2 h-7 rounded border ind-border ind-subtle cursor-pointer"
            title="同款同朝向仅在1个代表件的对应边上标注宽/长/高 (mm)，画面更简洁"
          >
            <input type="checkbox" checked={showDims} onChange={(e) => setShowDims(e.target.checked)} />
            代表件边长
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

          <div ref={exportMenuRef} className="relative">
            <button
              type="button"
              onClick={() => setShowExportMenu((v) => !v)}
              disabled={exportingPdf}
              className={`h-7 px-2.5 rounded border flex items-center gap-1 cursor-pointer ${
                showExportMenu
                  ? 'border-[#1677ff] bg-[var(--color-selected-bg)] text-[#1677ff]'
                  : 'ind-border hover:border-[#1677ff]'
              }`}
              title="导出美化简洁平面图（PNG / A4 横向 PDF / SVG）"
            >
              <Download className="w-3.5 h-3.5" /> {exportingPdf ? '导出中...' : '导出'}
              <ChevronDown className="w-3 h-3" />
            </button>
            {showExportMenu && (
              <div className="absolute right-0 top-full mt-1 w-40 ind-panel border rounded-lg shadow-lg py-1 z-40 text-xs">
                <button
                  type="button"
                  onClick={() => {
                    setShowExportMenu(false);
                    handleExportPng();
                  }}
                  className="w-full px-3 py-1.5 text-left hover:bg-blue-500/10 flex items-center gap-2 cursor-pointer"
                >
                  <ImageDown className="w-3.5 h-3.5 text-[#1677ff]" /> 高清 PNG 图片
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setShowExportMenu(false);
                    void handleExportPdf();
                  }}
                  className="w-full px-3 py-1.5 text-left hover:bg-blue-500/10 flex items-center gap-2 cursor-pointer"
                >
                  <FileText className="w-3.5 h-3.5 text-[#1677ff]" /> A4 横向 PDF
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setShowExportMenu(false);
                    handleExportSvg();
                  }}
                  className="w-full px-3 py-1.5 text-left hover:bg-blue-500/10 flex items-center gap-2 cursor-pointer"
                >
                  <Download className="w-3.5 h-3.5" /> 矢量 SVG 图纸
                </button>
              </div>
            )}
          </div>
          <button
            type="button"
            onClick={handlePrintPlanar}
            className="h-7 px-2.5 rounded border ind-border hover:border-[#1677ff] flex items-center gap-1 cursor-pointer"
            title="横向打印完整二维平面图"
          >
            <Printer className="w-3.5 h-3.5" /> 打印
          </button>
        </div>
      </div>

      {/* 手动调整简易工具栏（严格防穿模 / 防悬空 / 防超界） */}
      {editMode && (
        <div className="px-3 py-1.5 border-b border-[#1677ff]/30 bg-blue-500/5 flex flex-wrap items-center justify-between gap-2 text-xs shrink-0">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="font-semibold text-[#1677ff]">
              安全微调（物理限制锁定）
            </span>
            {swapSourceId ? (
              <span className="px-2 py-0.5 rounded bg-amber-500/15 text-amber-700 dark:text-amber-300 font-medium flex items-center gap-1.5">
                请点击平面图中另一件货物与 {swapSourceId} 互换位置
                <button
                  type="button"
                  onClick={() => setSwapSourceId(null)}
                  className="underline cursor-pointer"
                >
                  取消
                </button>
              </span>
            ) : selectedItem ? (
              <>
                <span className="px-2 py-0.5 rounded ind-panel border ind-border font-mono font-semibold tabular-nums">
                  #{displayNoByCode.get(selectedItem.itemCode) ?? ''} {selectedItem.id} ({selectedItem.l}×{selectedItem.w}×{selectedItem.h})
                </span>
                <div className="flex items-center border ind-border rounded overflow-hidden ind-panel">
                  <button
                    type="button"
                    onClick={() => onSafeSlide?.(selectedItem.id, 'left')}
                    className="h-6 px-2 hover:bg-blue-500/10 flex items-center gap-0.5 cursor-pointer"
                    title="往左贴靠（直到箱壁或相邻货物）"
                  >
                    <ArrowLeft className="w-3 h-3" /> 左靠
                  </button>
                  <button
                    type="button"
                    onClick={() => onSafeSlide?.(selectedItem.id, 'right')}
                    className="h-6 px-2 border-l ind-border hover:bg-blue-500/10 flex items-center gap-0.5 cursor-pointer"
                    title="往右贴靠（直到箱壁或相邻货物）"
                  >
                    右靠 <ArrowRight className="w-3 h-3" />
                  </button>
                  <button
                    type="button"
                    onClick={() => onSafeSlide?.(selectedItem.id, 'rear')}
                    className="h-6 px-2 border-l ind-border hover:bg-blue-500/10 flex items-center gap-0.5 cursor-pointer"
                    title="往箱底贴靠"
                  >
                    <ArrowUp className="w-3 h-3" /> 靠底
                  </button>
                  <button
                    type="button"
                    onClick={() => onSafeSlide?.(selectedItem.id, 'door')}
                    className="h-6 px-2 border-l ind-border hover:bg-blue-500/10 flex items-center gap-0.5 cursor-pointer"
                    title="往箱门方向贴靠"
                  >
                    靠门 <ArrowDown className="w-3 h-3" />
                  </button>
                </div>
                <button
                  type="button"
                  onClick={() => onSafeRotate?.(selectedItem.id)}
                  className="h-6 px-2 rounded border ind-border ind-panel hover:border-[#1677ff] flex items-center gap-1 cursor-pointer"
                  title="在允许朝向间一键旋转 90°（不合法将自动阻止）"
                >
                  <RotateCw className="w-3 h-3" /> 旋转90°
                </button>
                <button
                  type="button"
                  onClick={() => setSwapSourceId(selectedItem.id)}
                  className="h-6 px-2 rounded border ind-border ind-panel hover:border-[#1677ff] flex items-center gap-1 cursor-pointer"
                  title="与另一件货物安全互换位置"
                >
                  <ArrowLeftRight className="w-3 h-3" /> 互换
                </button>
                <button
                  type="button"
                  onClick={() => onSafeRemove?.(selectedItem.id)}
                  className="h-6 px-2 rounded border border-red-300 dark:border-red-800 text-[#cf1322] dark:text-[#ff7875] ind-panel hover:bg-red-500/10 flex items-center gap-1 cursor-pointer"
                  title="移出本箱（仅允许上方无压货的货物）"
                >
                  <Trash2 className="w-3 h-3" /> 移出
                </button>
              </>
            ) : (
              <span className="ind-text-secondary">
                点选任意货物块可直接拖动，或使用一键贴靠 / 旋转 / 互换 / 移出；右侧少装型号可点「+1」自动补装
              </span>
            )}
          </div>

          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={onUndo}
              disabled={!canUndo}
              className="h-6 px-2 rounded border ind-border ind-panel disabled:opacity-40 flex items-center gap-1 cursor-pointer"
            >
              <Undo2 className="w-3 h-3" /> 撤销
            </button>
            <button
              type="button"
              onClick={() => {
                setSwapSourceId(null);
                onReset?.();
              }}
              className="h-6 px-2 rounded border ind-border ind-panel flex items-center gap-1 cursor-pointer"
            >
              <RotateCcw className="w-3 h-3" /> 重置
            </button>
            <button
              type="button"
              onClick={onSaveDraft}
              disabled={savingDraft || hasPhysicsErrors}
              className="h-6 px-2.5 rounded bg-[#16803d] text-white font-medium disabled:opacity-40 flex items-center gap-1 cursor-pointer"
              title={hasPhysicsErrors ? '存在物理约束错误，无法保存' : '将手动调整结果保存为新派生方案'}
            >
              <Save className="w-3 h-3" /> {savingDraft ? '保存中...' : '保存为新方案'}
            </button>
          </div>
        </div>
      )}

      {/* 主体：左侧多层并排 SVG 图纸 + 右侧型号图例与数量核对 */}
      <div className="flex-1 min-h-0 flex flex-col xl:flex-row overflow-hidden">
        {/* 多层 SVG 工程图画布区（支持 Ctrl+滚轮缩放） */}
        <div
          ref={svgContainerRef}
          onWheel={(e) => {
            if (!e.ctrlKey && !e.metaKey) return;
            e.preventDefault();
            const delta = e.deltaY < 0 ? 0.12 : -0.12;
            setZoom((z) => Math.max(0.6, Math.min(2.2, +(z + delta).toFixed(2))));
          }}
          className="flex-1 min-w-0 min-h-0 overflow-auto p-4 flex flex-col justify-between"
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
                    className="select-none rounded touch-none"
                    style={{ background: bwMode ? '#ffffff' : 'var(--color-panel-subtle)' }}
                    onPointerMove={movePlanarDrag}
                    onPointerUp={endPlanarDrag}
                    onPointerCancel={endPlanarDrag}
                  >
                    {/* 集装箱外轮廓 */}
                    <rect
                      x={padX}
                      y={padTop}
                      width={baseWidthPx}
                      height={baseHeightPx}
                      fill={bwMode ? '#ffffff' : 'transparent'}
                      stroke={bwMode ? '#0f172a' : '#475569'}
                      strokeWidth={2}
                    />

                    {/* 顶部箱底简洁标注 */}
                    <text
                      x={padX + baseWidthPx / 2}
                      y={10}
                      textAnchor="middle"
                      fontSize={9}
                      fill={bwMode ? '#475569' : '#64748b'}
                    >
                      箱底 · {container.lengthMm}×{container.widthMm}×{container.heightMm}mm
                    </text>

                    {/* 底部箱门开口绿线 */}
                    <line
                      x1={doorX}
                      y1={padTop + baseHeightPx}
                      x2={doorX + doorW}
                      y2={padTop + baseHeightPx}
                      stroke="#16a34a"
                      strokeWidth={3.2}
                    />
                    <text
                      x={padX + baseWidthPx / 2}
                      y={padTop + baseHeightPx + 17}
                      textAnchor="middle"
                      fontSize={9.5}
                      fontWeight={600}
                      fill="#15803d"
                    >
                      箱门 ↓ ({container.doorWidthMm}mm)
                    </text>

                    {/* 货物真实比例矩形 */}
                    {ly.placements.map((p) => {
                      const isDraggingThis = dragState?.id === p.id && dragState.moved;
                      const renderPlacement = isDraggingThis
                        ? { ...p, x: dragState.curX, y: dragState.curY }
                        : p;
                      const r = projectPlacementToPlanarRect(renderPlacement, container, baseWidthPx, padX, padTop);
                      const isSelected = selectedSet.has(p.id);
                      const isSwapSrc = swapSourceId === p.id;
                      const isHlCode = highlightedItemCode === p.itemCode;
                      const dimmed = highlightedItemCode !== null && !isHlCode;
                      const itemColor = legendColorByCode.get(p.itemCode) ?? '#3b82f6';
                      const dispNo = displayNoByCode.get(p.itemCode) ?? p.itemCode;
                      const isRep = showDims && repIds.has(p.id);
                      const dimLayout = computeEdgeDimLayout(r, isRep, showDims);

                      const fillColor = bwMode
                        ? isSelected || isHlCode || isSwapSrc
                          ? '#dbeafe'
                          : '#ffffff'
                        : isSwapSrc
                          ? '#f59e0b66'
                          : isSelected
                            ? `${itemColor}78`
                            : isHlCode
                              ? `${itemColor}55`
                              : isRep
                                ? `${itemColor}38`
                                : `${itemColor}22`;

                      const strokeColor = isSwapSrc
                        ? '#d97706'
                        : isSelected
                          ? '#1677ff'
                          : bwMode
                            ? '#0f172a'
                            : itemColor;

                      return (
                        <g
                          key={p.id}
                          onClick={() => handleBoxClick(p)}
                          onPointerDown={(e) => beginPlanarDrag(e, p, ly.layerNo)}
                          onMouseEnter={() => hoverSetterRef.current?.(p)}
                          onMouseLeave={() => hoverSetterRef.current?.(null)}
                          style={{
                            cursor: editMode ? (swapSourceId ? 'crosshair' : 'grab') : 'pointer',
                            opacity: dimmed ? 0.22 : isDraggingThis ? 0.85 : 1,
                          }}
                        >
                          <rect
                            x={r.x}
                            y={r.y}
                            width={r.width}
                            height={r.height}
                            fill={fillColor}
                            stroke={strokeColor}
                            strokeWidth={isSelected || isSwapSrc ? 2.2 : isRep ? 1.4 : 0.9}
                            strokeDasharray={isDraggingThis ? '4 2' : undefined}
                          />
                          {/* 代表件贴边标注：上横边=沿箱宽(w)、左竖边竖排=沿箱长(l)、中心下方=竖高(H) */}
                          {dimLayout.showTopW && (
                            <text
                              x={dimLayout.topWX}
                              y={dimLayout.topWY}
                              textAnchor="middle"
                              fontSize={dimLayout.edgeFontSize}
                              fontWeight={600}
                              fontFamily="Consolas, Menlo, monospace"
                              fill={bwMode ? '#1e293b' : 'currentColor'}
                              opacity={bwMode ? 1 : 0.85}
                            >
                              {p.w}
                            </text>
                          )}
                          {dimLayout.showLeftL && (
                            <text
                              x={dimLayout.leftLX}
                              y={dimLayout.leftLY}
                              textAnchor="middle"
                              transform={`rotate(-90 ${dimLayout.leftLX} ${dimLayout.leftLY})`}
                              fontSize={dimLayout.edgeFontSize}
                              fontWeight={600}
                              fontFamily="Consolas, Menlo, monospace"
                              fill={bwMode ? '#1e293b' : 'currentColor'}
                              opacity={bwMode ? 1 : 0.85}
                            >
                              {p.l}
                            </text>
                          )}
                          {showNumbers && r.width >= 10 && r.height >= 10 && (
                            <text
                              x={dimLayout.numX}
                              y={dimLayout.numY}
                              textAnchor="middle"
                              fontSize={dimLayout.numFontSize}
                              fontWeight={isSelected ? 700 : 600}
                              fill={bwMode ? '#0f172a' : 'currentColor'}
                            >
                              {dispNo}
                            </text>
                          )}
                          {dimLayout.showHeightH && (
                            <text
                              x={dimLayout.heightX}
                              y={dimLayout.heightY}
                              textAnchor="middle"
                              fontSize={dimLayout.heightFontSize}
                              fontFamily="Consolas, Menlo, monospace"
                              fill={bwMode ? '#475569' : 'currentColor'}
                              opacity={bwMode ? 1 : 0.72}
                            >
                              H:{p.h}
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

          {/* 底部常驻单件摆放长宽高信息条（独立订阅，零整图重渲染） */}
          <PlanarHoverBar
            subscribe={subscribeHover}
            selectedItem={selectedItem}
            displayNoByCode={displayNoByCode}
          />
        </div>

        {/* 右侧型号图例与数量核对表 */}
        <aside className="xl:w-96 border-t xl:border-t-0 xl:border-l ind-border ind-panel flex flex-col min-h-0 shrink-0">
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
                  <th className="px-2 py-1.5 font-medium">型号 / 摆法(横×纵×高 mm)</th>
                  <th className="px-2 py-1.5 font-medium text-right">订单</th>
                  <th className="px-2 py-1.5 font-medium text-right">本箱</th>
                  <th className="px-2 py-1.5 font-medium text-right">差异</th>
                </tr>
              </thead>
              <tbody className="divide-y ind-border">
                {legend.map((item) => {
                  const active = highlightedItemCode === item.itemCode;
                  const diffBad = item.diff !== null && item.diff !== 0;
                  const canAddOne = editMode && onSafeAdd && item.diff !== null && item.diff < 0;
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
                        <div className="font-mono font-semibold truncate max-w-[175px]" title={`${item.itemCode} ${item.name}`}>
                          {item.itemCode}
                          {item.name !== item.itemCode && (
                            <span className="font-sans font-normal ind-text-secondary ml-1">{item.name}</span>
                          )}
                        </div>
                        <div
                          className="ind-text-secondary truncate max-w-[175px]"
                          title={`实际摆法(横=沿箱宽 × 纵=沿箱长 × 高=竖高): ${formatLegendPlacedDims(item)} mm`}
                        >
                          {formatLegendPlacedDims(item)}
                        </div>
                      </td>
                      <td className="px-2 py-1.5 text-right">{item.orderQty ?? '-'}</td>
                      <td className="px-2 py-1.5 text-right font-semibold">{item.placedQty}</td>
                      <td className="px-2 py-1.5 text-right font-semibold">
                        <div className="inline-flex items-center justify-end gap-1">
                          <span
                            className={
                              diffBad
                                ? 'text-[#cf1322] dark:text-[#ff7875]'
                                : 'text-[#16803d] dark:text-[#52c41a]'
                            }
                          >
                            {item.diff === null ? '-' : item.diff > 0 ? `+${item.diff}` : String(item.diff)}
                          </span>
                          {canAddOne && (
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                onSafeAdd(item.itemCode);
                              }}
                              className="h-5 px-1.5 rounded border border-[#1677ff] text-[#1677ff] hover:bg-[#1677ff] hover:text-white text-[10px] font-medium inline-flex items-center gap-0.5 cursor-pointer"
                              title={`自动找箱内合法空位补装 1 件 ${item.itemCode}`}
                            >
                              <Plus className="w-2.5 h-2.5" />1
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <div className="px-3 py-2 border-t ind-border ind-subtle text-[11px] ind-text-secondary flex items-center justify-between tabular-nums">
            <span>本箱合计：{placements.length} 件</span>
            <span>利用率：{(liveUtilization * 100).toFixed(2)}%</span>
          </div>
        </aside>
      </div>
    </div>
  );
}
