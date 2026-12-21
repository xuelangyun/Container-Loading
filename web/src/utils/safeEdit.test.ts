import { describe, expect, it } from 'vitest';
import type { ContainerType, OrderItem, Placement, RuleConfig } from '../types';
import {
  trySafeAddUnplacedItem,
  trySafeMovePlacement,
  trySafeRemovePlacement,
  trySafeRotatePlacement,
  trySafeSlidePlacement,
  trySafeSwapPlacements,
} from './safeEdit';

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

const defaultRules: RuleConfig = {
  minSupportRatio: 0.75,
  toleranceMm: 1,
  requireCogInSupport: true,
  topPolicy: 'NO_CARGO_ABOVE',
  topMustBeRaised: false,
  strictWeightRequired: false,
  allowLiftInsideDoor: false,
  maxItemsPerStep: 12,
  cogLimit: { x: 0.1, y: 0.05 },
  clearanceMm: { rear: 0, left: 0, right: 0, top: 0, door: 0 },
};

const orderItems: OrderItem[] = [
  {
    code: 'SKU-A',
    name: '发电机A',
    lengthMm: 1000,
    widthMm: 700,
    heightMm: 800,
    quantity: 4,
    weightKg: 100,
    maxLoadKg: 500,
    value: null,
    levelTag: 'ANY',
    orientations: ['xyz', 'yxz'],
    priority: 'NORMAL',
    groupCode: 'A',
    unloadSeq: 0,
  },
  {
    code: 'SKU-B',
    name: '发电机B',
    lengthMm: 1000,
    widthMm: 700,
    heightMm: 800,
    quantity: 2,
    weightKg: 100,
    maxLoadKg: 500,
    value: null,
    levelTag: 'ANY',
    orientations: ['xyz', 'yxz'],
    priority: 'NORMAL',
    groupCode: 'B',
    unloadSeq: 0,
  },
];

function makeBox(overrides: Partial<Placement> & { id: string; itemCode: string }): Placement {
  return {
    itemNo: 1,
    x: 0,
    y: 6,
    z: 0,
    l: 1000,
    w: 700,
    h: 800,
    orient: 'xyz',
    weightKg: 100,
    maxLoadKg: 500,
    levelTag: 'ANY',
    priority: 'NORMAL',
    seq: 1,
    step: 1,
    ...overrides,
  };
}

describe('Safe Manual Edit Engine (strict physics guardrails)', () => {
  it('blocks overlapping move and allows valid move/slide', () => {
    const base: Placement[] = [
      makeBox({ id: 'SKU-A-01', itemCode: 'SKU-A', itemNo: 1, x: 0, y: 6, z: 0, seq: 1 }),
      makeBox({ id: 'SKU-B-01', itemCode: 'SKU-B', itemNo: 1, x: 0, y: 1200, z: 0, seq: 2 }),
    ];

    // 尝试将 SKU-B-01 拖进 SKU-A-01 内部（重叠碰撞）-> 必须阻止
    const blocked = trySafeMovePlacement(container40HQ, defaultRules, base, orderItems, 'SKU-B-01', 0, 200);
    expect(blocked.ok).toBe(false);
    expect(blocked.placements).toBe(base);

    // 一键往左贴靠 -> 应精确贴到 SKU-A-01 右边缘 y = 706
    const slid = trySafeSlidePlacement(container40HQ, defaultRules, base, orderItems, 'SKU-B-01', 'left');
    expect(slid.ok).toBe(true);
    expect(slid.selected?.y).toBe(706);
  });

  it('rotates 90° safely when space permits and blocks when colliding', () => {
    const spacious: Placement[] = [
      makeBox({ id: 'SKU-A-01', itemCode: 'SKU-A', itemNo: 1, x: 0, y: 6, z: 0, seq: 1 }),
    ];
    const rotated = trySafeRotatePlacement(container40HQ, defaultRules, spacious, orderItems, 'SKU-A-01');
    expect(rotated.ok).toBe(true);
    expect(rotated.selected?.orient).toBe('yxz');
    expect(rotated.selected?.l).toBe(700);
    expect(rotated.selected?.w).toBe(1000);

    // 右侧紧挨着另一件，原地旋转会增大宽(700->1000)发生重叠 -> 必须阻止
    const tight: Placement[] = [
      makeBox({ id: 'SKU-A-01', itemCode: 'SKU-A', itemNo: 1, x: 0, y: 6, z: 0, seq: 1 }),
      makeBox({ id: 'SKU-B-01', itemCode: 'SKU-B', itemNo: 1, x: 0, y: 706, z: 0, seq: 2 }),
    ];
    const blocked = trySafeRotatePlacement(container40HQ, defaultRules, tight, orderItems, 'SKU-A-01');
    expect(blocked.ok).toBe(false);
  });

  it('prevents removing a supporting lower box while allowing top box removal & adding unplaced box', () => {
    const stack: Placement[] = [
      makeBox({ id: 'SKU-A-01', itemCode: 'SKU-A', itemNo: 1, x: 0, y: 6, z: 0, seq: 1 }),
      makeBox({ id: 'SKU-A-02', itemCode: 'SKU-A', itemNo: 2, x: 0, y: 6, z: 800, seq: 2 }),
    ];

    // 不能移除底层被压件
    const remBottom = trySafeRemovePlacement(container40HQ, defaultRules, stack, orderItems, 'SKU-A-01');
    expect(remBottom.ok).toBe(false);

    // 可以移除顶层无压货件
    const remTop = trySafeRemovePlacement(container40HQ, defaultRules, stack, orderItems, 'SKU-A-02');
    expect(remTop.ok).toBe(true);
    expect(remTop.placements).toHaveLength(1);

    // 自动补装 1 件未装 SKU-B -> 应严格合法通过
    const added = trySafeAddUnplacedItem(container40HQ, defaultRules, remTop.placements, orderItems, 'SKU-B');
    expect(added.ok).toBe(true);
    expect(added.placements).toHaveLength(2);
    expect(added.report.valid).toBe(true);
  });

  it('swaps two compatible boxes safely', () => {
    const pair: Placement[] = [
      makeBox({ id: 'SKU-A-01', itemCode: 'SKU-A', itemNo: 1, x: 0, y: 6, z: 0, seq: 1 }),
      makeBox({ id: 'SKU-B-01', itemCode: 'SKU-B', itemNo: 1, x: 0, y: 706, z: 0, seq: 2 }),
    ];
    const swapped = trySafeSwapPlacements(container40HQ, defaultRules, pair, orderItems, 'SKU-A-01', 'SKU-B-01');
    expect(swapped.ok).toBe(true);
    const aAfter = swapped.placements.find((p) => p.id === 'SKU-A-01');
    const bAfter = swapped.placements.find((p) => p.id === 'SKU-B-01');
    expect(aAfter?.y).toBe(706);
    expect(bAfter?.y).toBe(6);
  });
});
