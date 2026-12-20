import type { ContainerType, ItemMotionPhase, MotionState, Placement, PlaybackMode } from '../types';
import {
  ANIM_DEFAULTS,
  sampleTrackPosition,
  scheduleMotionBatches,
  type LoadingPath,
  type ScheduledTrack,
} from './motion';

export interface InstanceOverride {
  x: number;
  y: number;
  z: number;
  phase: ItemMotionPhase;
  arrived: boolean;
}

export interface ActiveMotionItem {
  placement: Placement;
  path: LoadingPath;
  phase: ItemMotionPhase;
}

export interface AnimFramePayload {
  completedStep: number;
  activeStep: number | null;
  overrides: Map<string, InstanceOverride> | null;
  activeItems: ActiveMotionItem[];
  arrivedInActiveStep: Set<string>;
}

export interface AnimSnapshot {
  completedStep: number;
  activeStep: number | null;
  totalSteps: number;
  playbackMode: PlaybackMode;
  motionState: MotionState;
  arrivedCount: number;
}

/**
 * v2.3 装载动画控制器（第 18–20 章）：
 * - 基于 MotionEnvelope 防穿模批次调度（同通道串行、异通道错峰并行、保持 seq 连续与到位单调性）
 * - 7 阶段状态：WAITING / APPEARING / LIFTING / SLIDING / ARRIVING / CONFIRMING / DONE
 * - 支持页面隐藏自动暂停（visibilitychange）、单步模式（现场模式）、实时增量到位统计
 */
export class AnimationController {
  private container: ContainerType | null = null;
  private byStep = new Map<number, Placement[]>();
  private stepPrefixCounts = new Map<number, number>();
  private totalSteps = 0;

  private completedStep = 0;
  private activeStep: number | null = null;
  private playbackMode: PlaybackMode = 'STOPPED';
  private motionState: MotionState = 'IDLE';
  private speed = 1;
  private enabled = true;
  private stepByStep = false;

  private tracks: ScheduledTrack[] = [];
  private stepDurationMs = 0;
  private stepElapsedMs = 0;
  private stepGapRemainingMs = 0;
  private lastArrivedCount = 0;

  private rafId: number | null = null;
  private lastTs = 0;

  private onFrame: (payload: AnimFramePayload) => void;
  private onStateChange: (snap: AnimSnapshot) => void;
  private onStepStart?: (step: number, placements: Placement[]) => void;

