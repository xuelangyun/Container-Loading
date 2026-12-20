import type { ItemMotionPhase, Placement } from '../types';

/** 附录 B 动画默认参数 */
export const ANIM_DEFAULTS = {
  entryOffsetMinMm: 300,
  appearDurationMs: 80,
  liftDurationMs: 400,
  slideSpeedMmSec: 2000,
  minSlideDurationMs: 600,
  maxSlideDurationMs: 1500,
  arrivalHighlightMs: 80,
  staggerMs: 80,
  batchGapMs: 80,
  stepGapMs: 150,
  maxParallelItems: 6,
} as const;

export interface MotionPoint {
  x: number;
  y: number;
  z: number;
}

export interface LoadingPath {
  start: MotionPoint;
  lifted: MotionPoint;
  target: MotionPoint;
  needsLift: boolean;
  liftDistanceMm: number;
  slideDistanceMm: number;
}

export interface AABB {
  minX: number;
  minY: number;
  minZ: number;
  maxX: number;
  maxY: number;
  maxZ: number;
}

export interface MotionEnvelope {
  itemId: string;
  volumes: readonly AABB[];
}

export interface ScheduledTrack {
  placement: Placement;
  path: LoadingPath;
  batchIndex: number;
  startTimeMs: number;
  appearDurationMs: number;
  liftDurationMs: number;
  slideDurationMs: number;
  confirmDurationMs: number;
  arrivalTimeMs: number;
  endTimeMs: number;
}

export interface SampledTrack {
  x: number;
  y: number;
  z: number;
  phase: ItemMotionPhase;
  arrived: boolean;
}

export function clamp(v: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, v));
}

export function lerp(start: number, end: number, t: number): number {
  return start + (end - start) * t;
}

/** §18.8 垂直抬升缓动：三次方平滑加减速，无超调 */
export function easeInOutCubic(t: number): number {
  const p = clamp(t, 0, 1);
  return p < 0.5 ? 4 * p * p * p : 1 - Math.pow(-2 * p + 2, 3) / 2;
}

/** §18.8 水平滑入缓动：三次方减速，到达终点不越过目标位置 */
export function easeOutCubic(t: number): number {
  const p = clamp(t, 0, 1);
  return 1 - Math.pow(1 - p, 3);
}

/** §18.5 生成单件货物标准装入路径（门外准备 -> 门外抬升 -> 沿 -X 水平滑入） */
export function createLoadingPath(
  containerLengthMm: number,
  placement: Pick<Placement, 'x' | 'y' | 'z' | 'l'>,
): LoadingPath {
  const startX = containerLengthMm + Math.max(placement.l, ANIM_DEFAULTS.entryOffsetMinMm);
  return {
    start: { x: startX, y: placement.y, z: 0 },
    lifted: { x: startX, y: placement.y, z: placement.z },
    target: { x: placement.x, y: placement.y, z: placement.z },
    needsLift: placement.z > 0,
    liftDistanceMm: placement.z,
    slideDistanceMm: Math.max(0, startX - placement.x),
  };
}

/** §19.5 正体积相交检测（面/边/角接触不算重叠） */
export function intersects(a: AABB, b: AABB): boolean {
  return (
    a.minX < b.maxX &&
    a.maxX > b.minX &&
    a.minY < b.maxY &&
    a.maxY > b.minY &&
    a.minZ < b.maxZ &&
    a.maxZ > b.minZ
  );
}

