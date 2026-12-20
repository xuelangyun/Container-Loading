import { jsPDF } from 'jspdf';
import type { Plan, StepInfo } from '../types';

/** 导出装箱指导单 PDF（含 3D 截图与关键统计） */
export function exportPlanPdf(plan: Plan, steps: StepInfo[], screenshotDataUrl?: string): void {
  const doc = new jsPDF({ orientation: 'portrait', unit: 'mm', format: 'a4' });
  doc.setFontSize(14);
  doc.text(`Container Packing Sheet v2.0 - Box #${plan.containerNo}`, 14, 16);

  doc.setFontSize(10);
  doc.text(
    `Container: ${plan.container.name} (${plan.container.lengthMm}x${plan.container.widthMm}x${plan.container.heightMm} mm)`,
    14,
    24,
  );
  doc.text(
    `Utilization: ${(plan.summary.utilization * 100).toFixed(2)}% | Placed: ${plan.summary.placedCount} | Steps: ${plan.summary.stepCount} | Weight: ${plan.summary.totalWeightKg.toFixed(1)} kg`,
    14,
    30,
  );

  let y = 38;
  if (screenshotDataUrl) {
    try {
      doc.addImage(screenshotDataUrl, 'PNG', 14, y, 182, 95);
      y += 102;
    } catch {
      // ignore image error
    }
  }

  doc.setFontSize(11);
  doc.text('Loading Steps Summary:', 14, y);
  y += 6;
  doc.setFontSize(9);
  for (const st of steps.slice(0, 45)) {
    if (y > 280) {
      doc.addPage();
      y = 16;
    }
    const line = `Step ${st.step}/${st.totalSteps}: ${st.itemCode} x${st.quantity} (${st.orient}) | Door:${st.distanceDoorMm}mm Left:${st.distanceLeftMm}mm Floor:${st.distanceFloorMm}mm`;
    doc.text(line, 14, y);
    y += 5;
  }
  doc.save(`packing-plan-${plan.planId}-box${plan.containerNo}.pdf`);
}
