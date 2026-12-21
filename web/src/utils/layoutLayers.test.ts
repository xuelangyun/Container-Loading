import { describe, expect, it } from 'vitest';
import type { ContainerType, OrderItem, Placement } from '../types';
import {
  buildPlanarExportSvg,
  buildPlanarLegend,
  computeLogicalLayers,
  projectPlacementToPlanarRect,
  selectRepresentativePlacementIds,
} from './layoutLayers';

const container40HQ: ContainerType = {
  id: 3,
  name: '40HQ',
  lengthMm: 12032,
  widthMm: 2352,
  heightMm: 2698,
  doorWidthMm: 2340,
  doorHeightMm: 2585,
  maxWeightKg: 26000,
  loadingMode: 'DOOR',
  builtin: true,
};

function makePlacement(overrides: Partial<Placement> & { id: string; itemCode: string }): Placement {
  return {
    itemNo: 1,
    x: 0,
    y: 0,
    z: 0,
    l: 920,
    w: 660,
    h: 820,
    orient: 'xyz',
    weightKg: null,
    maxLoadKg: null,
    levelTag: 'ANY',
    priority: 'NORMAL',
    seq: 1,
    step: 1,
    ...overrides,
  };
}

describe('Logical Layers & 2D Planar Drawing Utilities (v2.5 §16A)', () => {
  it('assigns different-height boxes to the same logical layerNo based on support chain (REAL-TEST-012)', () => {
    const placements: Placement[] = [
      // Column A: height 820mm -> z=0 (L1), z=820 (L2), z=1640 (L3)
      makePlacement({ id: 'A-01', itemCode: 'A', itemNo: 1, x: 0, y: 0, z: 0, l: 920, w: 660, h: 820, seq: 1 }),
      makePlacement({ id: 'A-02', itemCode: 'A', itemNo: 2, x: 0, y: 0, z: 820, l: 920, w: 660, h: 820, seq: 2 }),
      makePlacement({ id: 'A-03', itemCode: 'A', itemNo: 3, x: 0, y: 0, z: 1640, l: 920, w: 660, h: 820, seq: 3 }),
      // Column B: height 695mm -> z=0 (L1), z=695 (L2), z=1390 (L3)
      makePlacement({ id: 'B-01', itemCode: 'B', itemNo: 1, x: 0, y: 660, z: 0, l: 570, w: 540, h: 695, seq: 4 }),
      makePlacement({ id: 'B-02', itemCode: 'B', itemNo: 2, x: 0, y: 660, z: 695, l: 570, w: 540, h: 695, seq: 5 }),
      makePlacement({ id: 'B-03', itemCode: 'B', itemNo: 3, x: 0, y: 660, z: 1390, l: 570, w: 540, h: 695, seq: 6 }),
    ];

    const { layerById, layers } = computeLogicalLayers(placements, 1);
    expect(layers).toHaveLength(3);
    expect(layerById.get('A-01')).toBe(1);
    expect(layerById.get('B-01')).toBe(1);
    expect(layerById.get('A-02')).toBe(2);
    expect(layerById.get('B-02')).toBe(2);
    expect(layerById.get('A-03')).toBe(3);
    expect(layerById.get('B-03')).toBe(3);
    expect(layers[1].minZ).toBe(695);
    expect(layers[1].maxZ).toBe(820);
  });

  it('projects placement coordinates strictly to scale without re-swapping l/w by orient (REAL-TEST-017)', () => {
    const p = makePlacement({
      id: 'C-01',
      itemCode: 'C',
      x: 1000,
      y: 200,
      z: 0,
      l: 660, // already rotated by yxz
      w: 920,
      h: 820,
      orient: 'yxz',
    });
    // drawingWidth = 235.2 -> scale = 0.1 px/mm
    const rect = projectPlacementToPlanarRect(p, container40HQ, 235.2, 10, 20);
    expect(rect.x).toBeCloseTo(10 + 20, 4);
    expect(rect.y).toBeCloseTo(20 + 100, 4);
    expect(rect.width).toBeCloseTo(92, 4);
    expect(rect.height).toBeCloseTo(66, 4);
  });

  it('computes legend and highlights +1 over-packed and -13 under-packed diffs (REAL-TEST-019 / REAL-TEST-020)', () => {
    const orderItems: OrderItem[] = [
      {
        code: 'SKU-1',
        name: 'KDE9800Enid',
        lengthMm: 920,
        widthMm: 660,
        heightMm: 820,
        quantity: 2,
        weightKg: null,
        maxLoadKg: null,
        value: null,
        levelTag: 'ANY',
        orientations: ['xyz', 'yxz'],
        priority: 'NORMAL',
        groupCode: '1',
        unloadSeq: 0,
      },
      {
        code: 'SKU-6',
        name: 'KDE18VT',
        lengthMm: 1260,
        widthMm: 710,
        heightMm: 885,
        quantity: 14,
        weightKg: null,
        maxLoadKg: null,
        value: null,
        levelTag: 'ANY',
        orientations: ['xyz', 'yxz'],
        priority: 'NORMAL',
        groupCode: '6',
        unloadSeq: 0,
      },
    ];

    const placements: Placement[] = [
      makePlacement({ id: 'SKU-1-01', itemCode: 'SKU-1', itemNo: 1, seq: 1 }),
      makePlacement({ id: 'SKU-1-02', itemCode: 'SKU-1', itemNo: 2, seq: 2 }),
      makePlacement({ id: 'SKU-1-03', itemCode: 'SKU-1', itemNo: 3, seq: 3 }), // +1
      makePlacement({ id: 'SKU-6-01', itemCode: 'SKU-6', itemNo: 1, seq: 4 }), // -13
    ];

    const { legend } = buildPlanarLegend(placements, orderItems);
    const l1 = legend.find((l) => l.itemCode === 'SKU-1');
    const l6 = legend.find((l) => l.itemCode === 'SKU-6');
    expect(l1?.placedQty).toBe(3);
    expect(l1?.diff).toBe(1);
    expect(l6?.placedQty).toBe(1);
    expect(l6?.diff).toBe(-13);
  });

  it('exports planar SVG with the legend & quantity reconciliation table placed on the right side', () => {
    const orderItems: OrderItem[] = [
      {
        code: '445-ODG9Xi',
        name: 'KDE9800Enid & Co',
        lengthMm: 920,
        widthMm: 660,
        heightMm: 820,
        quantity: 2,
        weightKg: null,
        maxLoadKg: null,
        value: null,
        levelTag: 'ANY',
        orientations: ['xyz', 'yxz'],
        priority: 'NORMAL',
        groupCode: '1',
        unloadSeq: 0,
      },
      {
        code: '445-SDG15X-1',
        name: 'KDE18VT',
        lengthMm: 1260,
        widthMm: 710,
        heightMm: 885,
        quantity: 14,
        weightKg: null,
        maxLoadKg: null,
        value: null,
        levelTag: 'ANY',
        orientations: ['xyz', 'yxz'],
        priority: 'NORMAL',
        groupCode: '6',
        unloadSeq: 0,
      },
    ];

    const placements: Placement[] = [
      makePlacement({ id: '445-ODG9Xi-01', itemCode: '445-ODG9Xi', itemNo: 1, z: 0, seq: 1 }),
      makePlacement({ id: '445-ODG9Xi-02', itemCode: '445-ODG9Xi', itemNo: 2, z: 820, seq: 2 }),
      makePlacement({ id: '445-ODG9Xi-03', itemCode: '445-ODG9Xi', itemNo: 3, z: 1640, seq: 3 }),
      makePlacement({ id: '445-SDG15X-1-01', itemCode: '445-SDG15X-1', itemNo: 1, x: 1000, y: 0, z: 0, l: 1260, w: 710, h: 885, seq: 4 }),
    ];

    const { layers } = computeLogicalLayers(placements, 1);
    const { legend, displayNoByCode } = buildPlanarLegend(placements, orderItems);
    const { svg, width, height } = buildPlanarExportSvg({
      title: 'REAL-001 <测试> · 40HQ',
      container: container40HQ,
      layers,
      legend,
      displayNoByCode,
      totalPlaced: placements.length,
      totalLayerCount: layers.length,
      bwMode: false,
      showNumbers: true,
      showDims: true,
      baseWidthPx: 210,
    });

    // 右侧图例组应位于全部图层右侧
    const legendMatch = svg.match(/id="planar-legend-panel" transform="translate\((\d+),\s*(\d+)\)"/);
    expect(legendMatch).not.toBeNull();
    const legendX = Number(legendMatch![1]);
    expect(legendX).toBeGreaterThan(layers.length * 210);
    expect(width).toBeGreaterThan(legendX + 400);
    expect(height).toBeGreaterThan(300);

    // 验证同款同朝向仅选 1 个代表件进行贴边尺寸标注（445-ODG9Xi 3件同朝向只标第1层1件）
    const repIds = selectRepresentativePlacementIds(layers);
    expect(repIds.size).toBe(2);
    expect(repIds.has('445-ODG9Xi-01')).toBe(true);
    expect(repIds.has('445-ODG9Xi-02')).toBe(false);
    expect(repIds.has('445-SDG15X-1-01')).toBe(true);

    // 验证型号、XML 转义、代表件贴边标注(H:820/H:885各只出现1次)、图例摆法与数量差异红字高亮
    expect(svg).toContain('REAL-001 &lt;测试&gt; · 40HQ');
    expect(svg).toContain('KDE9800Enid &amp; Co');
    expect(svg).toContain('型号图例与数量核对（2 种）');
    expect(svg).toContain('445-ODG9Xi');
    expect(svg).toContain('445-SDG15X-1');
    expect(svg).toContain('横660×纵920×高820');
    expect(svg).toContain('横710×纵1260×高885');
    expect(svg.match(/>H:820</g)?.length).toBe(1);
    expect(svg.match(/>H:885</g)?.length).toBe(1);
    expect(svg).toContain('fill="#cf1322">+1<');
    expect(svg).toContain('fill="#cf1322">-13<');
    expect(svg).toContain('合计（逻辑 3 层）');
  });
});
