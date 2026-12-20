import type { ContainerType, MotionState, Placement, PlaybackMode } from '../types';
import type { InstanceOverride } from '../render/CargoRenderer';

export interface AnimSnapshot {
  completedStep: number;
  activeStep: number | null;
  totalSteps: number;
  playbackMode: PlaybackMode;
  motionState: MotionState;
}

interface ItemTrack {
  placement: Placement;
  startTimeMs: number;
  liftDurationMs: number;
  slideDurationMs: number;
  totalDurationMs: number;
  startX: number;
}

function easeOutCubic(t: number): number {
  return 1 - Math.pow(1 - t, 3);
}

/**
 * v2.0 装载动画控制器（第 11 章、D24）：
 * - 拆分 PlaybackMode (STOPPED|PLAYING|PAUSED) 与 MotionState (IDLE|ANIMATING|SEEKING|STEP_DONE|FINISHED|DISPOSED)
 * - 安全并行/串行调度：同一步骤中 Y 区间互不重叠的货物以 80ms 交错并行装入；Y 区间重叠（同通道）强制串行，杜绝穿模！
 * - 地面货物直接从箱门外水平滑入；上层货物(z > 0)先在箱门外垂直抬升至目标高度 z，再沿 -X 水平滑入。
 */
export class AnimationController {
  private container: ContainerType | null = null;
  private byStep = new Map<number, Placement[]>();
  private totalSteps = 0;

  private completedStep = 0;
  private activeStep: number | null = null;
  private playbackMode: PlaybackMode = 'STOPPED';
  private motionState: MotionState = 'IDLE';
  private speed = 1;
  private enabled = true;

  private tracks: ItemTrack[] = [];
  private stepDurationMs = 0;
  private stepElapsedMs = 0;
  private rafId: number | null = null;
  private lastTs = 0;

  private onFrame: (completedStep: number, overrides: Map<string, InstanceOverride> | null) => void;
  private onStateChange: (snap: AnimSnapshot) => void;

  constructor(
    onFrame: (completedStep: number, overrides: Map<string, InstanceOverride> | null) => void,
    onStateChange: (snap: AnimSnapshot) => void,
  ) {
    this.onFrame = onFrame;
    this.onStateChange = onStateChange;
  }

  public loadPlan(container: ContainerType, placements: Placement[]): void {
    this.stopRaf();
    this.container = container;
    this.byStep.clear();
    let maxStep = 0;
    for (const p of placements) {
      const s = Math.max(1, p.step || 1);
      if (s > maxStep) maxStep = s;
      const arr = this.byStep.get(s) ?? [];
      arr.push(p);
      this.byStep.set(s, arr);
    }
    for (const arr of this.byStep.values()) {
      arr.sort((a, b) => a.seq - b.seq);
    }
    this.totalSteps = maxStep;
    this.completedStep = maxStep;
    this.activeStep = null;
    this.playbackMode = 'STOPPED';
    this.motionState = 'IDLE';
    this.onFrame(this.completedStep, null);
    this.emit();
  }

  public setSpeed(speed: number): void {
    this.speed = Math.max(0.25, Math.min(8, speed));
  }

  public setEnabled(enabled: boolean): void {
    this.enabled = enabled;
  }

  public play(): void {
    if (this.totalSteps === 0) return;
    if (this.playbackMode === 'PAUSED' && this.activeStep !== null && this.motionState === 'ANIMATING') {
      this.playbackMode = 'PLAYING';
      this.lastTs = performance.now();
      this.scheduleRaf();
      this.emit();
      return;
    }
    if (this.completedStep >= this.totalSteps) {
      this.completedStep = 0;
    }
    this.playbackMode = 'PLAYING';
    this.startStep(this.completedStep + 1);
  }

  public pause(): void {
    if (this.playbackMode === 'PLAYING') {
      this.playbackMode = 'PAUSED';
      this.stopRaf();
      this.emit();
    }
  }

  public togglePlayPause(): void {
    if (this.playbackMode === 'PLAYING') this.pause();
    else this.play();
  }

  public nextStep(): void {
    if (this.completedStep >= this.totalSteps) return;
    this.stopRaf();
    this.playbackMode = 'STOPPED';
    const target = this.completedStep + 1;
    if (!this.enabled) {
      this.seekToStep(target);
      return;
    }
    this.startStep(target);
  }

  public prevStep(): void {
    this.seekToStep(Math.max(0, this.completedStep - 1));
  }

  public seekToStep(step: number): void {
    this.stopRaf();
    const clamped = Math.max(0, Math.min(this.totalSteps, Math.round(step)));
    this.completedStep = clamped;
    this.activeStep = null;
    this.playbackMode = 'STOPPED';
    this.motionState = clamped === this.totalSteps ? 'FINISHED' : 'IDLE';
    this.onFrame(this.completedStep, null);
    this.emit();
  }

