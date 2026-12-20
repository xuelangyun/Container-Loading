import { describe, expect, it } from 'vitest';
import type { Placement } from '../types';
import { buildPlanDxfString } from '../utils/exportDxf';
import {
  buildMotionEnvelope,
  createLoadingPath,
  easeInOutCubic,
  easeOutCubic,
  hasMotionConflict,
  intersects,
  sampleTrackPosition,
  scheduleMotionBatches,
} from './motion';

function makePlacement(overrides: Partial<Placement> & { id: string; seq: number }): Placement {
  return {
    itemCode: 'A',
    itemNo: overrides.seq,
    x: 0,
    y: 0,
    z: 0,
    l: 1000,
    w: 1000,
    h: 500,
    orient: 'xyz',
    weightKg: 50,
    maxLoadKg: 200,
    levelTag: 'BOTTOM',
    priority: 'MUST',
    step: 1,
    ...overrides,
  };
}

describe('v2.3 Motion Path & Anti-Penetration Scheduler', () => {
  it('computes standard loading path with startX = L + max(l, 300)', () => {
    const ground = createLoadingPath(3000, { x: 0, y: 0, z: 0, l: 1000 });
    expect(ground.start).toEqual({ x: 4000, y: 0, z: 0 });
    expect(ground.needsLift).toBe(false);
    expect(ground.slideDistanceMm).toBe(4000);

    const upper = createLoadingPath(3000, { x: 0, y: 0, z: 500, l: 200 });
    expect(upper.start).toEqual({ x: 3300, y: 0, z: 0 });
    expect(upper.lifted).toEqual({ x: 3300, y: 0, z: 500 });
    expect(upper.needsLift).toBe(true);
  });

  it('easing functions stay within [0, 1] with zero overshoot', () => {
    for (let i = 0; i <= 20; i++) {
      const t = i / 20;
      const a = easeInOutCubic(t);
      const b = easeOutCubic(t);
      expect(a).toBeGreaterThanOrEqual(0);
      expect(a).toBeLessThanOrEqual(1);
      expect(b).toBeGreaterThanOrEqual(0);
      expect(b).toBeLessThanOrEqual(1);
    }
    expect(easeOutCubic(1)).toBe(1);
    expect(easeInOutCubic(1)).toBe(1);
  });

  it('allows parallel batches for non-overlapping Y channels and forces serial for same channel', () => {
    // 附录 C 标准 6 件测试数据的底层 4 件：
    // A-01(0,0,0) 与 A-02(0,1000,0) 不同通道可并行 -> Batch 0
    // A-03(1000,0,0) 与 A-01 同通道必串行；A-04(1000,1000,0) 与 A-03 不同通道可并行 -> Batch 1
    const items: Placement[] = [
      makePlacement({ id: 'A-01', seq: 1, x: 0, y: 0, z: 0 }),
      makePlacement({ id: 'A-02', seq: 2, x: 0, y: 1000, z: 0 }),
      makePlacement({ id: 'A-03', seq: 3, x: 1000, y: 0, z: 0 }),
      makePlacement({ id: 'A-04', seq: 4, x: 1000, y: 1000, z: 0 }),
    ];

    const res = scheduleMotionBatches(items, 3000);
    expect(res.batchCount).toBe(2);
    expect(res.tracks[0].batchIndex).toBe(0);
    expect(res.tracks[1].batchIndex).toBe(0);
    expect(res.tracks[2].batchIndex).toBe(1);
    expect(res.tracks[3].batchIndex).toBe(1);

    // 批次 1 必须在批次 0 全部完成后再启动
    const batch0End = Math.max(res.tracks[0].endTimeMs, res.tracks[1].endTimeMs);
    expect(res.tracks[2].startTimeMs).toBeGreaterThanOrEqual(batch0End);

    // 批次内启动与到位均满足单调性
    expect(res.tracks[1].startTimeMs).toBeGreaterThan(res.tracks[0].startTimeMs);
    expect(res.tracks[1].arrivalTimeMs).toBeGreaterThanOrEqual(res.tracks[0].arrivalTimeMs);
  });

  it('detects motion envelope conflicts for same-channel items', () => {
    const e1 = buildMotionEnvelope(3000, makePlacement({ id: 'A-01', seq: 1, x: 0, y: 0, z: 0 }));
    const e2 = buildMotionEnvelope(3000, makePlacement({ id: 'A-02', seq: 2, x: 0, y: 1000, z: 0 }));
    const e3 = buildMotionEnvelope(3000, makePlacement({ id: 'A-03', seq: 3, x: 1000, y: 0, z: 0 }));

    expect(hasMotionConflict(e1, e2)).toBe(false); // 仅面接触 (y=1000) 不算重叠
    expect(hasMotionConflict(e1, e3)).toBe(true);
  });

  it('samples upper-layer cargo through APPEARING -> LIFTING -> SLIDING -> CONFIRMING -> DONE', () => {
    const upper = makePlacement({ id: 'B-01', seq: 1, x: 0, y: 0, z: 500, levelTag: 'TOP' });
    const { tracks } = scheduleMotionBatches([upper], 3000);
    const tr = tracks[0];

    expect(sampleTrackPosition(tr, -1).phase).toBe('WAITING');
    expect(sampleTrackPosition(tr, 20).phase).toBe('APPEARING');

    const lifting = sampleTrackPosition(tr, tr.appearDurationMs + tr.liftDurationMs / 2);
    expect(lifting.phase).toBe('LIFTING');
    expect(lifting.x).toBe(4000);
    expect(lifting.z).toBeGreaterThan(0);
    expect(lifting.z).toBeLessThan(500);

    const sliding = sampleTrackPosition(tr, tr.appearDurationMs + tr.liftDurationMs + tr.slideDurationMs / 2);
    expect(sliding.phase).toBe('SLIDING');
    expect(sliding.z).toBe(500);
    expect(sliding.x).toBeLessThan(4000);
    expect(sliding.x).toBeGreaterThan(0);

    const confirming = sampleTrackPosition(tr, tr.arrivalTimeMs + 10);
    expect(confirming.phase).toBe('CONFIRMING');
    expect(confirming.arrived).toBe(true);

    const done = sampleTrackPosition(tr, tr.endTimeMs + 10);
    expect(done.phase).toBe('DONE');
    expect(done.x).toBe(0);
    expect(done.y).toBe(0);
    expect(done.z).toBe(500);
  });

  it('passes §31.5 continuous 50ms discrete sampling collision check with zero penetration', () => {
    const step1: Placement[] = [
      makePlacement({ id: 'A-01', seq: 1, x: 0, y: 0, z: 0 }),
      makePlacement({ id: 'A-02', seq: 2, x: 0, y: 1000, z: 0 }),
      makePlacement({ id: 'A-03', seq: 3, x: 1000, y: 0, z: 0 }),
      makePlacement({ id: 'A-04', seq: 4, x: 1000, y: 1000, z: 0 }),
    ];
    const step2: Placement[] = [
      makePlacement({ id: 'B-01', seq: 5, x: 0, y: 0, z: 500, levelTag: 'TOP', step: 2 }),
      makePlacement({ id: 'B-02', seq: 6, x: 0, y: 1000, z: 500, levelTag: 'TOP', step: 2 }),
    ];

    const checkNoOverlap = (boxes: { minX: number; minY: number; minZ: number; maxX: number; maxY: number; maxZ: number }[]) => {
      for (let i = 0; i < boxes.length; i++) {
        for (let j = i + 1; j < boxes.length; j++) {
          expect(intersects(boxes[i], boxes[j])).toBe(false);
        }
      }
    };

    const r1 = scheduleMotionBatches(step1, 3000);
    for (let t = 0; t <= r1.totalDurationMs + 50; t += 50) {
      const activeBoxes = r1.tracks
        .map((tr) => ({ tr, s: sampleTrackPosition(tr, t) }))
        .filter(({ s }) => s.phase !== 'WAITING')
        .map(({ tr, s }) => ({
          minX: s.x,
          minY: s.y,
          minZ: s.z,
          maxX: s.x + tr.placement.l,
          maxY: s.y + tr.placement.w,
          maxZ: s.z + tr.placement.h,
        }));
      checkNoOverlap(activeBoxes);
    }

    const r2 = scheduleMotionBatches(step2, 3000);
    const fixedStep1 = step1.map((p) => ({
      minX: p.x,
      minY: p.y,
      minZ: p.z,
      maxX: p.x + p.l,
      maxY: p.y + p.w,
      maxZ: p.z + p.h,
    }));
    for (let t = 0; t <= r2.totalDurationMs + 50; t += 50) {
      const movingBoxes = r2.tracks
        .map((tr) => ({ tr, s: sampleTrackPosition(tr, t) }))
        .filter(({ s }) => s.phase !== 'WAITING')
        .map(({ tr, s }) => ({
          minX: s.x,
          minY: s.y,
          minZ: s.z,
          maxX: s.x + tr.placement.l,
          maxY: s.y + tr.placement.w,
          maxZ: s.z + tr.placement.h,
        }));
      checkNoOverlap([...fixedStep1, ...movingBoxes]);
    }
  });

  it('exports valid AutoCAD ASCII DXF with 3D model and 2D orthographic views', () => {
    const p = makePlacement({ id: 'A-01', seq: 1, x: 0, y: 0, z: 0 });
    const dxf = buildPlanDxfString({
      planId: 1,
      setId: 1,
      containerNo: 1,
      container: {
        id: 1,
        name: '20ft Standard',
        lengthMm: 5898,
        widthMm: 2352,
        heightMm: 2393,
        doorWidthMm: 2340,
        doorHeightMm: 2280,
        maxWeightKg: 28000,
        loadingMode: 'REAR_DOOR',
        builtin: true,
      },
      rules: {
        minSupportRatio: 0.8,
        toleranceMm: 1,
        requireCogInSupport: true,
        topPolicy: 'NO_OVERHANG',
        topMustBeRaised: false,
        strictWeightRequired: false,
        maxItemsPerStep: 12,
        cogLimit: { x: 0.1, y: 0.05 },
        clearanceMm: { rear: 0, left: 0, right: 0, top: 0, door: 0 },
      },
      placements: [p],
      issues: [],
      summary: {
        placedCount: 1,
        utilization: 0.02,
        totalWeightKg: 50,
        weightUtilization: 0.002,
        stepCount: 1,
        cog: { x: 500, y: 500, z: 250 },
        errorCount: 0,
        warningCount: 0,
        fullyVerified: true,
      },
    });
    expect(dxf).toContain('$ACADVER');
    expect(dxf).toContain('CARGO_3D');
    expect(dxf).toContain('VIEW_2D_TOP');
    expect(dxf).toContain('3DFACE');
    expect(dxf).toContain('A-01 S1');
    expect(dxf.trim().endsWith('EOF')).toBe(true);
  });
});
