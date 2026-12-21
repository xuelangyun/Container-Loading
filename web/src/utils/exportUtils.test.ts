import { jsPDF } from 'jspdf';
import { describe, expect, it, vi } from 'vitest';
import type { Plan } from '../types';
import { buildPlanDxfString } from './exportDxf';
import {
  A4_LANDSCAPE_H_MM,
  A4_LANDSCAPE_W_MM,
  computeA4LandscapeFitRect,
  exportPlanarPdf,
  wrapTextLines,
} from './exportPdf';
import { resolveVideoBgColor, startCanvasVideoRecording } from './recordVideo';

function makeSamplePlan(): Plan {
  return {
    planId: 101,
    setId: 11,
    containerNo: 1,
    container: {
      id: 1,
      name: '20GP',
      lengthMm: 5898,
      widthMm: 2352,
      heightMm: 2393,
      doorWidthMm: 2340,
      doorHeightMm: 2280,
      maxWeightKg: 28000,
      loadingMode: 'DOOR',
      builtin: true,
    },
    rules: {
      minSupportRatio: 0.75,
      toleranceMm: 1,
      requireCogInSupport: true,
      topPolicy: 'NO_CARGO_ABOVE',
      topMustBeRaised: false,
      strictWeightRequired: false,
      maxItemsPerStep: 12,
      cogLimit: { x: 0.1, y: 0.05 },
      clearanceMm: { rear: 0, left: 0, right: 0, top: 0, door: 0 },
    },
    placements: [
      {
        id: 'A-01',
        itemCode: 'A',
        itemNo: 1,
        x: 0,
        y: 6,
        z: 0,
        l: 1000,
        w: 800,
        h: 600,
        orient: 'xyz',
        weightKg: 50,
        maxLoadKg: 200,
        levelTag: 'BOTTOM',
        priority: 'MUST',
        seq: 1,
        step: 1,
      },
    ],
    issues: [],
    summary: {
      utilization: 0.12,
      placedCount: 1,
      stepCount: 1,
      totalWeightKg: 50,
      weightUtilization: 0.002,
      cog: { x: 500, y: 406, z: 300 },
      errorCount: 0,
      warningCount: 0,
      fullyVerified: true,
    },
  };
}