  constructor(
    onFrame: (payload: AnimFramePayload) => void,
    onStateChange: (snap: AnimSnapshot) => void,
    onStepStart?: (step: number, placements: Placement[]) => void,
  ) {
    this.onFrame = onFrame;
    this.onStateChange = onStateChange;
    this.onStepStart = onStepStart;

    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', this.handleVisibilityChange);
    }
  }

  public loadPlan(container: ContainerType, placements: Placement[], initialStep?: number): void {
    this.stopRaf();
    this.container = container;
    this.byStep.clear();
    this.stepPrefixCounts.clear();

    let maxStep = 0;
    for (const p of placements) {
      const s = Math.max(1, p.step || 1);
      if (s > maxStep) maxStep = s;
      const arr = this.byStep.get(s) ?? [];
      arr.push(p);
      this.byStep.set(s, arr);
    }

    let running = 0;
    this.stepPrefixCounts.set(0, 0);
    for (let s = 1; s <= maxStep; s++) {
      const arr = this.byStep.get(s);
      if (arr) {
        arr.sort((a, b) => a.seq - b.seq);
        running += arr.length;
      }
      this.stepPrefixCounts.set(s, running);
    }

    this.totalSteps = maxStep;
    const targetStep =
      initialStep !== undefined ? Math.max(0, Math.min(maxStep, Math.round(initialStep))) : maxStep;
    this.completedStep = targetStep;
    this.activeStep = null;
    this.playbackMode = 'STOPPED';
    this.motionState = targetStep === maxStep && maxStep > 0 ? 'FINISHED' : 'IDLE';
    this.tracks = [];
    this.lastArrivedCount = this.stepPrefixCounts.get(targetStep) ?? 0;

    this.onFrame({
      completedStep: this.completedStep,
      activeStep: null,
      overrides: null,
      activeItems: [],
      arrivedInActiveStep: new Set(),
    });
    this.emit();
  }

  public setSpeed(speed: number): void {
    this.speed = Math.max(0.25, Math.min(8, speed));
  }

  public setEnabled(enabled: boolean): void {
    this.enabled = enabled;
  }

  public setStepByStep(stepByStep: boolean): void {
    this.stepByStep = stepByStep;
  }

  public getStepPlacements(step: number): Placement[] {
    return this.byStep.get(step) ?? [];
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
    this.motionState = clamped === this.totalSteps && this.totalSteps > 0 ? 'FINISHED' : 'IDLE';
    this.tracks = [];
    this.stepGapRemainingMs = 0;
    this.lastArrivedCount = this.stepPrefixCounts.get(clamped) ?? 0;

    this.onFrame({
      completedStep: this.completedStep,
      activeStep: null,
      overrides: null,
      activeItems: [],
      arrivedInActiveStep: new Set(),
    });
    this.emit();
  }

  public dispose(): void {
    this.stopRaf();
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', this.handleVisibilityChange);
    }
    this.motionState = 'DISPOSED';
  }

  private handleVisibilityChange = (): void => {
    if (typeof document !== 'undefined' && document.hidden && this.playbackMode === 'PLAYING') {
      this.pause();
    }
  };

  private startStep(step: number): void {
    if (step > this.totalSteps) {
      this.activeStep = null;
      this.playbackMode = 'STOPPED';
      this.motionState = 'FINISHED';
      this.lastArrivedCount = this.stepPrefixCounts.get(this.completedStep) ?? 0;
      this.onFrame({
        completedStep: this.completedStep,
        activeStep: null,
        overrides: null,
        activeItems: [],
        arrivedInActiveStep: new Set(),
      });
      this.emit();
      return;
    }

    const list = this.byStep.get(step) ?? [];
    const cL = this.container?.lengthMm ?? 6000;
    const { tracks, totalDurationMs } = scheduleMotionBatches(list, cL);

    this.activeStep = step;
    this.motionState = 'ANIMATING';
    this.tracks = tracks;
    this.stepDurationMs = Math.max(100, totalDurationMs);
    this.stepElapsedMs = 0;
    this.stepGapRemainingMs = 0;
    this.lastTs = performance.now();

    this.onStepStart?.(step, list);
    this.renderCurrentTracks();
    this.scheduleRaf();
    this.emit();
  }

  private renderCurrentTracks(): void {
    const overrides = new Map<string, InstanceOverride>();
    const activeItems: ActiveMotionItem[] = [];
    const arrivedInActiveStep = new Set<string>();

    for (const tr of this.tracks) {
      const sample = sampleTrackPosition(tr, this.stepElapsedMs);
      if (sample.phase !== 'WAITING') {
        overrides.set(tr.placement.id, {
          x: sample.x,
          y: sample.y,
          z: sample.z,
          phase: sample.phase,
          arrived: sample.arrived,
        });
      }
      if (sample.arrived) {
        arrivedInActiveStep.add(tr.placement.id);
      } else {
        activeItems.push({
          placement: tr.placement,
          path: tr.path,
          phase: sample.phase,
        });
      }
    }

    const baseArrived = this.stepPrefixCounts.get(this.completedStep) ?? 0;
    const newArrivedCount = baseArrived + arrivedInActiveStep.size;

    this.onFrame({
      completedStep: this.completedStep,
      activeStep: this.activeStep,
      overrides,
      activeItems,
      arrivedInActiveStep,
    });

    if (newArrivedCount !== this.lastArrivedCount) {
      this.lastArrivedCount = newArrivedCount;
      this.emit();
    }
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
    this.rafId = null;
    if (this.motionState === 'DISPOSED') return;
    if (this.playbackMode === 'PAUSED') return;

    const dt = Math.min(80, Math.max(0, now - this.lastTs)) * this.speed;
    this.lastTs = now;

    // 步骤间短暂停顿（§18.7 stepGapMs = 150ms）
    if (this.stepGapRemainingMs > 0) {
      this.stepGapRemainingMs -= dt;
      if (this.stepGapRemainingMs <= 0) {
        this.stepGapRemainingMs = 0;
        if (this.playbackMode === 'PLAYING' && !this.stepByStep && this.completedStep < this.totalSteps) {
          this.startStep(this.completedStep + 1);
          return;
        }
      } else {
        this.scheduleRaf();
        return;
      }
    }

    this.stepElapsedMs += dt;
    if (this.stepElapsedMs < this.stepDurationMs) {
      this.renderCurrentTracks();
      this.scheduleRaf();
      return;
    }

    // 当前步骤播放完成
    if (this.activeStep !== null) {
      this.completedStep = this.activeStep;
      this.activeStep = null;
    }
    this.tracks = [];
    this.lastArrivedCount = this.stepPrefixCounts.get(this.completedStep) ?? 0;

    this.onFrame({
      completedStep: this.completedStep,
      activeStep: null,
      overrides: null,
      activeItems: [],
      arrivedInActiveStep: new Set(),
    });

    if (this.completedStep >= this.totalSteps) {
      this.playbackMode = 'STOPPED';
      this.motionState = 'FINISHED';
      this.emit();
      return;
    }

    if (this.playbackMode === 'PLAYING' && !this.stepByStep) {
      this.motionState = 'STEP_DONE';
      this.stepGapRemainingMs = ANIM_DEFAULTS.stepGapMs;
      this.emit();
      this.scheduleRaf();
    } else {
      this.playbackMode = 'STOPPED';
      this.motionState = 'STEP_DONE';
      this.emit();
    }
  };

  private emit(): void {
    this.onStateChange({
      completedStep: this.completedStep,
      activeStep: this.activeStep,
      totalSteps: this.totalSteps,
      playbackMode: this.playbackMode,
      motionState: this.motionState,
      arrivedCount: this.lastArrivedCount,
    });
  }
}
