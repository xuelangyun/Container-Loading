import { jsPDF } from 'jspdf';
import type { Plan, SolutionSet, StepInfo, UnplacedItem } from '../types';

const PAGE_W = 1240;
const PAGE_H = 1754;
const FONT_FAMILY = '"Microsoft YaHei", "PingFang SC", "Noto Sans CJK SC", "Segoe UI", sans-serif';

function createPageCanvas(): [HTMLCanvasElement, CanvasRenderingContext2D] {
  const canvas = document.createElement('canvas');
  canvas.width = PAGE_W;
  canvas.height = PAGE_H;
  const ctx = canvas.getContext('2d')!;
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, PAGE_W, PAGE_H);
  return [canvas, ctx];
}

function drawFooter(ctx: CanvasRenderingContext2D, pageNo: number, totalPages: number): void {
  ctx.strokeStyle = '#e2e8f0';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(64, PAGE_H - 72);
  ctx.lineTo(PAGE_W - 64, PAGE_H - 72);
  ctx.stroke();

  ctx.fillStyle = '#64748b';
  ctx.font = `400 20px ${FONT_FAMILY}`;
  ctx.textAlign = 'left';
  ctx.fillText('集装箱智能装箱系统 · 装箱指导书', 64, PAGE_H - 38);
  ctx.textAlign = 'right';
  ctx.fillText(`第 ${pageNo} / ${totalPages} 页`, PAGE_W - 64, PAGE_H - 38);
  ctx.textAlign = 'left';
}

/** 按像素宽度将文本拆分为多行（支持显式换行符与长编号/中英文混排折行） */
export function wrapTextLines(
  text: string,
  maxWidth: number,
  measureWidth: (s: string) => number,
): string[] {
  const safeMax = Math.max(40, maxWidth);
  const paragraphs = String(text ?? '').split(/\r?\n/);
  const lines: string[] = [];

  for (const para of paragraphs) {
    if (para === '') {
      lines.push('');
      continue;
    }
    let line = '';
    for (const ch of para) {
      const test = line + ch;
      if (measureWidth(test) > safeMax && line.length > 0) {
        lines.push(line);
        line = ch;
      } else {
        line = test;
      }
    }
    if (line) lines.push(line);
  }
  return lines.length > 0 ? lines : [''];
}

function drawLines(
  ctx: CanvasRenderingContext2D,
  lines: string[],
  x: number,
  y: number,
  lineHeight: number,
): number {
  let curY = y;
  for (const line of lines) {
    ctx.fillText(line, x, curY);
    curY += lineHeight;
  }
  return curY;
}

function loadImage(src: string): Promise<HTMLImageElement | null> {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => resolve(null);
    img.src = src;
  });
}

export interface ExportPdfOptions {
  orderName?: string;
  solution?: SolutionSet | null;
  plan: Plan;
  steps: StepInfo[];
  unplaced?: UnplacedItem[];
  fourViewDataUrl?: string;
  currentViewDataUrl?: string;
}

/**
 * §25.3–25.4 中文无乱码 PDF 装箱指导书：
 * 使用高分 Canvas 渲染简体中文页面后嵌入 A4 PDF，确保中文零乱码，包含：
 * - 第 1 页：封面与方案总览（订单、方案号、箱型、利用率、重量、重心、校验结论）
 * - 第 2 页：四视角 3D 示意（等轴测 / 俯视 / 左侧视角 / 箱门视角）
 * - 第 3 页起：逐步骤装箱指导（每页 6 步，含排列方式、朝向、四向距离、重量与警示）
 * - 末页：未装货物清单与校验问题汇总
 */