describe('Export utilities (DXF / PDF / Video)', () => {
  it('exportDxf defines LTYPE CONTINUOUS table before LAYER table inside TABLES section', () => {
    const dxf = buildPlanDxfString(makeSamplePlan());
    const lines = dxf.split('\r\n');

    const tablesIdx = lines.indexOf('TABLES');
    const ltypeIdx = lines.indexOf('LTYPE');
    const continuousIdx = lines.indexOf('CONTINUOUS');
    const layerIdx = lines.indexOf('LAYER');
    const entitiesIdx = lines.indexOf('ENTITIES');

    expect(tablesIdx).toBeGreaterThan(-1);
    expect(ltypeIdx).toBeGreaterThan(tablesIdx);
    expect(continuousIdx).toBeGreaterThan(ltypeIdx);
    expect(layerIdx).toBeGreaterThan(continuousIdx);
    expect(entitiesIdx).toBeGreaterThan(layerIdx);
    expect(dxf).toContain('0\r\nLTYPE\r\n2\r\nCONTINUOUS\r\n70\r\n0\r\n3\r\nSolid line\r\n72\r\n65\r\n73\r\n0\r\n40\r\n0.0\r\n0\r\nENDTAB');
    expect(dxf.trimEnd().endsWith('EOF')).toBe(true);
  });

  it('exportPdf wrapTextLines wraps long text and preserves explicit newlines', () => {
    // Each character measured as 10px wide
    const measure = (s: string) => s.length * 10;
    const wrapped = wrapTextLines('超长订单名称ABCDEFGHIJKLMNO', 80, measure);
    expect(wrapped).toEqual(['超长订单名称AB', 'CDEFGHIJ', 'KLMNO']);

    const multiPara = wrapTextLines('第一行\n第二行很长需要折行', 60, measure);
    expect(multiPara).toEqual(['第一行', '第二行很长需', '要折行']);
  });

  it('computeA4LandscapeFitRect preserves aspect ratio, centers inside A4 landscape, and clamps pixelRatio', () => {
    // 3-layer 40HQ + right legend (~1294 x 1212) -> height-constrained inside 281 x 194 mm
    const fitTall = computeA4LandscapeFitRect(1294, 1212, 8);
    expect(fitTall.heightMm).toBeCloseTo(A4_LANDSCAPE_H_MM - 16, 4);
    expect(fitTall.widthMm / fitTall.heightMm).toBeCloseTo(1294 / 1212, 4);
    expect(fitTall.xMm).toBeCloseTo((A4_LANDSCAPE_W_MM - fitTall.widthMm) / 2, 4);
    expect(fitTall.yMm).toBeCloseTo(8, 4);
    expect(fitTall.pixelRatio).toBeGreaterThanOrEqual(2);
    expect(Math.max(1294, 1212) * fitTall.pixelRatio).toBeLessThanOrEqual(4096.5);

    // Very wide multi-layer layout (3200 x 900) -> width-constrained inside 281 x 194 mm
    const fitWide = computeA4LandscapeFitRect(3200, 900, 8);
    expect(fitWide.widthMm).toBeCloseTo(A4_LANDSCAPE_W_MM - 16, 4);
    expect(fitWide.widthMm / fitWide.heightMm).toBeCloseTo(3200 / 900, 4);
    expect(fitWide.yMm).toBeCloseTo((A4_LANDSCAPE_H_MM - fitWide.heightMm) / 2, 4);
    expect(3200 * fitWide.pixelRatio).toBeLessThanOrEqual(4096.5);
  });

  it('exportPlanarPdf generates a real A4 landscape PDF with vector frame and embedded PNG', async () => {
    const fakePng =
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
    const rasterizeSvg = vi.fn(
      async (_svg: string, _w: number, _h: number, _ratio: number) => fakePng,
    );

    let savedFilename = '';
    let pdfOutput = '';
    let pageW = 0;
    let pageH = 0;

    const fit = await exportPlanarPdf({
      svg: '<svg xmlns="http://www.w3.org/2000/svg" width="1294" height="1212"></svg>',
      width: 1294,
      height: 1212,
      filename: 'planar-layout-plan-101-box1.pdf',
      rasterizeSvg,
      saveDoc: (doc: jsPDF, filename: string) => {
        savedFilename = filename;
        pageW = doc.internal.pageSize.getWidth();
        pageH = doc.internal.pageSize.getHeight();
        pdfOutput = doc.output('datauristring');
      },
    });

    expect(rasterizeSvg).toHaveBeenCalledTimes(1);
    expect(rasterizeSvg.mock.calls[0]?.[3]).toBe(fit.pixelRatio);
    expect(savedFilename).toBe('planar-layout-plan-101-box1.pdf');
    // 标准 A4 横向页面尺寸 (297 × 210 mm)
    expect(pageW).toBeCloseTo(A4_LANDSCAPE_W_MM, 1);
    expect(pageH).toBeCloseTo(A4_LANDSCAPE_H_MM, 1);
    expect(pdfOutput.startsWith('data:application/pdf;')).toBe(true);
    expect(pdfOutput.length).toBeGreaterThan(500);
  });

  it('recordVideo resolves dark/light background colors and releases stream tracks on error', () => {
    expect(resolveVideoBgColor('dark')).toBe('#111827');
    expect(resolveVideoBgColor('light')).toBe('#eef2f6');
    expect(resolveVideoBgColor('dark', '#000000')).toBe('#000000');

    const trackStop = vi.fn();
    const fillStyles: string[] = [];
    const fillTextCalls: unknown[][] = [];
    const mockCtx = {
      set fillStyle(v: string) {
        fillStyles.push(v);
      },
      fillRect: vi.fn(),
      drawImage: vi.fn(),
      font: '',
      textBaseline: 'alphabetic',
      fillText: (...args: unknown[]) => fillTextCalls.push(args),
    };
    const mockStream = {
      getTracks: () => [{ stop: trackStop }],
    } as unknown as MediaStream;
    const mockCompCanvas = {
      width: 0,
      height: 0,
      getContext: () => mockCtx,
      captureStream: () => mockStream,
    } as unknown as HTMLCanvasElement;

    const holder: {
      recorder: {
        state: string;
        start: () => void;
        stop: () => void;
        onerror?: () => void;
        onstop?: () => void;
      } | null;
    } = { recorder: null };

    class MockMediaRecorder {
      public state = 'inactive';
      public ondataavailable?: (ev: { data: Blob }) => void;
      public onstop?: () => void;
      public onerror?: () => void;
      public static isTypeSupported(mime: string) {
        return mime === 'video/webm';
      }
      constructor() {
        holder.recorder = this;
      }
      public start() {
        this.state = 'recording';
      }
      public stop() {
        this.state = 'inactive';
        this.onstop?.();
      }
    }

    const origWindow = globalThis.window;
    const origDocument = globalThis.document;
    const origMediaRecorder = globalThis.MediaRecorder;
    const origRaf = globalThis.requestAnimationFrame;
    const origCancelRaf = globalThis.cancelAnimationFrame;

    const cancelRafSpy = vi.fn();
    try {
      (globalThis as unknown as Record<string, unknown>).window = { setTimeout: globalThis.setTimeout };
      (globalThis as unknown as Record<string, unknown>).document = {
        createElement: () => mockCompCanvas,
      };
      (globalThis as unknown as Record<string, unknown>).MediaRecorder = MockMediaRecorder;
      (globalThis as unknown as Record<string, unknown>).requestAnimationFrame = () => 99;
      (globalThis as unknown as Record<string, unknown>).cancelAnimationFrame = cancelRafSpy;

      const onStop = vi.fn();
      const handle = startCanvasVideoRecording({
        sourceCanvas: { width: 800, height: 600 } as HTMLCanvasElement,
        getOverlayText: () => '第 1 / 5 步 · 测试字幕',
        filename: 'test.webm',
        theme: 'dark',
        onStop,
      });

      expect('stop' in handle).toBe(true);
      expect(fillStyles[0]).toBe('#111827');
      expect(fillTextCalls[0]?.[3]).toBe(1280 - 48);

      // Simulate recorder error -> must release stream tracks, cancel RAF, and notify once
      holder.recorder?.onerror?.();
      expect(trackStop).toHaveBeenCalledTimes(1);
      expect(cancelRafSpy).toHaveBeenCalledWith(99);
      expect(onStop).toHaveBeenCalledTimes(1);
      expect(onStop).toHaveBeenCalledWith('视频录制过程中发生异常');

      // Subsequent onstop should not double-notify or double-stop tracks
      holder.recorder?.onstop?.();
      expect(trackStop).toHaveBeenCalledTimes(1);
      expect(onStop).toHaveBeenCalledTimes(1);
    } finally {
      (globalThis as unknown as Record<string, unknown>).window = origWindow;
      (globalThis as unknown as Record<string, unknown>).document = origDocument;
      (globalThis as unknown as Record<string, unknown>).MediaRecorder = origMediaRecorder;
      (globalThis as unknown as Record<string, unknown>).requestAnimationFrame = origRaf;
      (globalThis as unknown as Record<string, unknown>).cancelAnimationFrame = origCancelRaf;
    }
  });
});
