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
  ctx.fillText('集装箱智能装箱系统 v2.3 · 装箱指导书', 64, PAGE_H - 38);
  ctx.textAlign = 'right';
  ctx.fillText(`第 ${pageNo} / ${totalPages} 页`, PAGE_W - 64, PAGE_H - 38);
  ctx.textAlign = 'left';
}

function drawWrappedText(
  ctx: CanvasRenderingContext2D,
  text: string,
  x: number,
  y: number,
  maxWidth: number,
  lineHeight: number,
): number {
  let line = '';
  let curY = y;
  for (const ch of text) {
    const test = line + ch;
    if (ctx.measureText(test).width > maxWidth && line.length > 0) {
      ctx.fillText(line, x, curY);
      line = ch;
      curY += lineHeight;
    } else {
      line = test;
    }
  }
  if (line) {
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
  const totalPages = 1 + (hasFourView ? 1 : 0) + stepPageCount + 1;

  const pages: HTMLCanvasElement[] = [];
  let pageNo = 1;

  // ========== 第 1 页：封面与方案总览 ==========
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
      ['方案编号', solution ? `#${solution.id} (${solution.sourceType} / ${solution.strategyName})` : `Plan #${plan.planId}`],
      ['箱型与箱号', `${plan.container.name} · 第 ${plan.containerNo} 箱`],
      ['内部尺寸 (长×宽×高)', `${plan.container.lengthMm} × ${plan.container.widthMm} × ${plan.container.heightMm} mm`],
      ['箱门净开口 (宽×高)', `${plan.container.doorWidthMm} × ${plan.container.doorHeightMm} mm`],
      ['本箱装入 / 总步骤', `${plan.summary.placedCount} 件 / ${steps.length} 步`],
      ['整单装入 / 未装', `${solution?.placedCount ?? plan.summary.placedCount} 件 / ${unplaced.reduce((s, u) => s + u.quantity, 0)} 件`],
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

    let y = 210;
    ctx.strokeStyle = '#cbd5e1';
    ctx.lineWidth = 2;
    ctx.strokeRect(64, y, PAGE_W - 128, summaryRows.length * 64);

    summaryRows.forEach(([k, v], idx) => {
      const rowY = y + idx * 64;
      if (idx % 2 === 0) {
        ctx.fillStyle = '#f8fafc';
        ctx.fillRect(65, rowY + 1, PAGE_W - 130, 62);
      }
      ctx.fillStyle = '#475569';
      ctx.font = `600 22px ${FONT_FAMILY}`;
      ctx.fillText(k, 88, rowY + 40);

      ctx.fillStyle = '#0f172a';
      ctx.font = `500 22px ${FONT_FAMILY}`;
      ctx.fillText(v, 380, rowY + 40);

      if (idx > 0) {
        ctx.strokeStyle = '#e2e8f0';
        ctx.beginPath();
        ctx.moveTo(64, rowY);
        ctx.lineTo(PAGE_W - 64, rowY);
        ctx.stroke();
      }
    });

    y += summaryRows.length * 64 + 42;
    if (currentViewDataUrl) {
      const img = await loadImage(currentViewDataUrl);
      if (img) {
        ctx.fillStyle = '#334155';
        ctx.font = `600 24px ${FONT_FAMILY}`;
        ctx.fillText('三维装载总览图', 64, y);
        y += 18;
        const targetW = PAGE_W - 128;
        const targetH = Math.min(540, Math.round((img.height / Math.max(1, img.width)) * targetW));
        ctx.strokeStyle = '#cbd5e1';
        ctx.strokeRect(64, y, targetW, targetH);
        ctx.drawImage(img, 64, y, targetW, targetH);
      }
    }

    drawFooter(ctx, pageNo++, totalPages);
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
    drawFooter(ctx, pageNo++, totalPages);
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
      );

      ctx.fillStyle = '#334155';
      ctx.font = `400 20px ${FONT_FAMILY}`;
      ctx.fillText(`朝向：${st.orientationDescription} (${st.orient})`, 92, y + 82);

      ctx.fillStyle = '#0f172a';
      ctx.font = `500 21px ${FONT_FAMILY}`;
      ctx.fillText(
        `距箱门：${st.distanceDoorMm} mm   |   距左壁：${st.distanceLeftMm} mm   |   距右壁：${st.distanceRightMm} mm   |   距箱底：${st.distanceFloorMm} mm`,
        92,
        y + 122,
      );

      ctx.fillStyle = '#475569';
      ctx.font = `400 20px ${FONT_FAMILY}`;
      ctx.fillText(
        `本步重量：${st.stepWeightKg == null ? '未知' : `${st.stepWeightKg} kg`}   |   件号：${st.itemIds.slice(0, 6).join(', ')}${st.itemIds.length > 6 ? ' ...' : ''}`,
        92,
        y + 160,
      );

      if (st.warnings.length > 0) {
        ctx.fillStyle = '#b45309';
        ctx.font = `600 19px ${FONT_FAMILY}`;
        ctx.fillText(`注意事项：${st.warnings.join('；')}`, 92, y + 198);
      }

      y += cardH;
    }

    drawFooter(ctx, pageNo++, totalPages);
    pages.push(canvas);
  }

  // ========== 末页：未装清单与校验问题 ==========
  {
    const [canvas, ctx] = createPageCanvas();
    ctx.fillStyle = '#0f172a';
    ctx.font = `700 32px ${FONT_FAMILY}`;
    ctx.fillText('未装货物清单与校验明细', 64, 92);

    let y = 148;
    ctx.fillStyle = '#1e293b';
    ctx.font = `600 24px ${FONT_FAMILY}`;
    ctx.fillText(`一、未装货物清单（共 ${unplaced.reduce((s, u) => s + u.quantity, 0)} 件）`, 64, y);
    y += 38;

    if (unplaced.length === 0) {
      ctx.fillStyle = '#16803d';
      ctx.font = `500 22px ${FONT_FAMILY}`;
      ctx.fillText('✓ 订单内所有货物均已装入集装箱。', 80, y);
      y += 48;
    } else {
      for (const u of unplaced.slice(0, 14)) {
        ctx.fillStyle = u.priority === 'MUST' ? '#cf1322' : '#0f172a';
        ctx.font = `600 20px ${FONT_FAMILY}`;
        const tag = u.priority === 'MUST' ? '[必装未装] ' : '';
        y = drawWrappedText(
          ctx,
          `${tag}${u.itemCode} ${u.itemName} × ${u.quantity} 件 — ${u.reasonMessage || u.reasonCode}`,
          80,
          y,
          PAGE_W - 160,
          32,
        );
        y += 8;
      }
    }

    y += 28;
    ctx.fillStyle = '#1e293b';
    ctx.font = `600 24px ${FONT_FAMILY}`;
    ctx.fillText(`二、物理与业务约束校验明细（共 ${plan.issues.length} 项）`, 64, y);
    y += 38;

    if (plan.issues.length === 0) {
      ctx.fillStyle = '#16803d';
      ctx.font = `500 22px ${FONT_FAMILY}`;
      ctx.fillText('✓ 所有 E01–E14 物理与业务约束均校验通过。', 80, y);
    } else {
      for (const iss of plan.issues.slice(0, 14)) {
        ctx.fillStyle = iss.level === 'ERROR' ? '#cf1322' : '#b45309';
        ctx.font = `500 20px ${FONT_FAMILY}`;
        y = drawWrappedText(
          ctx,
          `[${iss.level}] ${iss.code}：${iss.message}`,
          80,
          y,
          PAGE_W - 160,
          32,
        );
        y += 6;
      }
    }

    drawFooter(ctx, pageNo++, totalPages);
    pages.push(canvas);
  }

  // 汇总写入 A4 PDF
  const doc = new jsPDF({ orientation: 'portrait', unit: 'mm', format: 'a4' });
  pages.forEach((canvas, idx) => {
    if (idx > 0) doc.addPage();
    const imgData = canvas.toDataURL('image/jpeg', 0.92);
    doc.addImage(imgData, 'JPEG', 0, 0, 210, 297);
  });
  doc.save(`packing-guide-${plan.planId}-box${plan.containerNo}.pdf`);
}
