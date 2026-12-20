import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  Camera,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Compass,
  ListChecks,
  Play,
  Route,
  Sun,
} from 'lucide-react';
import { AnimationController } from '../anim/AnimationController';
import { SceneManager } from '../render/SceneManager';
import { formatStepsLocal } from '../steps/stepFormatter';
import { useAppStore } from '../store/useAppStore';

interface WakeLockSentinelLike {
  release: () => Promise<void>;
}

/**
 * §24 手机与现场作业模式（FieldView）：
 * - 极简专注现场装货：大号 >=52px 上一步/下一步按钮，自适应竖屏/横屏
 * - 默认开启单步播放（关闭自动连播）、相机跟随、绿色目标轮廓
 * - 支持 Screen Wake Lock 屏幕常亮与降级提示
 */
export function FieldView({
  onExit,
  onSwitchPlan,
}: {
  onExit: () => void;
  onSwitchPlan: (planId: number) => void;
}) {
  const { currentPlan, currentSolution, theme } = useAppStore();
  const mountRef = useRef<HTMLDivElement | null>(null);
  const sceneRef = useRef<SceneManager | null>(null);
  const animRef = useRef<AnimationController | null>(null);

  const [completedStep, setCompletedStep] = useState(0);
  const [activeStep, setActiveStep] = useState<number | null>(null);
  const [totalSteps, setTotalSteps] = useState(0);
  const [isPlaying, setIsPlaying] = useState(false);
  const [showPath, setShowPath] = useState(true);
  const [viewMode, setViewMode] = useState<'DOOR' | 'ISO'>('DOOR');
  const [wakeLockNotice, setWakeLockNotice] = useState<string | null>(null);
  const [webglError, setWebglError] = useState<string | null>(null);
  // §24.6 现场实际装箱确认进度（独立于动画观看进度）
  const [confirmedSteps, setConfirmedSteps] = useState<number[]>([]);
  const [showItemList, setShowItemList] = useState(false);

  const steps = useMemo(() => {
    if (!currentPlan) return [];
    return formatStepsLocal(currentPlan.container, currentPlan.placements);
  }, [currentPlan]);

  // §24.7 Screen Wake Lock API 屏幕常亮
  useEffect(() => {
    let sentinel: WakeLockSentinelLike | null = null;
    let active = true;

    const requestLock = async () => {
      const nav = navigator as Navigator & {
        wakeLock?: { request: (type: 'screen') => Promise<WakeLockSentinelLike> };
      };
      if (!nav.wakeLock) {
        setWakeLockNotice('当前设备不支持屏幕常亮，请手动调整显示设置。');
        return;
      }
      try {
        sentinel = await nav.wakeLock.request('screen');
        if (!active && sentinel) {
          await sentinel.release();
        }
      } catch {
        setWakeLockNotice('当前设备不支持屏幕常亮，请手动调整显示设置。');
      }
    };

    void requestLock();
    const onVis = () => {
      if (document.visibilityState === 'visible') {
        void requestLock();
      }
    };
    document.addEventListener('visibilitychange', onVis);

    return () => {
      active = false;
      document.removeEventListener('visibilitychange', onVis);
      void sentinel?.release();
    };
  }, []);

  // 初始化独立 3D 视口与单步动画控制器（支持 WebGL 不可用降级）
  useEffect(() => {
    if (!mountRef.current) return;
    let sm: SceneManager | null = null;
    try {
      sm = new SceneManager(mountRef.current);
      sm.setTheme(theme);
      sm.setPathOptions('BATCH', true);
      sceneRef.current = sm;
      setWebglError(null);
    } catch (err) {
      setWebglError(err instanceof Error ? err.message : 'WebGL 初始化失败');
    }

    const ac = new AnimationController(
      (frame) => {
        sm?.setCompletedStep(frame.completedStep, frame.overrides);
        sm?.updateActiveMotion(frame.activeItems);
      },
      (snap) => {
        setCompletedStep(snap.completedStep);
        setActiveStep(snap.activeStep);
        setTotalSteps(snap.totalSteps);
        setIsPlaying(snap.playbackMode === 'PLAYING' || snap.motionState === 'ANIMATING');
      },
      (_step, list) => {
        sm?.focusOnStep(list);
      },
    );
    // §24.5 现场模式默认每次只执行一个步骤，不自动连续切换
    ac.setStepByStep(true);
    ac.setSpeed(1);
    animRef.current = ac;

    return () => {
      ac.dispose();
      sm?.dispose();
      animRef.current = null;
      sceneRef.current = null;
    };
  }, []);

  useEffect(() => {
    sceneRef.current?.setTheme(theme);
  }, [theme]);

  useEffect(() => {
    sceneRef.current?.setPathOptions(showPath ? 'BATCH' : 'OFF', true);
  }, [showPath]);

  useEffect(() => {
    if (!currentPlan || !animRef.current) return;
    setConfirmedSteps([]);
    setShowItemList(false);
    if (sceneRef.current) {
      sceneRef.current.loadPlan(currentPlan);
      sceneRef.current.setCameraPreset('DOOR', false);
    }
    setViewMode('DOOR');
    // 现场模式默认停在第 1 步前（第 0 步）准备逐步装入
    animRef.current.loadPlan(currentPlan.container, currentPlan.placements, 0);
  }, [currentPlan]);

  const displayStepNum = activeStep ?? (completedStep > 0 ? completedStep : 1);
  const currentStepInfo = steps.find((s) => s.step === displayStepNum) ?? steps[0] ?? null;
  const currentStepItems = useMemo(() => {
    if (!currentPlan || !currentStepInfo) return [];
    return currentPlan.placements
      .filter((p) => p.step === currentStepInfo.step)
      .sort((a, b) => a.seq - b.seq);
  }, [currentPlan, currentStepInfo]);
  const isStepConfirmed = currentStepInfo ? confirmedSteps.includes(currentStepInfo.step) : false;
  const toggleConfirmStep = () => {
    if (!currentStepInfo) return;
    setConfirmedSteps((prev) =>
      prev.includes(currentStepInfo.step)
        ? prev.filter((s) => s !== currentStepInfo.step)
        : [...prev, currentStepInfo.step],
    );
  };
  const totalBoxes = currentSolution?.plans?.length ?? 1;

  const toggleView = () => {
    const next = viewMode === 'DOOR' ? 'ISO' : 'DOOR';
    setViewMode(next);
    sceneRef.current?.setCameraPreset(next, true);
  };

  const replayCurrentStep = () => {
    if (!animRef.current || totalSteps === 0) return;
    const target = Math.max(0, displayStepNum - 1);
    animRef.current.seekToStep(target);
    animRef.current.nextStep();
  };

  return (
    <div className="fixed inset-0 z-50 flex flex-col bg-[var(--color-page-bg)] text-[var(--color-text-primary)]">
      {/* 顶部栏 */}
      <header className="h-14 px-3 border-b ind-border ind-panel flex items-center justify-between gap-2 shrink-0">
        <button
          onClick={onExit}
          className="h-10 px-3 rounded-md border ind-border flex items-center gap-1.5 text-sm font-medium cursor-pointer"
        >
          <ArrowLeft className="w-4 h-4" /> 返回工作台
        </button>

        <div className="flex items-center gap-2 overflow-x-auto">
          {currentSolution?.plans && currentSolution.plans.length > 1 ? (
            currentSolution.plans.map((p) => (
              <button
                key={p.planId}
                onClick={() => onSwitchPlan(p.planId)}
                className={`h-9 px-3 rounded-md text-xs font-medium shrink-0 cursor-pointer ${
                  currentPlan?.planId === p.planId
                    ? 'bg-[#1677ff] text-white'
                    : 'border ind-border ind-subtle'
                }`}
              >
                第 {p.containerNo} 箱 / 共 {totalBoxes} 箱
              </button>
            ))
          ) : (
            <span className="text-sm font-semibold">
              现场作业模式 · 第 {currentPlan?.containerNo ?? 1} 箱 / 共 {totalBoxes} 箱
            </span>
          )}
        </div>

        <span className="text-xs px-2 py-1 rounded bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 hidden sm:inline-flex items-center gap-1">
          <Sun className="w-3.5 h-3.5" /> 现场引导
        </span>
      </header>

      {wakeLockNotice && (
        <div className="px-3 py-1.5 bg-amber-500/15 text-amber-800 dark:text-amber-200 text-xs text-center shrink-0">
          {wakeLockNotice}
        </div>
      )}

      {/* 主体：竖屏上下布局 / 横屏左右布局（§24.2–24.3） */}
      <div className="flex-1 min-h-0 flex flex-col lg:flex-row">
        {/* 3D 视口 */}
        <div className="relative flex-1 min-h-[260px] bg-[var(--color-scene-bg)]">
          <div ref={mountRef} className="w-full h-full" />
          {webglError && (
            <div className="absolute inset-0 flex items-center justify-center p-4 bg-[var(--color-scene-bg)]">
              <div className="ind-panel border rounded-lg p-4 max-w-sm text-xs space-y-1.5">
                <div className="font-semibold text-[#cf1322]">当前设备无法初始化 3D 渲染</div>
                <div className="ind-text-secondary">您仍可依据右侧步骤坐标与明细清单完成现场装柜。</div>
              </div>
            </div>
          )}
          <div className="absolute top-3 left-3 px-3 py-1.5 rounded-md ind-panel border shadow-sm text-xs tabular-nums">
            <span className="font-semibold text-[#1677ff]">
              动画观看：第 {displayStepNum} / {totalSteps} 步
            </span>
            <span className="ml-2 text-[#16803d] dark:text-[#52c41a] font-medium">
              实际已确认：{confirmedSteps.length} / {totalSteps} 步
            </span>
          </div>
        </div>

        {/* 右侧/底部现场指导与超大按钮区 */}
        <div className="lg:w-[380px] border-t lg:border-t-0 lg:border-l ind-border ind-panel p-4 flex flex-col justify-between gap-3 shrink-0 overflow-y-auto">
          {currentStepInfo ? (
            <div className="space-y-3">
              <div>
                <div className="text-[22px] font-semibold tabular-nums leading-tight">
                  第 {currentStepInfo.step} / {currentStepInfo.totalSteps} 步
                </div>
                <div className="text-base font-medium mt-1">
                  装入 {currentStepInfo.itemCode} × {currentStepInfo.quantity} 件
                  <span className="text-sm ind-text-secondary ml-2">
                    （横向 {currentStepInfo.columns} 列，纵深 {currentStepInfo.rows} 排）
                  </span>
                </div>
                <div className="text-xs ind-text-secondary mt-1">
                  朝向：{currentStepInfo.orientationDescription}
                </div>
              </div>

              <div className="grid grid-cols-2 gap-2 text-sm tabular-nums">
                <div className="p-2.5 rounded border ind-border ind-subtle">
                  <div className="text-xs ind-text-secondary">距箱门</div>
                  <div className="text-base font-semibold">{currentStepInfo.distanceDoorMm} mm</div>
                </div>
                <div className="p-2.5 rounded border ind-border ind-subtle">
                  <div className="text-xs ind-text-secondary">距箱底</div>
                  <div className="text-base font-semibold">{currentStepInfo.distanceFloorMm} mm</div>
                </div>
                <div className="p-2.5 rounded border ind-border ind-subtle">
                  <div className="text-xs ind-text-secondary">距左壁</div>
                  <div className="text-base font-semibold">{currentStepInfo.distanceLeftMm} mm</div>
                </div>
                <div className="p-2.5 rounded border ind-border ind-subtle">
                  <div className="text-xs ind-text-secondary">距右壁</div>
                  <div className="text-base font-semibold">{currentStepInfo.distanceRightMm} mm</div>
                </div>
              </div>

              <div className="flex items-center justify-between text-xs ind-text-secondary tabular-nums">
                <span>本步重量：{currentStepInfo.stepWeightKg == null ? '未知' : `${currentStepInfo.stepWeightKg} kg`}</span>
                <button
                  onClick={() => setShowItemList((v) => !v)}
                  className="text-[#1677ff] hover:underline flex items-center gap-1 cursor-pointer"
                >
                  <ListChecks className="w-3.5 h-3.5" />
                  {showItemList ? '收起本步明细' : `本步明细 (${currentStepItems.length}件)`}
                </button>
              </div>

              {showItemList && currentStepItems.length > 0 && (
                <div className="max-h-32 overflow-y-auto rounded border ind-border ind-subtle p-2 text-[11px] space-y-1 tabular-nums">
                  {currentStepItems.map((it) => (
                    <div key={it.id} className="flex items-center justify-between">
                      <span className="font-medium">#{it.seq} {it.id}</span>
                      <span className="ind-text-secondary">
                        ({it.x}, {it.y}, {it.z}) · {it.l}×{it.w}×{it.h}
                      </span>
                    </div>
                  ))}
                </div>
              )}

              {/* §24.6 实际装箱完成确认按钮（独立于动画播放） */}
              <button
                onClick={toggleConfirmStep}
                className={`w-full h-11 rounded-md border text-sm font-medium flex items-center justify-center gap-1.5 cursor-pointer ${
                  isStepConfirmed
                    ? 'border-[#16803d] bg-emerald-500/15 text-[#16803d] dark:text-[#52c41a]'
                    : 'ind-border hover:border-[#16803d]'
                }`}
              >
                <CheckCircle2 className="w-4 h-4" />
                {isStepConfirmed ? '已确认本步实际装完（点击撤销）' : '确认本步已实际装完'}
              </button>

              {currentStepInfo.warnings.length > 0 && (
                <div className="p-2.5 rounded bg-amber-500/15 text-amber-800 dark:text-amber-200 text-xs space-y-1">
                  <div className="font-semibold flex items-center gap-1">
                    <AlertTriangle className="w-3.5 h-3.5" /> 现场注意事项
                  </div>
                  {currentStepInfo.warnings.map((w) => (
                    <div key={w}>• {w}</div>
                  ))}
                </div>
              )}
            </div>
          ) : (
            <div className="text-sm ind-text-secondary">当前方案暂无装载步骤</div>
          )}

          <div className="space-y-2.5 pt-2">
            {/* 辅助快捷按钮 */}
            <div className="grid grid-cols-3 gap-2">
              <button
                onClick={toggleView}
                className="h-11 rounded-md border ind-border text-xs font-medium flex items-center justify-center gap-1 cursor-pointer"
              >
                <Camera className="w-4 h-4" />
                {viewMode === 'DOOR' ? '箱门视角' : '等轴测'}
              </button>
              <button
                onClick={() => setShowPath((v) => !v)}
                className={`h-11 rounded-md border text-xs font-medium flex items-center justify-center gap-1 cursor-pointer ${
                  showPath ? 'border-[#1677ff] bg-blue-500/10 text-[#1677ff]' : 'ind-border'
                }`}
              >
                <Route className="w-4 h-4" /> 路径
              </button>
              <button
                onClick={replayCurrentStep}
                disabled={isPlaying || totalSteps === 0}
                className="h-11 rounded-md border ind-border text-xs font-medium flex items-center justify-center gap-1 disabled:opacity-40 cursor-pointer"
              >
                <Play className="w-4 h-4" /> 重播本步
              </button>
            </div>

            {/* §24.4 超大主按钮：最小高度 >=52px，戴手套也可轻松点击 */}
            <div className="grid grid-cols-2 gap-3">
              <button
                onClick={() => animRef.current?.prevStep()}
                disabled={completedStep <= 0}
                className="min-h-[56px] rounded-lg border-2 ind-border font-semibold text-base flex items-center justify-center gap-1.5 disabled:opacity-40 cursor-pointer"
              >
                <ChevronLeft className="w-5 h-5" /> 上一步
              </button>
              <button
                onClick={() => animRef.current?.nextStep()}
                disabled={completedStep >= totalSteps}
                className="min-h-[56px] rounded-lg bg-[#1677ff] hover:bg-[#4096ff] text-white font-semibold text-base flex items-center justify-center gap-1.5 disabled:opacity-40 cursor-pointer"
              >
                下一步 <ChevronRight className="w-5 h-5" />
              </button>
            </div>

            <div className="text-[11px] ind-text-secondary text-center flex items-center justify-center gap-1">
              <Compass className="w-3.5 h-3.5" /> 动画播放仅作现场参考，请以现场实际装箱核对为准
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