export async function exportPlanPdf(opts: ExportPdfOptions): Promise<void> {
  const { orderName, solution, plan, steps, unplaced = [], fourViewDataUrl, currentViewDataUrl } = opts;

  const stepsPerPage = 6;
  const stepPageCount = Math.max(1, Math.ceil(steps.length / stepsPerPage));
  const hasFourView = Boolean(fourViewDataUrl || currentViewDataUrl);
  const CONTENT_BOTTOM = PAGE_H - 104;

  const pages: HTMLCanvasElement[] = [];

  // ========== 第 1 页：封面与方案总览（支持长文本自动换行） ==========
  {
    const [canvas, ctx] = createPageCanvas();
    // 顶部色带
    ctx.fillStyle = '#1677ff';
    ctx.fillRect(0, 0, PAGE_W, 18);

    ctx.fillStyle = '#0f172a';
    ctx.font = `700 44px ${FONT_FAMILY}`;
    ctx.fillText('集装箱智能装箱指导书', 64, 110);

    ctx.fillStyle = '#64748b';
    ctx.font = `400 22px ${FONT_FAMILY}`;
    ctx.fillText(`生成时间：${new Date().toLocaleString('zh-CN')}`, 64, 154);

    // 关键信息卡片
    const summaryRows: [string, string][] = [
      ['订单名称', orderName || `订单 #${solution?.orderId ?? '-'}`],
      ['方案编号', solution ? `#${solution.id} (${solution.name} / ${solution.source})` : `Plan #${plan.planId}`],
      ['箱型与箱号', `${plan.container.name} · 第 ${plan.containerNo} 箱`],
      ['内部尺寸 (长×宽×高)', `${plan.container.lengthMm} × ${plan.container.widthMm} × ${plan.container.heightMm} mm`],
      ['箱门净开口 (宽×高)', `${plan.container.doorWidthMm} × ${plan.container.doorHeightMm} mm`],
      ['本箱装入 / 总步骤', `${plan.summary.placedCount} 件 / ${steps.length} 步`],
      ['整单装入 / 未装', `${solution?.totalPlaced ?? plan.summary.placedCount} 件 / ${unplaced.reduce((s, u) => s + u.quantity, 0)} 件`],
      ['体积利用率', `${(plan.summary.utilization * 100).toFixed(2)}%`],
      ['本箱总重量 / 限重', `${plan.summary.totalWeightKg.toFixed(1)} kg / ${plan.container.maxWeightKg} kg`],
      [
        '静态质量重心',
        plan.summary.cog
          ? `X=${Math.round(plan.summary.cog.x)}mm, Y=${Math.round(plan.summary.cog.y)}mm, Z=${Math.round(plan.summary.cog.z)}mm`
          : '包含未知重量货物，无法计算完整重心',
      ],
      [
        '后端权威校验结论',
        plan.issues.some((i) => i.level === 'ERROR')
          ? `存在 ${plan.issues.filter((i) => i.level === 'ERROR').length} 项错误，${plan.issues.filter((i) => i.level === 'WARNING').length} 项警告`
          : `全部 E01–E14 约束通过（警告 ${plan.issues.filter((i) => i.level === 'WARNING').length} 项）`,
      ],
    ];

    const tableX = 64;
    const tableW = PAGE_W - 128;
    const valueX = 380;
    const valueMaxW = tableX + tableW - valueX - 24;
    const lineH = 30;

    ctx.font = `500 22px ${FONT_FAMILY}`;
    const preparedRows = summaryRows.map(([k, v]) => {
      const lines = wrapTextLines(v, valueMaxW, (s) => ctx.measureText(s).width);
      const height = Math.max(58, lines.length * lineH + 26);
      return { k, lines, height };
    });

    const tableTop = 200;
    const totalTableH = preparedRows.reduce((acc, r) => acc + r.height, 0);

    let rowY = tableTop;
    preparedRows.forEach((row, idx) => {
      if (idx % 2 === 0) {
        ctx.fillStyle = '#f8fafc';
        ctx.fillRect(tableX + 1, rowY + 1, tableW - 2, row.height - 2);
      }
      ctx.fillStyle = '#475569';
      ctx.font = `600 22px ${FONT_FAMILY}`;
      ctx.fillText(row.k, tableX + 24, rowY + 37);

      ctx.fillStyle = '#0f172a';
      ctx.font = `500 22px ${FONT_FAMILY}`;
      drawLines(ctx, row.lines, valueX, rowY + 37, lineH);

      if (idx > 0) {
        ctx.strokeStyle = '#e2e8f0';
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.moveTo(tableX, rowY);
        ctx.lineTo(tableX + tableW, rowY);
        ctx.stroke();
      }
      rowY += row.height;
    });

    ctx.strokeStyle = '#cbd5e1';
    ctx.lineWidth = 2;
    ctx.strokeRect(tableX, tableTop, tableW, totalTableH);

    let y = tableTop + totalTableH + 36;
    if (currentViewDataUrl && y + 180 < CONTENT_BOTTOM) {
      const img = await loadImage(currentViewDataUrl);
      if (img) {
        ctx.fillStyle = '#334155';
        ctx.font = `600 24px ${FONT_FAMILY}`;
        ctx.fillText('三维装载总览图', 64, y);
        y += 18;
        const maxImgH = Math.max(120, Math.min(540, CONTENT_BOTTOM - y));
        const targetW = PAGE_W - 128;
        const rawH = Math.round((img.height / Math.max(1, img.width)) * targetW);
        const targetH = Math.min(maxImgH, rawH);
        const drawW = Math.min(targetW, Math.round((img.width / Math.max(1, img.height)) * targetH));
        const drawX = 64 + Math.round((targetW - drawW) / 2);
        ctx.strokeStyle = '#cbd5e1';
        ctx.strokeRect(64, y, targetW, targetH);
        ctx.drawImage(img, drawX, y, drawW, targetH);
      }
    }

    pages.push(canvas);
  }

  // ========== 第 2 页：四视角三维示意 ==========
  if (hasFourView) {
    const [canvas, ctx] = createPageCanvas();
    ctx.fillStyle = '#0f172a';
    ctx.font = `700 32px ${FONT_FAMILY}`;
    ctx.fillText('四视角三维装载示意（等轴测 / 俯视 / 左侧 / 箱门）', 64, 96);

    const src = fourViewDataUrl || currentViewDataUrl!;
    const img = await loadImage(src);
    if (img) {
      const targetW = PAGE_W - 128;
      const targetH = Math.min(1320, Math.round((img.height / Math.max(1, img.width)) * targetW));
      ctx.strokeStyle = '#cbd5e1';
      ctx.lineWidth = 2;
      ctx.strokeRect(64, 140, targetW, targetH);
      ctx.drawImage(img, 64, 140, targetW, targetH);
    }

    ctx.fillStyle = '#475569';
    ctx.font = `400 20px ${FONT_FAMILY}`;
    ctx.fillText('说明：坐标系原点位于箱内最深左侧底角 (0, 0, 0)，X 指向箱门，Y 指向右壁，Z 指向上方。', 64, PAGE_H - 110);
    pages.push(canvas);
  }

  // ========== 第 3 页起：逐步骤装箱指导 ==========
  for (let pIdx = 0; pIdx < stepPageCount; pIdx++) {
    const [canvas, ctx] = createPageCanvas();
    ctx.fillStyle = '#0f172a';
    ctx.font = `700 32px ${FONT_FAMILY}`;
    ctx.fillText(`逐步骤装箱指导（第 ${pIdx * stepsPerPage + 1} – ${Math.min(steps.length, (pIdx + 1) * stepsPerPage)} 步）`, 64, 92);

    const slice = steps.slice(pIdx * stepsPerPage, (pIdx + 1) * stepsPerPage);
    let y = 132;
    const cardH = 236;
    const cardMaxW = PAGE_W - 180;

    if (slice.length === 0) {
      ctx.fillStyle = '#64748b';
      ctx.font = `400 24px ${FONT_FAMILY}`;
      ctx.fillText('当前箱体暂无装入步骤。', 64, 180);
    }

    for (const st of slice) {
      ctx.fillStyle = '#f8fafc';
      ctx.fillRect(64, y, PAGE_W - 128, cardH - 16);
      ctx.strokeStyle = '#cbd5e1';
      ctx.lineWidth = 2;
      ctx.strokeRect(64, y, PAGE_W - 128, cardH - 16);

      // 左侧蓝色步骤条
      ctx.fillStyle = '#1677ff';
      ctx.fillRect(64, y, 10, cardH - 16);

      ctx.fillStyle = '#1677ff';
      ctx.font = `700 26px ${FONT_FAMILY}`;
      ctx.fillText(`第 ${st.step} / ${st.totalSteps} 步`, 92, y + 40);

      ctx.fillStyle = '#0f172a';
      ctx.font = `600 24px ${FONT_FAMILY}`;
      ctx.fillText(
        `装入 ${st.itemCode} × ${st.quantity} 件（横向 ${st.columns} 列，纵深 ${st.rows} 排）`,
        270,
        y + 40,
        PAGE_W - 350,
      );

      ctx.fillStyle = '#334155';
      ctx.font = `400 20px ${FONT_FAMILY}`;
      ctx.fillText(`朝向：${st.orientationDescription} (${st.orient})`, 92, y + 82, cardMaxW);

      ctx.fillStyle = '#0f172a';
      ctx.font = `500 21px ${FONT_FAMILY}`;
      ctx.fillText(
        `距箱门：${st.distanceDoorMm} mm   |   距左壁：${st.distanceLeftMm} mm   |   距右壁：${st.distanceRightMm} mm   |   距箱底：${st.distanceFloorMm} mm`,
        92,
        y + 122,
        cardMaxW,
      );

      ctx.fillStyle = '#475569';
      ctx.font = `400 20px ${FONT_FAMILY}`;
      ctx.fillText(
        `本步重量：${st.stepWeightKg == null ? '未知' : `${st.stepWeightKg} kg`}   |   件号：${st.itemIds.slice(0, 6).join(', ')}${st.itemIds.length > 6 ? ` ... 等 ${st.itemIds.length} 件` : ''}`,
        92,
        y + 160,
        cardMaxW,
      );

      if (st.warnings.length > 0) {
        ctx.fillStyle = '#b45309';
        ctx.font = `600 19px ${FONT_FAMILY}`;
        ctx.fillText(`注意事项：${st.warnings.join('；')}`, 92, y + 198, cardMaxW);
      }

      y += cardH;
    }

    pages.push(canvas);
  }

  // ========== 末段：未装清单与校验明细（无截断、自动跨页续排） ==========
  {
    let [canvas, ctx] = createPageCanvas();
    const drawTailHeader = (c: CanvasRenderingContext2D, continuation: boolean) => {
      c.fillStyle = '#0f172a';
      c.font = `700 32px ${FONT_FAMILY}`;
      c.fillText(continuation ? '未装货物清单与校验明细（续）' : '未装货物清单与校验明细', 64, 92);
    };
    drawTailHeader(ctx, false);
    let y = 148;

    const ensureSpace = (neededH: number) => {
      if (y + neededH > CONTENT_BOTTOM) {
        pages.push(canvas);
        [canvas, ctx] = createPageCanvas();
        drawTailHeader(ctx, true);
        y = 148;
      }
    };

    const drawSectionTitle = (title: string) => {
      ensureSpace(72);
      ctx.fillStyle = '#1e293b';
      ctx.font = `600 24px ${FONT_FAMILY}`;
      ctx.fillText(title, 64, y);
      y += 38;
    };

    drawSectionTitle(`一、未装货物清单（共 ${unplaced.reduce((s, u) => s + u.quantity, 0)} 件 / ${unplaced.length} 条）`);

    if (unplaced.length === 0) {
      ensureSpace(48);
      ctx.fillStyle = '#16803d';
      ctx.font = `500 22px ${FONT_FAMILY}`;
      ctx.fillText('✓ 订单内所有货物均已装入集装箱。', 80, y);
      y += 48;
    } else {
      const itemLineH = 30;
      for (let i = 0; i < unplaced.length; i++) {
        const u = unplaced[i];
        ctx.font = `600 20px ${FONT_FAMILY}`;
        const tag = u.priority === 'MUST' ? '[必装未装] ' : '';
        const text = `${i + 1}. ${tag}${u.itemCode} ${u.itemName} × ${u.quantity} 件 — ${u.reasonMessage || u.reasonCode}`;
        const lines = wrapTextLines(text, PAGE_W - 160, (s) => ctx.measureText(s).width);
        ensureSpace(lines.length * itemLineH + 10);
        ctx.fillStyle = u.priority === 'MUST' ? '#cf1322' : '#0f172a';
        ctx.font = `600 20px ${FONT_FAMILY}`;
        y = drawLines(ctx, lines, 80, y, itemLineH) + 8;
      }
    }

    y += 22;
    drawSectionTitle(`二、物理与业务约束校验明细（共 ${plan.issues.length} 项）`);

    if (plan.issues.length === 0) {
      ensureSpace(48);
      ctx.fillStyle = '#16803d';
      ctx.font = `500 22px ${FONT_FAMILY}`;
      ctx.fillText('✓ 所有 E01–E14 物理与业务约束均校验通过。', 80, y);
    } else {
      const issLineH = 30;
      for (let i = 0; i < plan.issues.length; i++) {
        const iss = plan.issues[i];
        ctx.font = `500 20px ${FONT_FAMILY}`;
        const idsSuffix = iss.itemIds?.length ? `（涉及：${iss.itemIds.join(', ')}）` : '';
        const text = `${i + 1}. [${iss.level}] ${iss.code}：${iss.message}${idsSuffix}`;
        const lines = wrapTextLines(text, PAGE_W - 160, (s) => ctx.measureText(s).width);
        ensureSpace(lines.length * issLineH + 8);
        ctx.fillStyle = iss.level === 'ERROR' ? '#cf1322' : '#b45309';
        ctx.font = `500 20px ${FONT_FAMILY}`;
        y = drawLines(ctx, lines, 80, y, issLineH) + 6;
      }
    }

    pages.push(canvas);
  }

  // 统一回填精确总页码并写入 A4 PDF
  const totalPages = pages.length;
  const doc = new jsPDF({ orientation: 'portrait', unit: 'mm', format: 'a4' });
  pages.forEach((canvas, idx) => {
    const ctx = canvas.getContext('2d');
    if (ctx) {
      drawFooter(ctx, idx + 1, totalPages);
    }
    if (idx > 0) doc.addPage();
    const imgData = canvas.toDataURL('image/jpeg', 0.92);
    doc.addImage(imgData, 'JPEG', 0, 0, 210, 297);
  });
  doc.save(`packing-guide-${plan.planId}-box${plan.containerNo}.pdf`);
}