/** §19.4 计算货物完整运动扫掠体集合（垂直抬升扫掠体 ∪ 水平滑入扫掠体） */
export function buildMotionEnvelope(
  containerLengthMm: number,
  p: Pick<Placement, 'id' | 'x' | 'y' | 'z' | 'l' | 'w' | 'h'>,
): MotionEnvelope {
  const startX = containerLengthMm + Math.max(p.l, ANIM_DEFAULTS.entryOffsetMinMm);
  const volumes: AABB[] = [];
  if (p.z > 0) {
    volumes.push({
      minX: startX,
      maxX: startX + p.l,
      minY: p.y,
      maxY: p.y + p.w,
      minZ: 0,
      maxZ: p.z + p.h,
    });
  }
  volumes.push({
    minX: p.x,
    maxX: startX + p.l,
    minY: p.y,
    maxY: p.y + p.w,
    minZ: p.z,
    maxZ: p.z + p.h,
  });
  return { itemId: p.id, volumes };
}

/** §19.5 保守判断两件货物运动扫掠体是否冲突 */
export function hasMotionConflict(a: MotionEnvelope, b: MotionEnvelope): boolean {
  for (const boxA of a.volumes) {
    for (const boxB of b.volumes) {
      if (intersects(boxA, boxB)) return true;
    }
  }
  return false;
}

/** 判断 candidate 是否依赖 earlier 的垂直支撑（必须在 earlier 到位之后才能装入） */
function hasSupportDependency(candidate: Placement, earlier: Placement): boolean {
  if (candidate.z <= 0) return false;
  if (Math.abs(earlier.z + earlier.h - candidate.z) > 2) return false;
  const xOverlap = Math.min(candidate.x + candidate.l, earlier.x + earlier.l) > Math.max(candidate.x, earlier.x);
  const yOverlap = Math.min(candidate.y + candidate.w, earlier.y + earlier.w) > Math.max(candidate.y, earlier.y);
  return xOverlap && yOverlap;
}

/**
 * §19.6–19.8 防穿模批次调度器：
 * - 严格保持后端 seq 连续顺序，绝不跳过中间 seq 提前装入
 * - 检查最大并行数、MotionEnvelope 运动扫掠体冲突与支撑依赖
 * - 批次内 80ms 错峰启动，并保证 startTime(i) <= startTime(i+1) 且 arrivalTime(i) <= arrivalTime(i+1)
 * - 必须等待前一批次全部到位确认后再启动下一批次（batchGapMs = 80ms）
 */