  public dispose(): void {
    this.stopRaf();
    this.motionState = 'DISPOSED';
  }

  /** 按 D24 规则构造本步安全并行/串行轨迹（Y 区间重叠必须串行，互不重叠 80ms 交错并行） */
  private buildTracksForStep(step: number): void {
    const list = this.byStep.get(step) ?? [];
    const cL = this.container?.lengthMm ?? 6000;
    const tracks: ItemTrack[] = [];

    // 按贪心批次分组：每个批次内所有货物 Y 区间两两不相交
    const batches: Placement[][] = [];
    for (const p of list) {
      let placedInBatch = false;
      for (const batch of batches) {
        const yOverlap = batch.some((b) => Math.min(b.y + b.w, p.y + p.w) > Math.max(b.y, p.y));
        if (!yOverlap) {
          batch.push(p);
          placedInBatch = true;
          break;
        }
      }
      if (!placedInBatch) {
        batches.push([p]);
      }
    }

    let cursorMs = 0;
    let totalMs = 0;
    const staggerMs = 80;

    for (const batch of batches) {
      let batchEndMs = cursorMs;
      batch.forEach((p, bi) => {
        const startX = cL + Math.max(300, Math.min(800, p.l * 0.5));
        const liftMs = p.z > 0 ? 320 : 0;
        const dist = startX - p.x;
        const slideMs = Math.max(380, Math.min(1100, (dist / 4500) * 1000));
        const st = cursorMs + bi * staggerMs;
        const dur = liftMs + slideMs;
        tracks.push({
          placement: p,
          startTimeMs: st,
          liftDurationMs: liftMs,
          slideDurationMs: slideMs,
          totalDurationMs: dur,
          startX,
        });
        batchEndMs = Math.max(batchEndMs, st + dur);
      });
      cursorMs = batchEndMs;
      totalMs = Math.max(totalMs, batchEndMs);
    }

    this.tracks = tracks;
    this.stepDurationMs = Math.max(100, totalMs);
    this.stepElapsedMs = 0;
  }

  private startStep(step: number): void {
    if (step > this.totalSteps) {
      this.activeStep = null;
      this.playbackMode = 'STOPPED';
      this.motionState = 'FINISHED';
      this.onFrame(this.completedStep, null);
      this.emit();
      return;
    }
    this.activeStep = step;
    this.motionState = 'ANIMATING';
    this.buildTracksForStep(step);
    this.lastTs = performance.now();
    this.renderCurrentTracks();
    this.scheduleRaf();
    this.emit();
  }

  private renderCurrentTracks(): void {
    const overrides = new Map<string, InstanceOverride>();
    for (const tr of this.tracks) {
      const p = tr.placement;
      const localT = this.stepElapsedMs - tr.startTimeMs;
      if (localT <= 0) {
        overrides.set(p.id, { x: tr.startX, y: p.y, z: 0 });
      } else if (localT < tr.liftDurationMs) {
        const u = easeOutCubic(localT / tr.liftDurationMs);
        overrides.set(p.id, { x: tr.startX, y: p.y, z: p.z * u });
      } else if (localT < tr.totalDurationMs) {
        const u = easeOutCubic((localT - tr.liftDurationMs) / tr.slideDurationMs);
        overrides.set(p.id, { x: tr.startX + (p.x - tr.startX) * u, y: p.y, z: p.z });
      } else {
        overrides.set(p.id, { x: p.x, y: p.y, z: p.z });
      }
    }
    this.onFrame(this.completedStep, overrides);
  }

  private scheduleRaf(): void {
    this.stopRaf();
    this.rafId = requestAnimationFrame(this.tick);
  }

  private stopRaf(): void {
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
  }

  private tick = (now: number): void => {
    const dt = Math.min(80, Math.max(0, now - this.lastTs)) * this.speed;
    this.lastTs = now;
    this.stepElapsedMs += dt;

    if (this.stepElapsedMs >= this.stepDurationMs) {
      if (this.activeStep !== null) {
        this.completedStep = this.activeStep;
      }
      this.activeStep = null;
      this.onFrame(this.completedStep, null);

      if (this.playbackMode === 'PLAYING' && this.completedStep < this.totalSteps) {
        this.startStep(this.completedStep + 1);
      } else {
        this.playbackMode = 'STOPPED';
        this.motionState = this.completedStep >= this.totalSteps ? 'FINISHED' : 'STEP_DONE';
        this.emit();
      }
      return;
    }

    this.renderCurrentTracks();
    this.rafId = requestAnimationFrame(this.tick);
  };

  private emit(): void {
    this.onStateChange({
      completedStep: this.completedStep,
      activeStep: this.activeStep,
      totalSteps: this.totalSteps,
      playbackMode: this.playbackMode,
      motionState: this.motionState,
    });
  }
}