export const A4_LANDSCAPE_W_MM = 297;
export const A4_LANDSCAPE_H_MM = 210;

export interface A4FitRect {
  xMm: number;
  yMm: number;
  widthMm: number;
  heightMm: number;
  pixelRatio: number;
}

/**
 * 计算二维平面装箱图在 A4 横向画布（297×210 mm）内的等比居中适配框与高清渲染倍率。
 * 目标清晰度 300 DPI，同时将单边最大画布像素安全限制在 4096px 内以防浏览器 Canvas 分配失败。
 */
export function computeA4LandscapeFitRect(
  svgWidth: number,
  svgHeight: number,
  marginMm = 8,
): A4FitRect {
  const safeW = Math.max(1, svgWidth);
  const safeH = Math.max(1, svgHeight);
  const safeMargin = Math.max(0, Math.min(30, marginMm));
  const usableW = Math.max(10, A4_LANDSCAPE_W_MM - safeMargin * 2);
  const usableH = Math.max(10, A4_LANDSCAPE_H_MM - safeMargin * 2);

  const fitScale = Math.min(usableW / safeW, usableH / safeH);
  const widthMm = safeW * fitScale;
  const heightMm = safeH * fitScale;
  const xMm = safeMargin + (usableW - widthMm) / 2;
  const yMm = safeMargin + (usableH - heightMm) / 2;

  // 300 DPI ≈ 11.811 px/mm；在 [2, 4] 之间自适应，并限制单边画布不超过 4096px
  const pxPerMm300Dpi = 300 / 25.4;
  const targetRatio = Math.max(
    (widthMm * pxPerMm300Dpi) / safeW,
    (heightMm * pxPerMm300Dpi) / safeH,
  );
  const maxSafeRatio = 4096 / Math.max(safeW, safeH);
  const clamped = Math.min(4, Math.max(2, targetRatio), Math.max(1, maxSafeRatio));
  const pixelRatio = Math.round(clamped * 100) / 100;

  return { xMm, yMm, widthMm, heightMm, pixelRatio };
}