export function scheduleMotionBatches(
  placements: readonly Placement[],
  containerLengthMm: number,
  options?: {
    maxParallelItems?: number;
    forceSequential?: boolean;
  },
): { tracks: ScheduledTrack[]; totalDurationMs: number; batchCount: number } {
  const sorted = placements.slice().sort((a, b) => a.seq - b.seq);
  if (sorted.length === 0) {
    return { tracks: [], totalDurationMs: 0, batchCount: 0 };
  }

  const maxParallel = options?.forceSequential
    ? 1
    : Math.max(1, options?.maxParallelItems ?? ANIM_DEFAULTS.maxParallelItems);

  const envelopes = new Map<string, MotionEnvelope>();
  for (const p of sorted) {
    envelopes.set(p.id, buildMotionEnvelope(containerLengthMm, p));
  }

  // 连续 seq 分批：只能追加到当前批次尾部，冲突则提交当前批次并开启新批次
  const batches: Placement[][] = [];
  let currentBatch: Placement[] = [];

  for (const p of sorted) {
    const envP = envelopes.get(p.id)!;
    const canJoin =
      currentBatch.length < maxParallel &&
      currentBatch.every((other) => {
        if (hasSupportDependency(p, other)) return false;
        return !hasMotionConflict(envP, envelopes.get(other.id)!);
      });

    if (!canJoin && currentBatch.length > 0) {
      batches.push(currentBatch);
      currentBatch = [p];
    } else {
      currentBatch.push(p);
    }
  }
  if (currentBatch.length > 0) {
    batches.push(currentBatch);
  }

  const tracks: ScheduledTrack[] = [];
  let batchCursorMs = 0;

  batches.forEach((batch, batchIndex) => {
    let batchEndMs = batchCursorMs;
    let prevArrivalMs = batchCursorMs;

    batch.forEach((p, idxInBatch) => {
      const path = createLoadingPath(containerLengthMm, p);
      const startTimeMs = batchCursorMs + idxInBatch * ANIM_DEFAULTS.staggerMs;
      const appearDurationMs = ANIM_DEFAULTS.appearDurationMs;
      const liftDurationMs = path.needsLift ? ANIM_DEFAULTS.liftDurationMs : 0;
      const rawSlideMs = clamp(
        (path.slideDistanceMm / ANIM_DEFAULTS.slideSpeedMmSec) * 1000,
        ANIM_DEFAULTS.minSlideDurationMs,
        ANIM_DEFAULTS.maxSlideDurationMs,
      );

      let arrivalTimeMs = startTimeMs + appearDurationMs + liftDurationMs + rawSlideMs;
      let slideDurationMs = rawSlideMs;

      // §19.7 保证批次内到位顺序不倒退：arrivalTime(i) <= arrivalTime(i+1)
      if (idxInBatch > 0 && arrivalTimeMs < prevArrivalMs) {
        slideDurationMs += prevArrivalMs - arrivalTimeMs;
        arrivalTimeMs = prevArrivalMs;
      }

      const confirmDurationMs = ANIM_DEFAULTS.arrivalHighlightMs;
      const endTimeMs = arrivalTimeMs + confirmDurationMs;

      tracks.push({
        placement: p,
        path,
        batchIndex,
        startTimeMs,
        appearDurationMs,
        liftDurationMs,
        slideDurationMs,
        confirmDurationMs,
        arrivalTimeMs,
        endTimeMs,
      });

      prevArrivalMs = arrivalTimeMs;
      batchEndMs = Math.max(batchEndMs, endTimeMs);
    });

    batchCursorMs = batchEndMs + (batchIndex < batches.length - 1 ? ANIM_DEFAULTS.batchGapMs : 0);
  });

  const totalDurationMs = tracks.reduce((acc, tr) => Math.max(acc, tr.endTimeMs), 0);
  return { tracks, totalDurationMs, batchCount: batches.length };
}

/** §18.6 & §18.9 按逻辑时间采样单件货物坐标与阶段 */
export function sampleTrackPosition(track: ScheduledTrack, elapsedMs: number): SampledTrack {
  const { path } = track;
  const localT = elapsedMs - track.startTimeMs;

  if (localT < 0) {
    return { x: path.start.x, y: path.start.y, z: path.start.z, phase: 'WAITING', arrived: false };
  }
  if (localT < track.appearDurationMs) {
    return { x: path.start.x, y: path.start.y, z: path.start.z, phase: 'APPEARING', arrived: false };
  }

  const liftStart = track.appearDurationMs;
  const liftEnd = liftStart + track.liftDurationMs;
  if (track.liftDurationMs > 0 && localT < liftEnd) {
    const u = easeInOutCubic((localT - liftStart) / track.liftDurationMs);
    return {
      x: path.start.x,
      y: path.start.y,
      z: lerp(path.start.z, path.lifted.z, u),
      phase: 'LIFTING',
      arrived: false,
    };
  }

  const slideEnd = liftEnd + track.slideDurationMs;
  if (localT < slideEnd) {
    const u = easeOutCubic((localT - liftEnd) / track.slideDurationMs);
    return {
      x: lerp(path.lifted.x, path.target.x, u),
      y: path.target.y,
      z: path.target.z,
      phase: 'SLIDING',
      arrived: false,
    };
  }

  const confirmEnd = slideEnd + track.confirmDurationMs;
  if (localT < confirmEnd) {
    return {
      x: path.target.x,
      y: path.target.y,
      z: path.target.z,
      phase: 'CONFIRMING',
      arrived: true,
    };
  }

  return {
    x: path.target.x,
    y: path.target.y,
    z: path.target.z,
    phase: 'DONE',
    arrived: true,
  };
}