function rasterizeSvgToPngDataUrl(
  svg: string,
  width: number,
  height: number,
  pixelRatio: number,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const blob = new Blob([svg], { type: 'image/svg+xml;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = () => {
      try {
        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.round(width * pixelRatio));
        canvas.height = Math.max(1, Math.round(height * pixelRatio));
        const ctx = canvas.getContext('2d');
        if (!ctx) {
          URL.revokeObjectURL(url);
          reject(new Error('无法创建 PDF 导出画布上下文'));
          return;
        }
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.scale(pixelRatio, pixelRatio);
        ctx.drawImage(img, 0, 0, width, height);
        const dataUrl = canvas.toDataURL('image/png');
        URL.revokeObjectURL(url);
        resolve(dataUrl);
      } catch (err) {
        URL.revokeObjectURL(url);
        reject(err instanceof Error ? err : new Error('二维平面图 PDF 渲染失败'));
      }
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('无法加载二维平面图 SVG 进行 PDF 导出'));
    };
    img.src = url;
  });
}

export interface ExportPlanarPdfOptions {
  svg: string;
  width: number;
  height: number;
  filename: string;
  marginMm?: number;
  /** 可选自定义 SVG 栅格化回调（便于单元测试或在无浏览器 Canvas 环境注入） */
  rasterizeSvg?: (svg: string, width: number, height: number, pixelRatio: number) => Promise<string>;
  /** 可选自定义保存回调（默认调用 doc.save(filename)，便于测试验证真实 PDF 输出） */
  saveDoc?: (doc: jsPDF, filename: string) => void;
}

/**
 * 导出高清 A4 横向 PDF 二维平面装箱图（含左侧多层平面图 + 右侧型号图例与数量核对）：
 * - 页面规格：标准 A4 横向（297×210 mm），外框为矢量细线工程图框
 * - 内容渲染：以约 300 DPI 无损 PNG 嵌入完整矢量 SVG（确保中文字体零乱码、细线与差异红字清晰）
 */
export async function exportPlanarPdf(opts: ExportPlanarPdfOptions): Promise<A4FitRect> {
  const fit = computeA4LandscapeFitRect(opts.width, opts.height, opts.marginMm ?? 8);
  const rasterize = opts.rasterizeSvg ?? rasterizeSvgToPngDataUrl;
  const pngDataUrl = await rasterize(opts.svg, opts.width, opts.height, fit.pixelRatio);

  const doc = new jsPDF({
    orientation: 'landscape',
    unit: 'mm',
    format: 'a4',
    compress: true,
  });

  // 矢量 A4 工程图纸外框（5mm 页边距）
  doc.setDrawColor(203, 213, 225);
  doc.setLineWidth(0.25);
  doc.rect(5, 5, A4_LANDSCAPE_W_MM - 10, A4_LANDSCAPE_H_MM - 10);

  doc.addImage(pngDataUrl, 'PNG', fit.xMm, fit.yMm, fit.widthMm, fit.heightMm, undefined, 'FAST');
  if (opts.saveDoc) {
    opts.saveDoc(doc, opts.filename);
  } else {
    doc.save(opts.filename);
  }
  return fit;
}
