import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowDownToLine,
  Camera,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Download,
  Eye,
  FileSpreadsheet,
  FileText,
  GitBranch,
  Layers,
  Move,
  Pause,
  Play,
  RefreshCw,
  RotateCcw,
  Save,
  Scissors,
  ShieldAlert,
  ShieldCheck,
  SkipBack,
  SkipForward,
  Square,
  Star,
  Trash2,
  Undo2,
  Upload,
  X,
} from 'lucide-react';
import { api } from '../api/client';
import { AnimationController } from '../anim/AnimationController';
import { SceneManager, type CameraPreset } from '../render/SceneManager';
import { buildStepPrefixStats, formatStepsLocal } from '../steps/stepFormatter';
import { useAppStore } from '../store/useAppStore';
import {
  ALL_ORIENTATIONS,
  type BudgetMode,
  type ColorMode,
  type OrderItem,
  type Orientation,
  type Plan,
  type Placement,
  type SolveMode,
  type SolveObjective,
  type TaskProgress,
  type UnplacedItem,
  type ValidationReport,
} from '../types';
import { exportPlanPdf } from '../utils/exportPdf';
import { applyOrient, validatePlanTS } from '../validator/validator';

/** 计算一键落地/贴合下方最高支撑面的目标 Z 坐标 (mm) */
function computeDropZ(target: Placement, all: Placement[]): number {
  let maxTop = 0;
  const x1 = target.x;
  const x2 = target.x + target.l;
  const y1 = target.y;
  const y2 = target.y + target.w;
  for (const other of all) {
    if (other.id === target.id) continue;
    const ox = Math.min(x2, other.x + other.l) - Math.max(x1, other.x);
    const oy = Math.min(y2, other.y + other.w) - Math.max(y1, other.y);
    if (ox > 0 && oy > 0) {
      const top = other.z + other.h;
      if (top <= target.z + Math.max(2, Math.floor(target.h * 0.5)) && top > maxTop) {
        maxTop = top;
      }
    }
  }
  return maxTop;
}

/** 还原原始尺寸并按新姿态计算 (l, w, h) */
function rotatePlacementOrient(p: Placement, nextOrient: Orientation, items?: OrderItem[]): Placement {
  const matched = items?.find((it) => it.code === p.itemCode);
  let orig: [number, number, number];
  if (matched) {
    orig = [matched.lengthMm, matched.widthMm, matched.heightMm];
  } else {
    switch (p.orient) {
      case 'xyz': orig = [p.l, p.w, p.h]; break;
      case 'xzy': orig = [p.l, p.h, p.w]; break;
      case 'yxz': orig = [p.w, p.l, p.h]; break;
      case 'yzx': orig = [p.h, p.l, p.w]; break;
      case 'zxy': orig = [p.w, p.h, p.l]; break;
      case 'zyx': orig = [p.h, p.w, p.l]; break;
      default: orig = [p.l, p.w, p.h];
    }
  }
  const dims = applyOrient(orig[0], orig[1], orig[2], nextOrient);
  if (!dims) return p;
  return { ...p, orient: nextOrient, l: dims[0], w: dims[1], h: dims[2] };
}

function pickHighlightColor(itemId: string, report: ValidationReport | null): number {
  if (!report) return 0x10b981;
  const related = report.issues.filter((iss) => iss.itemIds.includes(itemId));
  if (related.some((i) => i.level === 'ERROR')) return 0xef4444;
  if (related.some((i) => i.level === 'WARNING')) return 0xf59e0b;
  return 0x10b981;
}

export function WorkbenchView() {
  const {
    orders,
    setOrders,
    currentOrderId,
    setCurrentOrderId,
    solutions,
    setSolutions,
    currentSolution,
    setCurrentSolution,
    currentPlan,
    setCurrentPlan,
    selectedPlacement,
    setSelectedPlacement,
    taskProgress,
    setTaskProgress,
    colorMode,
    setColorMode,
    ghostMode,
    setGhostMode,
    animationEnabled,
    setAnimationEnabled,
    speed,
    setSpeed,
    completedStep,
    activeStep,
    totalSteps,
    playbackMode,
    setPlaybackSnapshot,
    clipX,
    clipY,
    clipZ,
    setClip,
  } = useAppStore();

  const canvasHostRef = useRef<HTMLDivElement | null>(null);
  const sceneRef = useRef<SceneManager | null>(null);
  const animRef = useRef<AnimationController | null>(null);
  const esRef = useRef<EventSource | null>(null);

  // 求解参数表单
  const [budgetMode, setBudgetMode] = useState<BudgetMode>('TIME');
  const [timeBudgetSec, setTimeBudgetSec] = useState(5);
  const [maxEvaluations, setMaxEvaluations] = useState(800);
  const [seed, setSeed] = useState('');
  const [blockBuild, setBlockBuild] = useState(true);
  const [solveMode, setSolveMode] = useState<SolveMode>('SINGLE');
  const [solveObjective, setSolveObjective] = useState<SolveObjective>('VOLUME');
  const [maxContainers, setMaxContainers] = useState(1);

  const [solving, setSolving] = useState(false);
  const [activeTaskId, setActiveTaskId] = useState<number | null>(null);
  const [showClip, setShowClip] = useState(false);
  const [rightTab, setRightTab] = useState<'step' | 'issues' | 'unplaced'>('step');
  const [banner, setBanner] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  // 3D 单件拖拽微调 + 实时碰撞/支撑校验状态
  const [editMode, setEditMode] = useState(false);
  const [snapMm, setSnapMm] = useState(10);
  const [draftPlacements, setDraftPlacements] = useState<Placement[]>([]);
  const [editHistory, setEditHistory] = useState<Placement[][]>([]);
  const [liveReport, setLiveReport] = useState<ValidationReport | null>(null);
  const [savingEdit, setSavingEdit] = useState(false);

  // 供 SceneManager 回调安全读取最新状态（避免闭包陈旧）
  const editModeRef = useRef(editMode);
  editModeRef.current = editMode;
  const currentPlanRef = useRef(currentPlan);
  currentPlanRef.current = currentPlan;
  const draftRef = useRef(draftPlacements);
  draftRef.current = draftPlacements;

  const currentOrder = useMemo(
    () => orders.find((o) => o.id === currentOrderId) ?? null,
    [orders, currentOrderId],
  );

  const showBanner = (type: 'ok' | 'err', text: string) => {
    setBanner({ type, text });
    window.setTimeout(() => setBanner(null), 4000);
  };

  /** 按物理装载顺序 (X ASC, Z ASC, Y ASC) 重排 seq 与 step，确保微调实时校验不误报 E08/E12 */
  const reorderForLoading = (list: Placement[], maxItemsPerStep: number): Placement[] => {
    const sorted = list
      .map((p) => ({ ...p }))
      .sort((a, b) => a.x - b.x || a.z - b.z || a.y - b.y || a.id.localeCompare(b.id));
    const cap = maxItemsPerStep > 0 ? maxItemsPerStep : 12;
    let step = 1;
    let count = 0;
    for (let i = 0; i < sorted.length; i++) {
      if (i > 0) {
        const prev = sorted[i - 1];
        const same =
          sorted[i].itemCode === prev.itemCode &&
          sorted[i].orient === prev.orient &&
          sorted[i].z === prev.z &&
          count < cap;
        if (!same) {
          step++;
          count = 0;
        }
      }
      count++;
      sorted[i].seq = i + 1;
      sorted[i].step = step;
    }
    return sorted;
  };

  /** 执行实时本地同源校验并同步 3D 颜色与高亮框 */
  const runLiveValidation = (nextPlacements: Placement[], focusItemId?: string | null) => {
    const plan = currentPlanRef.current;
    if (!plan) return null;
    const ordered = reorderForLoading(nextPlacements, plan.rules?.maxItemsPerStep ?? 12);
    const rep = validatePlanTS(plan.container, plan.rules, ordered, plan.items ?? []);
    setLiveReport(rep);
    sceneRef.current?.setIssues(rep.issues);
    if (focusItemId) {
      sceneRef.current?.setHighlightColor(pickHighlightColor(focusItemId, rep));
    }
    return rep;
  };

  // 同步当前订单的默认求解模式与目标
  useEffect(() => {
    if (!currentOrder) return;
    setSolveMode(currentOrder.mode);
    setSolveObjective(currentOrder.objective);
    setMaxContainers(currentOrder.maxContainers || 1);
  }, [currentOrder?.id]);

  // 初始化 3D 场景与动画控制器
  useEffect(() => {
    const el = canvasHostRef.current;
    if (!el) return;

    const sm = new SceneManager(el, {
      onPick: (p) => {
        setSelectedPlacement(p);
        if (editModeRef.current && p) {
          const rep = runLiveValidation(draftRef.current, p.id);
          sm.setSelected(p.id, pickHighlightColor(p.id, rep));
        } else {
          sm.setSelected(p?.id ?? null);
        }
      },
      onDragStart: () => {
        if (!editModeRef.current) return;
        const snapshot = draftRef.current.map((item) => ({ ...item }));
        setEditHistory((prev) => [...prev.slice(-29), snapshot]);
      },
      onDragChange: (updated) => {
        if (!editModeRef.current) return;
        const next = draftRef.current.map((item) => (item.id === updated.id ? { ...updated } : item));
        draftRef.current = next;
        setDraftPlacements(next);
        setSelectedPlacement({ ...updated });
        runLiveValidation(next, updated.id);
      },
      onDragEnd: (updated) => {
        if (!editModeRef.current) return;
        const next = draftRef.current.map((item) => (item.id === updated.id ? { ...updated } : item));
        draftRef.current = next;
        setDraftPlacements(next);
        setSelectedPlacement({ ...updated });
        runLiveValidation(next, updated.id);
      },
    });
    const ac = new AnimationController(
      (step, overrides) => sm.setCompletedStep(step, overrides),
      (snap) => setPlaybackSnapshot(snap),
    );
    sceneRef.current = sm;
    animRef.current = ac;

    return () => {
      ac.dispose();
      sm.dispose();
      sceneRef.current = null;
      animRef.current = null;
    };
  }, []);

  // 清理 SSE
  useEffect(() => {
    return () => {
      esRef.current?.close();
      esRef.current = null;
    };
  }, []);

  // 订单切换时加载历史方案组
  const loadSolutionsForOrder = async (orderId: number, autoSelectSetId?: number) => {
    try {
      const list = await api.listSolutions(orderId);
      setSolutions(list);
      const targetId =
        autoSelectSetId ??
        list.find((s) => s.adopted)?.id ??
        list[0]?.id ??
        null;
      if (targetId != null) {
        await selectSolutionSet(targetId);
      } else {
        setCurrentSolution(null);
        setCurrentPlan(null);
      }
    } catch (e: unknown) {
      showBanner('err', e instanceof Error ? e.message : '加载方案列表失败');
    }
  };

  const selectPlanById = async (planId: number) => {
    try {
      const fullPlan = await api.getPlan(planId);
      setCurrentPlan({
        ...fullPlan,
        placements: fullPlan.placements ?? [],
        issues: fullPlan.issues ?? [],
      });
    } catch (e: unknown) {
      showBanner('err', e instanceof Error ? e.message : '加载单箱明细失败');
    }
  };

  const selectSolutionSet = async (setId: number) => {
    try {
      const detail = await api.getSolution(setId);
      setCurrentSolution(detail);
      const firstPlan = detail.plans?.[0] ?? null;
      if (firstPlan) {
        await selectPlanById(firstPlan.planId);
      } else {
        setCurrentPlan(null);
      }
    } catch (e: unknown) {
      showBanner('err', e instanceof Error ? e.message : '加载方案详情失败');
    }
  };

  useEffect(() => {
    if (currentOrderId != null) {
      void loadSolutionsForOrder(currentOrderId);
    }
  }, [currentOrderId]);

  // 当前单箱方案切换 -> 退出微调模式并刷新 3D 场景与动画器
  useEffect(() => {
    const sm = sceneRef.current;
    const ac = animRef.current;
    setEditMode(false);
    setDraftPlacements([]);
    setEditHistory([]);
    setLiveReport(null);
    if (!sm || !ac || !currentPlan) return;
    sm.setEditMode(false);
    sm.loadPlan(currentPlan);
    sm.setColorMode(colorMode);
    sm.setGhostMode(ghostMode);
    ac.loadPlan(currentPlan.container, currentPlan.placements);
    setClip('x', 1);
    setClip('y', 1);
    setClip('z', 1);
  }, [currentPlan?.planId]);

  useEffect(() => {
    sceneRef.current?.setColorMode(colorMode);
  }, [colorMode]);

  useEffect(() => {
    sceneRef.current?.setGhostMode(ghostMode);
  }, [ghostMode]);

  useEffect(() => {
    animRef.current?.setSpeed(speed);
  }, [speed]);

  useEffect(() => {
    animRef.current?.setEnabled(animationEnabled);
  }, [animationEnabled]);

  useEffect(() => {
    sceneRef.current?.setClipping(clipX, clipY, clipZ);
  }, [clipX, clipY, clipZ]);

  useEffect(() => {
    sceneRef.current?.setSnapMm(snapMm);
  }, [snapMm]);

  // 键盘快捷键（§11.8：输入框聚焦时严格忽略；编辑模式下支持 Ctrl+Z 撤销）
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      if (editMode && (e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        handleUndoEdit();
        return;
      }
      const ac = animRef.current;
      if (!ac) return;
      if (e.code === 'Space' && !editMode) {
        e.preventDefault();
        ac.togglePlayPause();
      } else if (e.code === 'ArrowRight' && !editMode) {
        e.preventDefault();
        ac.nextStep();
      } else if (e.code === 'ArrowLeft' && !editMode) {
        e.preventDefault();
        ac.prevStep();
      } else if (e.code === 'Home' && !editMode) {
        e.preventDefault();
        ac.seekToStep(0);
      } else if (e.code === 'End' && !editMode) {
        e.preventDefault();
        ac.seekToStep(totalSteps);
      } else if (e.code === 'Escape') {
        setSelectedPlacement(null);
        sceneRef.current?.setSelected(null);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [totalSteps, editMode, editHistory]);

  // 3D 微调控制逻辑
  const enterEditMode = () => {
    if (!currentPlan) return;
    animRef.current?.pause();
    animRef.current?.seekToStep(totalSteps);
    const cloned = currentPlan.placements.map((p) => ({ ...p }));
    draftRef.current = cloned;
    setDraftPlacements(cloned);
    setEditHistory([]);
    setEditMode(true);
    sceneRef.current?.setEditMode(true);
    const rep = runLiveValidation(cloned, selectedPlacement?.id ?? null);
    if (selectedPlacement) {
      sceneRef.current?.setSelected(selectedPlacement.id, pickHighlightColor(selectedPlacement.id, rep));
    }
    showBanner('ok', '已进入 3D 微调模式：点击任意货物拖动手柄调整位置，系统实时校验碰撞与支撑');
  };

  const exitEditMode = () => {
    if (!currentPlan) return;
    setEditMode(false);
    setEditHistory([]);
    setLiveReport(null);
    setDraftPlacements([]);
    draftRef.current = [];
    sceneRef.current?.setEditMode(false);
    sceneRef.current?.syncAllPlacements(currentPlan.placements, currentPlan.issues ?? [], selectedPlacement?.id ?? null, 0xfacc15);
    if (selectedPlacement) {
      const orig = currentPlan.placements.find((p) => p.id === selectedPlacement.id) ?? null;
      setSelectedPlacement(orig);
    }
  };

  const applyManualItemEdit = (updated: Placement) => {
    if (!editMode) return;
    const prevSnap = draftRef.current.map((p) => ({ ...p }));
    setEditHistory((prev) => [...prev.slice(-29), prevSnap]);
    const next = draftRef.current.map((p) => (p.id === updated.id ? { ...updated } : p));
    draftRef.current = next;
    setDraftPlacements(next);
    setSelectedPlacement({ ...updated });
    const rep = runLiveValidation(next, updated.id);
    sceneRef.current?.syncEditedPlacement(updated, rep?.issues, pickHighlightColor(updated.id, rep));
  };

  const handleUndoEdit = () => {
    if (!editMode || editHistory.length === 0) return;
    const prevSnap = editHistory[editHistory.length - 1];
    setEditHistory((h) => h.slice(0, -1));
    draftRef.current = prevSnap;
    setDraftPlacements(prevSnap);
    const rep = runLiveValidation(prevSnap, selectedPlacement?.id ?? null);
    sceneRef.current?.syncAllPlacements(
      prevSnap,
      rep?.issues ?? [],
      selectedPlacement?.id ?? null,
      selectedPlacement ? pickHighlightColor(selectedPlacement.id, rep) : 0x10b981,
    );
    if (selectedPlacement) {
      const cur = prevSnap.find((p) => p.id === selectedPlacement.id) ?? null;
      setSelectedPlacement(cur ? { ...cur } : null);
    }
  };

  const handleResetEdit = () => {
    if (!editMode || !currentPlan) return;
    const prevSnap = draftRef.current.map((p) => ({ ...p }));
    setEditHistory((h) => [...h.slice(-29), prevSnap]);
    const orig = currentPlan.placements.map((p) => ({ ...p }));
    draftRef.current = orig;
    setDraftPlacements(orig);
    const rep = runLiveValidation(orig, selectedPlacement?.id ?? null);
    sceneRef.current?.syncAllPlacements(
      orig,
      rep?.issues ?? [],
      selectedPlacement?.id ?? null,
      selectedPlacement ? pickHighlightColor(selectedPlacement.id, rep) : 0x10b981,
    );
    if (selectedPlacement) {
      const cur = orig.find((p) => p.id === selectedPlacement.id) ?? null;
      setSelectedPlacement(cur ? { ...cur } : null);
    }
  };

  const handleDropSelected = () => {
    if (!editMode || !selectedPlacement) return;
    const z = computeDropZ(selectedPlacement, draftRef.current);
    if (z === selectedPlacement.z) return;
    applyManualItemEdit({ ...selectedPlacement, z });
  };

  const handleSaveManualEdit = async () => {
    if (!currentOrder || !currentSolution || !currentPlan || !editMode) return;
    if (liveReport && liveReport.errorCount > 0) {
      const ok = window.confirm(
        `当前微调方案存在 ${liveReport.errorCount} 项碰撞/支撑/越界错误，仍要保存为新的微调方案记录吗？`,
      );
      if (!ok) return;
    }
    setSavingEdit(true);
    try {
      const derived = await api.deriveSolution(
        currentSolution.id,
        `${currentSolution.name} (3D微调)`,
        [{ containerNo: currentPlan.containerNo, placements: draftRef.current }],
      );
      setEditMode(false);
      setEditHistory([]);
      setLiveReport(null);
      sceneRef.current?.setEditMode(false);
      await loadSolutionsForOrder(currentOrder.id, derived.id);
      showBanner(
        derived.errorCount === 0 ? 'ok' : 'err',
        `微调方案已保存（服务端校验：错误 ${derived.errorCount}，警告 ${derived.warningCount}）`,
      );
    } catch (e: unknown) {
      showBanner('err', e instanceof Error ? e.message : '保存微调方案失败');
    } finally {
      setSavingEdit(false);
    }
  };

  const activePlacements = editMode ? draftPlacements : currentPlan?.placements ?? [];

  const dirtyCount = useMemo(() => {
    if (!editMode || !currentPlan) return 0;
    const origMap = new Map(currentPlan.placements.map((p) => [p.id, p]));
    let cnt = 0;
    for (const p of draftPlacements) {
      const o = origMap.get(p.id);
      if (!o || o.x !== p.x || o.y !== p.y || o.z !== p.z || o.orient !== p.orient) cnt++;
    }
    return cnt;
  }, [editMode, currentPlan, draftPlacements]);

  // 步骤说明 & 前缀和统计
  const steps = useMemo(
    () => (currentPlan ? formatStepsLocal(currentPlan.container, activePlacements) : []),
    [currentPlan, activePlacements],
  );
  const prefixStats = useMemo(
    () => (currentPlan ? buildStepPrefixStats(currentPlan.container, activePlacements) : []),
    [currentPlan, activePlacements],
  );
  const displayStepNum = activeStep ?? completedStep;
  const activeStepInfo = useMemo(
    () => steps.find((s) => s.step === displayStepNum) ?? steps[0] ?? null,
    [steps, displayStepNum],
  );
  const currentStat = prefixStats[Math.min(completedStep, Math.max(0, prefixStats.length - 1))] ?? null;

  // 提交异步求解 + SSE 进度订阅
  const handleSubmitSolve = async () => {
    if (!currentOrder) return;
    esRef.current?.close();
    setSolving(true);
    setTaskProgress(null);
    try {
      const resp = await api.submitSolve(currentOrder.id, {
        orderRevision: currentOrder.revision,
        mode: solveMode,
        objective: solveObjective,
        maxContainers: solveMode === 'SINGLE' ? 1 : Math.max(1, maxContainers),
        budgetMode,
        timeBudgetSec: budgetMode === 'TIME' ? timeBudgetSec : undefined,
        maxEvaluations: budgetMode === 'EVALUATIONS' ? maxEvaluations : undefined,
        seed: seed.trim() || undefined,
        blockBuild,
      });
      setActiveTaskId(resp.taskId);

      const es = new EventSource(api.taskEventsUrl(resp.taskId));
      esRef.current = es;

      const handleUpdate = (ev: MessageEvent) => {
        try {
          const data = JSON.parse(ev.data) as TaskProgress;
          setTaskProgress(data);
        } catch {
          // ignore
        }
      };
      const finish = async (ev: MessageEvent, kind: 'done' | 'canceled' | 'failed') => {
        es.close();
        esRef.current = null;
        setSolving(false);
        setActiveTaskId(null);
        try {
          const data = JSON.parse(ev.data) as TaskProgress;
          setTaskProgress(data);
          if (kind === 'done' && data.setId) {
            const freshOrders = await api.listOrders();
            setOrders(freshOrders);
            await loadSolutionsForOrder(currentOrder.id, data.setId);
            showBanner('ok', `求解完成：利用率 ${(data.bestUtilization * 100).toFixed(2)}%`);
          } else if (kind === 'canceled') {
            showBanner('ok', '求解任务已取消');
            if (data.setId) await loadSolutionsForOrder(currentOrder.id, data.setId);
          } else {
            showBanner('err', data.errorMessage || '求解失败');
          }
        } catch {
          // ignore
        }
      };

      es.addEventListener('pending', handleUpdate);
      es.addEventListener('started', handleUpdate);
      es.addEventListener('progress', handleUpdate);
      es.addEventListener('best', handleUpdate);
      es.addEventListener('done', (ev) => void finish(ev as MessageEvent, 'done'));
      es.addEventListener('canceled', (ev) => void finish(ev as MessageEvent, 'canceled'));
      es.addEventListener('failed', (ev) => void finish(ev as MessageEvent, 'failed'));
      es.onerror = () => {
        es.close();
        esRef.current = null;
        void api.getTask(resp.taskId).then(async (t) => {
          setSolving(false);
          setActiveTaskId(null);
          if (t.status === 'SUCCEEDED' && t.resultSetId) {
            await loadSolutionsForOrder(currentOrder.id, t.resultSetId);
            showBanner('ok', '求解已完成');
          }
        });
      };
    } catch (e: unknown) {
      setSolving(false);
      setActiveTaskId(null);
      showBanner('err', e instanceof Error ? e.message : '提交求解失败');
    }
  };

  const handleCancelSolve = async () => {
    if (activeTaskId == null) return;
    try {
      await api.cancelTask(activeTaskId);
      showBanner('ok', '已发送取消指令，等待当前代数安全退出...');
    } catch (e: unknown) {
      showBanner('err', e instanceof Error ? e.message : '取消失败');
    }
  };

  const handleAdopt = async (setId: number, currentlyAdopted: boolean) => {
    if (!currentOrder) return;
    try {
      if (currentlyAdopted) {
        await api.cancelAdoption(currentOrder.id);
        showBanner('ok', '已取消采纳');
      } else {
        await api.adoptSolution(currentOrder.id, setId);
        showBanner('ok', '已采纳为正式执行方案');
      }
      const freshOrders = await api.listOrders();
      setOrders(freshOrders);
      await loadSolutionsForOrder(currentOrder.id, setId);
    } catch (e: unknown) {
      showBanner('err', e instanceof Error ? e.message : '操作失败');
    }
  };

  const handleDerive = async (setId: number) => {
    if (!currentOrder) return;
    try {
      const derived = await api.deriveSolution(setId);
      await loadSolutionsForOrder(currentOrder.id, derived.id);
      showBanner('ok', `已派生新方案：${derived.name}`);
    } catch (e: unknown) {
      showBanner('err', e instanceof Error ? e.message : '派生失败');
    }
  };

  const handleRevalidate = async (setId: number) => {
    if (!currentOrder) return;
    try {
      const rep = await api.revalidateSolution(setId);
      await loadSolutionsForOrder(currentOrder.id, setId);
      showBanner(
        rep.valid ? 'ok' : 'err',
        `独立校验完成：错误 ${rep.errorCount}，警告 ${rep.warningCount}${rep.fullyVerified ? '（完全验证）' : ''}`,
      );
    } catch (e: unknown) {
      showBanner('err', e instanceof Error ? e.message : '校验失败');
    }
  };

  const handleDeleteSolution = async (setId: number) => {
    if (!currentOrder) return;
    if (!window.confirm('确定删除该历史方案吗？')) return;
    try {
      await api.deleteSolution(setId);
      await loadSolutionsForOrder(currentOrder.id);
      showBanner('ok', '方案已删除');
    } catch (e: unknown) {
      showBanner('err', e instanceof Error ? e.message : '删除失败');
    }
  };

  const handleImportSolutionFile = async (file: File) => {
    if (!currentOrder) return;
    try {
      const raw = JSON.parse(await file.text()) as {
        name?: string;
        plans?: Plan[];
        placements?: Placement[];
        unplaced?: UnplacedItem[];
      };
      let plans: Plan[] = [];
      if (Array.isArray(raw.plans) && raw.plans.length > 0) {
        plans = raw.plans;
      } else if (Array.isArray(raw.placements)) {
        plans = [{ ...(raw as unknown as Plan), containerNo: (raw as unknown as Plan).containerNo || 1 }];
      }
      if (plans.length === 0) {
        showBanner('err', 'JSON 文件中未找到有效的 plans 或 placements 数据');
        return;
      }
      const res = await api.importSolution(currentOrder.id, {
        name: raw.name || `导入方案 (${file.name.replace(/\.json$/i, '')})`,
        plans,
        unplaced: raw.unplaced ?? [],
      });
      await loadSolutionsForOrder(currentOrder.id, res.solution.id);
      showBanner(
        res.report.valid ? 'ok' : 'err',
        `方案已导入并通过服务端校验：错误 ${res.report.errorCount}，警告 ${res.report.warningCount}`,
      );
    } catch (e: unknown) {
      showBanner('err', e instanceof Error ? `导入失败：${e.message}` : '导入 JSON 失败');
    }
  };

  const handleExportPng = () => {
    const url = sceneRef.current?.captureDataURL();
    if (!url || !currentPlan) return;
    const a = document.createElement('a');
    a.href = url;
    a.download = `packing-plan-${currentPlan.planId}-box${currentPlan.containerNo}.png`;
    a.click();
  };

  const handleExportPdf = () => {
    if (!currentPlan) return;
    const url = sceneRef.current?.captureDataURL();
    exportPlanPdf(currentPlan, steps, url);
  };

  const colorModes: { key: ColorMode; label: string }[] = [
    { key: 'TYPE', label: '按货型' },
    { key: 'LEVEL', label: '按堆叠' },
    { key: 'WEIGHT', label: '按重量' },
    { key: 'STEP', label: '按步骤' },
    { key: 'GROUP', label: '按分组' },
    { key: 'STATUS', label: '按校验状态' },
  ];

  const cameraPresets: { key: CameraPreset; label: string }[] = [
    { key: 'ISO', label: '等轴测' },
    { key: 'DOOR', label: '箱门正视' },
    { key: 'TOP', label: '俯视' },
    { key: 'SIDE', label: '侧视' },
  ];

  const allIssues = editMode && liveReport ? liveReport.issues : currentPlan?.issues ?? [];
  const selectedItemIssues = useMemo(
    () => (selectedPlacement ? allIssues.filter((i) => i.itemIds.includes(selectedPlacement.id)) : []),
    [allIssues, selectedPlacement?.id],
  );
  const allUnplaced = currentSolution?.unplaced ?? [];

  return (
    <div className="h-full flex overflow-hidden">
      {/* 左侧：订单选择 + 求解参数 + 历史方案 */}
      <aside className="w-80 border-r border-slate-200 bg-white flex flex-col shrink-0 overflow-hidden">
        <div className="p-3 border-b border-slate-200 space-y-2.5">
          <label className="block text-xs">
            <span className="text-slate-500 font-medium">当前订单</span>
            <select
              value={currentOrderId ?? ''}
              onChange={(e) => setCurrentOrderId(Number(e.target.value) || null)}
              className="mt-1 w-full px-2.5 py-1.5 rounded border border-slate-300 bg-white text-sm font-medium"
            >
              {orders.map((o) => (
                <option key={o.id} value={o.id}>
                  #{o.id} {o.name} (rev.{o.revision})
                </option>
              ))}
            </select>
          </label>

          {currentOrder && (
            <div className="text-[11px] text-slate-500 flex items-center justify-between">
              <span>{currentOrder.containerName}</span>
              <span>
                {currentOrder.itemTypeCount ?? 0} 种 / {currentOrder.totalQuantity ?? 0} 件
              </span>
            </div>
          )}

          {/* 求解参数 */}
          <div className="p-2.5 rounded-lg bg-slate-50 border border-slate-200 space-y-2 text-xs">
            <div className="grid grid-cols-2 gap-2">
              <label>
                <span className="text-slate-500">预算模式</span>
                <select
                  value={budgetMode}
                  onChange={(e) => setBudgetMode(e.target.value as BudgetMode)}
                  className="mt-0.5 w-full px-2 py-1 rounded border border-slate-300 bg-white"
                >
                  <option value="TIME">按时间 (TIME)</option>
                  <option value="EVALUATIONS">按评估次数 (确定性)</option>
                </select>
              </label>
              {budgetMode === 'TIME' ? (
                <label>
                  <span className="text-slate-500">时间预算 (秒)</span>
                  <input
                    type="number"
                    min={1}
                    max={120}
                    value={timeBudgetSec}
                    onChange={(e) => setTimeBudgetSec(Math.max(1, Number(e.target.value) || 3))}
                    className="mt-0.5 w-full px-2 py-1 rounded border border-slate-300 bg-white"
                  />
                </label>
              ) : (
                <label>
                  <span className="text-slate-500">最大评估次数</span>
                  <input
                    type="number"
                    min={100}
                    max={50000}
                    step={100}
                    value={maxEvaluations}
                    onChange={(e) => setMaxEvaluations(Math.max(100, Number(e.target.value) || 800))}
                    className="mt-0.5 w-full px-2 py-1 rounded border border-slate-300 bg-white"
                  />
                </label>
              )}
            </div>

            <div className="grid grid-cols-2 gap-2">
              <label>
                <span className="text-slate-500">模式</span>
                <select
                  value={solveMode}
                  onChange={(e) => setSolveMode(e.target.value as SolveMode)}
                  className="mt-0.5 w-full px-2 py-1 rounded border border-slate-300 bg-white"
                >
                  <option value="SINGLE">单箱 (SINGLE)</option>
                  <option value="MULTI">多箱 (MULTI)</option>
                </select>
              </label>
              <label>
                <span className="text-slate-500">优化目标</span>
                <select
                  value={solveObjective}
                  onChange={(e) => setSolveObjective(e.target.value as SolveObjective)}
                  className="mt-0.5 w-full px-2 py-1 rounded border border-slate-300 bg-white"
                >
                  <option value="VOLUME">最大体积</option>
                  <option value="VALUE">最高货值</option>
                </select>
              </label>
            </div>

            <div className="grid grid-cols-2 gap-2 items-end">
              <label>
                <span className="text-slate-500">随机种子 (可选)</span>
                <input
                  value={seed}
                  onChange={(e) => setSeed(e.target.value)}
                  placeholder="留空自动生成"
                  className="mt-0.5 w-full px-2 py-1 rounded border border-slate-300 bg-white font-mono"
                />
              </label>
              <label className="flex items-center gap-1.5 pb-1 cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={blockBuild}
                  onChange={(e) => setBlockBuild(e.target.checked)}
                />
                <span className="text-slate-700">启用整块成组</span>
              </label>
            </div>

            {solveMode === 'MULTI' && (
              <label className="block">
                <span className="text-slate-500">最大可用箱数</span>
                <input
                  type="number"
                  min={1}
                  max={20}
                  value={maxContainers}
                  onChange={(e) => setMaxContainers(Math.max(1, Number(e.target.value) || 2))}
                  className="mt-0.5 w-full px-2 py-1 rounded border border-slate-300 bg-white"
                />
              </label>
            )}

            <div className="flex gap-2 pt-1">
              {!solving ? (
                <button
                  onClick={() => void handleSubmitSolve()}
                  disabled={!currentOrder}
                  className="flex-1 py-1.5 rounded bg-blue-600 hover:bg-blue-700 disabled:opacity-50 text-white font-medium flex items-center justify-center gap-1.5 cursor-pointer"
                >
                  <Play className="w-3.5 h-3.5" /> 开始智能求解
                </button>
              ) : (
                <button
                  onClick={() => void handleCancelSolve()}
                  className="flex-1 py-1.5 rounded bg-red-600 hover:bg-red-700 text-white font-medium flex items-center justify-center gap-1.5 cursor-pointer"
                >
                  <Square className="w-3.5 h-3.5" /> 取消求解
                </button>
              )}
            </div>

            {/* 实时 SSE 求解进度 */}
            {taskProgress && (solving || taskProgress.status === 'RUNNING') && (
              <div className="p-2 rounded bg-blue-50 border border-blue-200 text-[11px] text-blue-900 space-y-1">
                <div className="flex justify-between font-medium">
                  <span>第 {taskProgress.generation} 代 · 评估 {taskProgress.evaluations} 次</span>
                  <span>{(taskProgress.elapsedMs / 1000).toFixed(1)}s</span>
                </div>
                <div className="flex justify-between">
                  <span>当前最优利用率：{(taskProgress.bestUtilization * 100).toFixed(2)}%</span>
                  <span>已装 {taskProgress.placedCount} 件</span>
                </div>
              </div>
            )}
          </div>
        </div>

        {/* 历史方案列表 */}
        <div className="px-3 py-2 border-b border-slate-100 flex items-center justify-between text-xs text-slate-600 font-medium">
          <span>历史方案 ({solutions.length})</span>
          {currentOrderId && (
            <div className="flex items-center gap-1">
              <label
                className="px-2 py-0.5 rounded border border-slate-200 hover:bg-slate-100 text-[11px] font-normal flex items-center gap-1 cursor-pointer"
                title="导入外部 JSON 方案并执行独立校验"
              >
                <Upload className="w-3 h-3" /> 导入
                <input
                  type="file"
                  accept=".json,application/json"
                  className="hidden"
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    if (f) void handleImportSolutionFile(f);
                    e.target.value = '';
                  }}
                />
              </label>
              <button
                onClick={() => void loadSolutionsForOrder(currentOrderId)}
                className="p-1 rounded hover:bg-slate-100 cursor-pointer"
                title="刷新方案列表"
              >
                <RefreshCw className="w-3.5 h-3.5" />
              </button>
            </div>
          )}
        </div>
        <div className="flex-1 overflow-y-auto divide-y divide-slate-100">
          {solutions.map((ss) => {
            const active = currentSolution?.id === ss.id;
            return (
              <div
                key={ss.id}
                onClick={() => void selectSolutionSet(ss.id)}
                className={`p-3 cursor-pointer transition ${
                  active ? 'bg-blue-50/80 border-l-2 border-l-blue-600' : 'hover:bg-slate-50'
                }`}
              >
                <div className="flex items-start justify-between gap-1">
                  <div className="text-xs font-semibold text-slate-900 truncate">{ss.name}</div>
                  <div className="flex items-center gap-1 shrink-0">
                    {ss.source === 'MANUAL' && (
                      <span className="text-[10px] px-1.5 py-0.5 rounded bg-indigo-100 text-indigo-800 font-medium">
                        微调
                      </span>
                    )}
                    {ss.adopted && (
                      <span className="text-[10px] px-1.5 py-0.5 rounded bg-emerald-100 text-emerald-800 font-medium">
                        已采纳
                      </span>
                    )}
                    {ss.outdated && (
                      <span
                        title="订单在求解后已被修改 (W06)"
                        className="text-[10px] px-1.5 py-0.5 rounded bg-amber-100 text-amber-800 font-medium"
                      >
                        已过期
                      </span>
                    )}
                  </div>
                </div>
                <div className="mt-1 flex items-center justify-between text-[11px] text-slate-600">
                  <span className="font-mono font-semibold text-blue-700">
                    {(ss.totalUtilization * 100).toFixed(2)}%
                  </span>
                  <span>
                    {ss.containerCount} 箱 · 装 {ss.totalPlaced} / 剩 {ss.totalUnplaced}
                  </span>
                </div>
                <div className="mt-1 flex items-center justify-between text-[10px] text-slate-400">
                  <span>
                    rev.{ss.orderRevision} · {ss.fullyVerified ? '完全验证' : `警告 ${ss.warningCount}`}
                  </span>
                  <span>{ss.errorCount > 0 ? `错误 ${ss.errorCount}` : '0 错误'}</span>
                </div>
                <div
                  className="mt-2 flex items-center gap-1 text-[11px]"
                  onClick={(e) => e.stopPropagation()}
                >
                  <button
                    onClick={() => void handleAdopt(ss.id, ss.adopted)}
                    className={`px-2 py-0.5 rounded border flex items-center gap-0.5 cursor-pointer ${
                      ss.adopted
                        ? 'border-emerald-300 bg-emerald-50 text-emerald-800'
                        : 'border-slate-300 bg-white hover:bg-slate-50 text-slate-700'
                    }`}
                  >
                    <Star className="w-3 h-3" /> {ss.adopted ? '取消采纳' : '采纳'}
                  </button>
                  <button
                    onClick={() => void handleDerive(ss.id)}
                    title="基于当前方案派生新版本"
                    className="p-1 rounded border border-slate-200 hover:bg-slate-100 text-slate-600 cursor-pointer"
                  >
                    <GitBranch className="w-3 h-3" />
                  </button>
                  <button
                    onClick={() => void handleRevalidate(ss.id)}
                    title="运行独立校验器重检"
                    className="p-1 rounded border border-slate-200 hover:bg-slate-100 text-slate-600 cursor-pointer"
                  >
                    <ShieldCheck className="w-3 h-3" />
                  </button>
                  <a
                    href={api.exportSolutionUrl(ss.id)}
                    title="导出整组方案 JSON"
                    className="p-1 rounded border border-slate-200 hover:bg-slate-100 text-slate-600"
                  >
                    <Download className="w-3 h-3" />
                  </a>
                  <button
                    onClick={() => void handleDeleteSolution(ss.id)}
                    title="删除方案"
                    className="p-1 rounded border border-slate-200 hover:bg-red-50 text-red-600 ml-auto cursor-pointer"
                  >
                    <Trash2 className="w-3 h-3" />
                  </button>
                </div>
              </div>
            );
          })}
          {solutions.length === 0 && (
            <div className="p-6 text-center text-xs text-slate-400">
              当前订单暂无方案，点击上方「开始智能求解」
            </div>
          )}
        </div>
      </aside>

      {/* 中间：3D 工作台视口 + 顶部工具栏 + 底部回放条 */}
      <section className="flex-1 flex flex-col min-w-0 bg-slate-100 relative">
        {banner && (
          <div
            className={`px-4 py-1.5 text-xs font-medium flex items-center gap-2 shrink-0 ${
              banner.type === 'ok' ? 'bg-emerald-600 text-white' : 'bg-red-600 text-white'
            }`}
          >
            {banner.type === 'ok' ? <CheckCircle2 className="w-4 h-4" /> : <AlertTriangle className="w-4 h-4" />}
            {banner.text}
          </div>
        )}

        {/* 顶部 3D 工具栏 */}
        <div className="px-3 py-2 bg-white border-b border-slate-200 flex flex-wrap items-center justify-between gap-2 text-xs shrink-0">
          {/* 多箱切换 Tabs */}
          <div className="flex items-center gap-1">
            {(currentSolution?.plans ?? []).map((p) => {
              const active = currentPlan?.planId === p.planId;
              return (
                <button
                  key={p.planId}
                  onClick={() => void selectPlanById(p.planId)}
                  className={`px-2.5 py-1 rounded font-medium cursor-pointer ${
                    active ? 'bg-blue-600 text-white' : 'bg-slate-100 hover:bg-slate-200 text-slate-700'
                  }`}
                >
                  箱 #{p.containerNo} ({(p.summary.utilization * 100).toFixed(1)}%)
                </button>
              );
            })}
            {!currentPlan && <span className="text-slate-400">未加载装箱方案</span>}
          </div>

          {/* 3D 微调 / 视角 / 配色 / 幽灵 / 剖切 / 导出 */}
          <div className="flex flex-wrap items-center gap-1.5">
            {currentPlan && (
              <button
                onClick={() => (editMode ? exitEditMode() : enterEditMode())}
                className={`px-2.5 py-1 rounded border font-medium flex items-center gap-1 cursor-pointer ${
                  editMode
                    ? 'border-indigo-600 bg-indigo-600 text-white shadow-xs'
                    : 'border-indigo-300 bg-indigo-50 hover:bg-indigo-100 text-indigo-700'
                }`}
                title="在 3D 视口内拖拽单件货物并实时校验碰撞与支撑"
              >
                <Move className="w-3.5 h-3.5" /> {editMode ? '退出 3D 微调' : '3D 微调'}
              </button>
            )}

            <div className="flex items-center rounded border border-slate-200 overflow-hidden">
              {cameraPresets.map((cp) => (
                <button
                  key={cp.key}
                  onClick={() => sceneRef.current?.setCameraPreset(cp.key)}
                  className="px-2 py-1 bg-white hover:bg-slate-100 text-slate-700 border-r last:border-r-0 border-slate-200 cursor-pointer"
                >
                  {cp.label}
                </button>
              ))}
            </div>

            <select
              value={colorMode}
              onChange={(e) => setColorMode(e.target.value as ColorMode)}
              className="px-2 py-1 rounded border border-slate-200 bg-white text-slate-700"
            >
              {colorModes.map((cm) => (
                <option key={cm.key} value={cm.key}>
                  {cm.label}
                </option>
              ))}
            </select>

            <button
              onClick={() => setGhostMode(!ghostMode)}
              className={`px-2 py-1 rounded border flex items-center gap-1 cursor-pointer ${
                ghostMode
                  ? 'border-blue-300 bg-blue-50 text-blue-700'
                  : 'border-slate-200 bg-white text-slate-600'
              }`}
              title="半透明显示尚未装入的货物轮廓"
            >
              <Eye className="w-3.5 h-3.5" /> 幽灵
            </button>

            <button
              onClick={() => setShowClip(!showClip)}
              className={`px-2 py-1 rounded border flex items-center gap-1 cursor-pointer ${
                showClip
                  ? 'border-blue-300 bg-blue-50 text-blue-700'
                  : 'border-slate-200 bg-white text-slate-600'
              }`}
              title="X/Y/Z 剖切平面"
            >
              <Scissors className="w-3.5 h-3.5" /> 剖切
            </button>

            {currentPlan && (
              <div className="flex items-center gap-1 pl-1 border-l border-slate-200">
                <a
                  href={api.exportPlanUrl(currentPlan.planId, 'json')}
                  className="p-1.5 rounded hover:bg-slate-100 text-slate-600"
                  title="导出 JSON"
                >
                  <Download className="w-3.5 h-3.5" />
                </a>
                <a
                  href={api.exportPlanUrl(currentPlan.planId, 'csv')}
                  className="p-1.5 rounded hover:bg-slate-100 text-slate-600"
                  title="导出 CSV"
                >
                  <FileSpreadsheet className="w-3.5 h-3.5" />
                </a>
                <button
                  onClick={handleExportPdf}
                  className="p-1.5 rounded hover:bg-slate-100 text-slate-600 cursor-pointer"
                  title="导出 PDF 指导单"
                >
                  <FileText className="w-3.5 h-3.5" />
                </button>
                <button
                  onClick={handleExportPng}
                  className="p-1.5 rounded hover:bg-slate-100 text-slate-600 cursor-pointer"
                  title="导出 3D 高清截图 (PNG)"
                >
                  <Camera className="w-3.5 h-3.5" />
                </button>
              </div>
            )}
          </div>
        </div>

        {/* 3D Canvas 容器 */}
        <div className="flex-1 relative min-h-0">
          <div ref={canvasHostRef} className="w-full h-full" />

          {/* 左上角统计浮层 */}
          {currentPlan && currentStat && (
            <div className="absolute top-3 left-3 bg-white/90 backdrop-blur border border-slate-200 rounded-lg px-3 py-2 text-xs shadow-sm pointer-events-none space-y-0.5">
              <div className="font-semibold text-slate-800">
                {currentPlan.container.name} · 箱 #{currentPlan.containerNo}
              </div>
              <div className="text-slate-600 flex gap-3">
                <span>
                  利用率：<strong className="text-blue-700">{(currentStat.utilization * 100).toFixed(2)}%</strong>
                </span>
                <span>
                  已装：<strong>{currentStat.placedCount}</strong> / {activePlacements.length} 件
                </span>
                <span>
                  累计重：<strong>{currentStat.totalWeightKg.toFixed(1)} kg</strong>
                  {currentStat.hasUnknownWeight ? '*' : ''}
                </span>
              </div>
              {currentPlan.summary.cog && (
                <div className="text-[11px] text-slate-500">
                  整箱重心：X {currentPlan.summary.cog.x} / Y {currentPlan.summary.cog.y} / Z {currentPlan.summary.cog.z} mm
                </div>
              )}
            </div>
          )}

          {/* 右上角 3D 微调实时碰撞/支撑校验浮层 HUD */}
          {editMode && currentPlan && (
            <div className="absolute top-3 right-3 bg-white/95 backdrop-blur border border-indigo-300 rounded-lg p-3 w-80 shadow-md text-xs space-y-2">
              <div className="flex items-center justify-between">
                <div className="font-semibold text-indigo-900 flex items-center gap-1.5">
                  <Move className="w-3.5 h-3.5 text-indigo-600" />
                  3D 微调模式 {dirtyCount > 0 && <span className="text-[10px] px-1.5 py-0.5 rounded bg-indigo-100">已改 {dirtyCount} 件</span>}
                </div>
                <button
                  onClick={exitEditMode}
                  className="p-0.5 rounded hover:bg-slate-100 text-slate-400 hover:text-slate-700 cursor-pointer"
                  title="退出微调"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>

              {/* 实时校验状态条 */}
              {liveReport && (
                <div
                  className={`px-2.5 py-1.5 rounded border flex items-center justify-between font-medium ${
                    liveReport.errorCount === 0
                      ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                      : 'bg-red-50 border-red-200 text-red-800'
                  }`}
                >
                  <span className="flex items-center gap-1">
                    {liveReport.errorCount === 0 ? (
                      <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600" />
                    ) : (
                      <ShieldAlert className="w-3.5 h-3.5 text-red-600" />
                    )}
                    {liveReport.errorCount === 0
                      ? '实时碰撞与支撑校验通过'
                      : `检测到 ${liveReport.errorCount} 项冲突/支撑违规`}
                  </span>
                  {liveReport.warningCount > 0 && (
                    <span className="text-[10px] text-amber-700">警告 {liveReport.warningCount}</span>
                  )}
                </div>
              )}

              {/* 当前选中件的实时违规提示 */}
              {selectedPlacement && selectedItemIssues.length > 0 && (
                <div className="space-y-1 max-h-24 overflow-y-auto">
                  {selectedItemIssues.slice(0, 4).map((iss, i) => (
                    <div
                      key={i}
                      className={`px-2 py-1 rounded text-[11px] ${
                        iss.level === 'ERROR' ? 'bg-red-50 text-red-800' : 'bg-amber-50 text-amber-800'
                      }`}
                    >
                      <span className="font-mono font-semibold">[{iss.code}]</span> {iss.message}
                    </div>
                  ))}
                </div>
              )}

              {/* 吸附步长与快捷操作 */}
              <div className="flex items-center justify-between gap-2 pt-1 border-t border-slate-100">
                <label className="flex items-center gap-1 text-[11px] text-slate-600">
                  <span>网格吸附</span>
                  <select
                    value={snapMm}
                    onChange={(e) => setSnapMm(Number(e.target.value))}
                    className="px-1.5 py-0.5 rounded border border-slate-300 bg-white font-mono"
                  >
                    <option value={1}>1mm</option>
                    <option value={10}>10mm</option>
                    <option value={50}>50mm</option>
                    <option value={100}>100mm</option>
                  </select>
                </label>
                <div className="flex items-center gap-1">
                  <button
                    onClick={handleUndoEdit}
                    disabled={editHistory.length === 0}
                    className="px-2 py-1 rounded border border-slate-200 hover:bg-slate-100 disabled:opacity-40 text-slate-700 flex items-center gap-1 cursor-pointer"
                    title="撤销上一步 (Ctrl+Z)"
                  >
                    <Undo2 className="w-3 h-3" /> 撤销
                  </button>
                  <button
                    onClick={handleResetEdit}
                    disabled={dirtyCount === 0}
                    className="px-2 py-1 rounded border border-slate-200 hover:bg-slate-100 disabled:opacity-40 text-slate-700 flex items-center gap-1 cursor-pointer"
                    title="还原为原方案坐标"
                  >
                    <RotateCcw className="w-3 h-3" /> 重置
                  </button>
                </div>
              </div>

              <div className="flex items-center gap-2">
                {colorMode !== 'STATUS' && (
                  <button
                    onClick={() => setColorMode('STATUS')}
                    className="px-2 py-1.5 rounded border border-slate-300 hover:bg-slate-50 text-slate-700 text-[11px] cursor-pointer"
                    title="切换到校验状态着色，高亮全部碰撞与受影响货物"
                  >
                    高亮冲突件
                  </button>
                )}
                <button
                  onClick={() => void handleSaveManualEdit()}
                  disabled={savingEdit || dirtyCount === 0}
                  className="flex-1 py-1.5 rounded bg-indigo-600 hover:bg-indigo-700 disabled:opacity-50 text-white font-medium flex items-center justify-center gap-1 cursor-pointer"
                >
                  <Save className="w-3.5 h-3.5" /> {savingEdit ? '保存校验中...' : '保存为微调方案'}
                </button>
              </div>
            </div>
          )}

          {/* 右下角剖切控制面板 */}
          {showClip && (
            <div className="absolute bottom-3 right-3 bg-white/95 backdrop-blur border border-slate-200 rounded-lg p-3 w-56 shadow text-xs space-y-2">
              <div className="flex items-center justify-between font-medium text-slate-700">
                <span>三维剖切平面</span>
                <button
                  onClick={() => {
                    setClip('x', 1);
                    setClip('y', 1);
                    setClip('z', 1);
                  }}
                  className="text-blue-600 hover:underline cursor-pointer"
                >
                  重置
                </button>
              </div>
              <label className="block">
                <span className="text-slate-500">X 纵深 ({Math.round(clipX * 100)}%)</span>
                <input
                  type="range"
                  min={0.05}
                  max={1}
                  step={0.01}
                  value={clipX}
                  onChange={(e) => setClip('x', Number(e.target.value))}
                  className="w-full"
                />
              </label>
              <label className="block">
                <span className="text-slate-500">Y 宽度 ({Math.round(clipY * 100)}%)</span>
                <input
                  type="range"
                  min={0.05}
                  max={1}
                  step={0.01}
                  value={clipY}
                  onChange={(e) => setClip('y', Number(e.target.value))}
                  className="w-full"
                />
              </label>
              <label className="block">
                <span className="text-slate-500">Z 高度 ({Math.round(clipZ * 100)}%)</span>
                <input
                  type="range"
                  min={0.05}
                  max={1}
                  step={0.01}
                  value={clipZ}
                  onChange={(e) => setClip('z', Number(e.target.value))}
                  className="w-full"
                />
              </label>
            </div>
          )}
        </div>

        {/* 底部播放控制条 */}
        <div className="px-4 py-2.5 bg-white border-t border-slate-200 flex items-center gap-3 text-xs shrink-0">
          <div className="flex items-center gap-1">
            <button
              disabled={editMode}
              onClick={() => animRef.current?.seekToStep(0)}
              className="p-1.5 rounded hover:bg-slate-100 disabled:opacity-40 text-slate-700 cursor-pointer"
              title="回到起点 (Home)"
            >
              <SkipBack className="w-4 h-4" />
            </button>
            <button
              disabled={editMode}
              onClick={() => animRef.current?.prevStep()}
              className="p-1.5 rounded hover:bg-slate-100 disabled:opacity-40 text-slate-700 cursor-pointer"
              title="上一步 (←)"
            >
              <ChevronLeft className="w-4 h-4" />
            </button>
            <button
              disabled={editMode}
              onClick={() => animRef.current?.togglePlayPause()}
              className="px-3 py-1.5 rounded bg-blue-600 hover:bg-blue-700 disabled:opacity-40 text-white font-medium flex items-center gap-1 cursor-pointer"
              title="播放 / 暂停 (Space)"
            >
              {playbackMode === 'PLAYING' ? <Pause className="w-3.5 h-3.5" /> : <Play className="w-3.5 h-3.5" />}
              {playbackMode === 'PLAYING' ? '暂停' : '播放'}
            </button>
            <button
              disabled={editMode}
              onClick={() => animRef.current?.nextStep()}
              className="p-1.5 rounded hover:bg-slate-100 disabled:opacity-40 text-slate-700 cursor-pointer"
              title="下一步 (→)"
            >
              <ChevronRight className="w-4 h-4" />
            </button>
            <button
              disabled={editMode}
              onClick={() => animRef.current?.seekToStep(totalSteps)}
              className="p-1.5 rounded hover:bg-slate-100 disabled:opacity-40 text-slate-700 cursor-pointer"
              title="跳至完成 (End)"
            >
              <SkipForward className="w-4 h-4" />
            </button>
          </div>

          <input
            type="range"
            disabled={editMode}
            min={0}
            max={Math.max(0, totalSteps)}
            value={completedStep}
            onChange={(e) => animRef.current?.seekToStep(Number(e.target.value))}
            className="flex-1"
          />

          <span className="font-mono text-slate-700 w-20 text-right">
            步 {displayStepNum}/{totalSteps}
          </span>

          <select
            disabled={editMode}
            value={speed}
            onChange={(e) => setSpeed(Number(e.target.value))}
            className="px-2 py-1 rounded border border-slate-200 bg-white disabled:opacity-40"
          >
            <option value={0.5}>0.5x</option>
            <option value={1}>1x</option>
            <option value={2}>2x</option>
            <option value={4}>4x</option>
          </select>

          <label className="flex items-center gap-1 text-slate-600 cursor-pointer select-none">
            <input
              type="checkbox"
              disabled={editMode}
              checked={animationEnabled}
              onChange={(e) => setAnimationEnabled(e.target.checked)}
            />
            动画
          </label>
        </div>
      </section>

      {/* 右侧：步骤指导 / 选中货物与精调面板 / 校验与未装载 */}
      <aside className="w-80 border-l border-slate-200 bg-white flex flex-col shrink-0 overflow-hidden">
        <div className="flex border-b border-slate-200 text-xs font-medium shrink-0">
          <button
            onClick={() => setRightTab('step')}
            className={`flex-1 py-2.5 text-center cursor-pointer ${
              rightTab === 'step' ? 'text-blue-600 border-b-2 border-blue-600' : 'text-slate-500'
            }`}
          >
            <Layers className="w-3.5 h-3.5 inline mr-1" />
            步骤指导
          </button>
          <button
            onClick={() => setRightTab('issues')}
            className={`flex-1 py-2.5 text-center cursor-pointer ${
              rightTab === 'issues' ? 'text-blue-600 border-b-2 border-blue-600' : 'text-slate-500'
            }`}
          >
            <ShieldAlert className="w-3.5 h-3.5 inline mr-1" />
            校验 ({allIssues.length})
          </button>
          <button
            onClick={() => setRightTab('unplaced')}
            className={`flex-1 py-2.5 text-center cursor-pointer ${
              rightTab === 'unplaced' ? 'text-blue-600 border-b-2 border-blue-600' : 'text-slate-500'
            }`}
          >
            未装 ({allUnplaced.length})
          </button>
        </div>

        <div className="flex-1 overflow-y-auto p-3 space-y-3 text-xs">
          {rightTab === 'step' && (
            <>
              {/* 选中货物详情 + 3D 精调控件 */}
              {selectedPlacement && (
                <div
                  className={`p-3 rounded-lg border space-y-2 ${
                    editMode ? 'bg-indigo-50/60 border-indigo-200' : 'bg-slate-50 border-slate-200'
                  }`}
                >
                  <div className="flex items-center justify-between">
                    <span className="font-semibold text-slate-900">选中货物：{selectedPlacement.id}</span>
                    <button
                      onClick={() => {
                        setSelectedPlacement(null);
                        sceneRef.current?.setSelected(null);
                      }}
                      className="text-slate-400 hover:text-slate-700 cursor-pointer"
                    >
                      取消
                    </button>
                  </div>

                  {editMode ? (
                    <div className="space-y-2">
                      <div className="grid grid-cols-3 gap-1.5 text-[11px]">
                        <label>
                          <span className="text-slate-500">X 纵深(mm)</span>
                          <input
                            type="number"
                            step={snapMm}
                            value={selectedPlacement.x}
                            onChange={(e) =>
                              applyManualItemEdit({
                                ...selectedPlacement,
                                x: Math.round(Number(e.target.value) || 0),
                              })
                            }
                            className="mt-0.5 w-full px-1.5 py-1 rounded border border-slate-300 bg-white font-mono"
                          />
                        </label>
                        <label>
                          <span className="text-slate-500">Y 左右(mm)</span>
                          <input
                            type="number"
                            step={snapMm}
                            value={selectedPlacement.y}
                            onChange={(e) =>
                              applyManualItemEdit({
                                ...selectedPlacement,
                                y: Math.round(Number(e.target.value) || 0),
                              })
                            }
                            className="mt-0.5 w-full px-1.5 py-1 rounded border border-slate-300 bg-white font-mono"
                          />
                        </label>
                        <label>
                          <span className="text-slate-500">Z 高度(mm)</span>
                          <input
                            type="number"
                            min={0}
                            step={snapMm}
                            value={selectedPlacement.z}
                            onChange={(e) =>
                              applyManualItemEdit({
                                ...selectedPlacement,
                                z: Math.max(0, Math.round(Number(e.target.value) || 0)),
                              })
                            }
                            className="mt-0.5 w-full px-1.5 py-1 rounded border border-slate-300 bg-white font-mono"
                          />
                        </label>
                      </div>

                      <div className="flex items-center gap-2">
                        <label className="flex-1 text-[11px]">
                          <span className="text-slate-500">摆放姿态</span>
                          <select
                            value={selectedPlacement.orient}
                            onChange={(e) =>
                              applyManualItemEdit(
                                rotatePlacementOrient(
                                  selectedPlacement,
                                  e.target.value as Orientation,
                                  currentPlan?.items,
                                ),
                              )
                            }
                            className="mt-0.5 w-full px-1.5 py-1 rounded border border-slate-300 bg-white font-mono"
                          >
                            {ALL_ORIENTATIONS.map((o) => (
                              <option key={o} value={o}>
                                {o}
                              </option>
                            ))}
                          </select>
                        </label>
                        <button
                          onClick={handleDropSelected}
                          className="mt-4 px-2.5 py-1 rounded bg-emerald-600 hover:bg-emerald-700 text-white text-[11px] font-medium flex items-center gap-1 cursor-pointer"
                          title="自动下落贴合至箱底或下方最高支撑面"
                        >
                          <ArrowDownToLine className="w-3.5 h-3.5" /> 一键落地
                        </button>
                      </div>

                      <div className="text-[11px] text-slate-600 flex justify-between">
                        <span>尺寸：{selectedPlacement.l}×{selectedPlacement.w}×{selectedPlacement.h} mm</span>
                        <span>标签：{selectedPlacement.levelTag}</span>
                      </div>
                    </div>
                  ) : (
                    <div className="grid grid-cols-2 gap-1 text-[11px] text-slate-600">
                      <span>坐标 (mm)：({selectedPlacement.x}, {selectedPlacement.y}, {selectedPlacement.z})</span>
                      <span>尺寸 (mm)：{selectedPlacement.l}×{selectedPlacement.w}×{selectedPlacement.h}</span>
                      <span>姿态：{selectedPlacement.orient}</span>
                      <span>标签：{selectedPlacement.levelTag} / {selectedPlacement.priority}</span>
                      <span>单重：{selectedPlacement.weightKg == null ? '未知' : `${selectedPlacement.weightKg} kg`}</span>
                      <span>承压：{selectedPlacement.maxLoadKg == null ? '不限' : `${selectedPlacement.maxLoadKg} kg`}</span>
                      <span>序号 / 步骤：#{selectedPlacement.seq} / 步 {selectedPlacement.step}</span>
                      <span>分组：{selectedPlacement.groupCode || '-'}</span>
                    </div>
                  )}
                </div>
              )}

              {activeStepInfo ? (
                <div className="p-3 rounded-lg bg-blue-50/70 border border-blue-200 space-y-2">
                  <div className="flex items-center justify-between">
                    <span className="font-semibold text-blue-900">
                      第 {activeStepInfo.step} / {activeStepInfo.totalSteps} 步
                    </span>
                    <span className="font-mono text-[11px] px-1.5 py-0.5 rounded bg-blue-100 text-blue-800">
                      {activeStepInfo.itemCode} × {activeStepInfo.quantity}
                    </span>
                  </div>
                  <p className="text-slate-700 leading-relaxed">{activeStepInfo.description}</p>
                  <div className="grid grid-cols-2 gap-1.5 text-[11px] text-slate-600 pt-1 border-t border-blue-200/70">
                    <span>距箱门：{activeStepInfo.distanceDoorMm} mm</span>
                    <span>距地面：{activeStepInfo.distanceFloorMm} mm</span>
                    <span>距左侧：{activeStepInfo.distanceLeftMm} mm</span>
                    <span>距右侧：{activeStepInfo.distanceRightMm} mm</span>
                  </div>
                  {activeStepInfo.warnings.length > 0 && (
                    <div className="pt-1 space-y-1">
                      {activeStepInfo.warnings.map((w, i) => (
                        <div key={i} className="text-[11px] text-amber-800 bg-amber-50 px-2 py-1 rounded">
                          ⚠ {w}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              ) : (
                <div className="text-slate-400 text-center py-6">暂无步骤指导</div>
              )}

              {/* 全部步骤快速跳转列表 */}
              {steps.length > 0 && (
                <div className="space-y-1">
                  <div className="text-[11px] font-medium text-slate-500">全部装载步骤（点击跳转）</div>
                  <div className="max-h-64 overflow-y-auto divide-y divide-slate-100 border border-slate-200 rounded">
                    {steps.map((st) => (
                      <button
                        key={st.step}
                        disabled={editMode}
                        onClick={() => animRef.current?.seekToStep(st.step)}
                        className={`w-full text-left px-2.5 py-1.5 flex items-center justify-between hover:bg-slate-50 disabled:opacity-50 cursor-pointer ${
                          displayStepNum === st.step ? 'bg-blue-50 text-blue-800 font-medium' : 'text-slate-700'
                        }`}
                      >
                        <span>
                          步 {st.step}: {st.itemCode} × {st.quantity}
                        </span>
                        <span className="text-[11px] text-slate-400 font-mono">{st.orient}</span>
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </>
          )}

          {rightTab === 'issues' && (
            <div className="space-y-2">
              {allIssues.length === 0 ? (
                <div className="p-4 rounded bg-emerald-50 text-emerald-800 text-center">
                  <CheckCircle2 className="w-5 h-5 mx-auto mb-1" />
                  独立校验器检测通过，0 错误 0 警告
                </div>
              ) : (
                allIssues.map((iss, idx) => (
                  <div
                    key={idx}
                    className={`p-2.5 rounded border ${
                      iss.level === 'ERROR'
                        ? 'bg-red-50 border-red-200 text-red-900'
                        : 'bg-amber-50 border-amber-200 text-amber-900'
                    }`}
                  >
                    <div className="flex items-center justify-between font-mono font-semibold text-[11px]">
                      <span>{iss.code}</span>
                      <span>{iss.level}</span>
                    </div>
                    <p className="mt-1 text-slate-800">{iss.message}</p>
                    {iss.itemIds.length > 0 && (
                      <div className="mt-1.5 flex flex-wrap gap-1">
                        {iss.itemIds.slice(0, 8).map((id) => (
                          <button
                            key={id}
                            onClick={() => {
                              const found = activePlacements.find((p) => p.id === id) ?? null;
                              setSelectedPlacement(found ? { ...found } : null);
                              sceneRef.current?.setSelected(
                                id,
                                editMode ? pickHighlightColor(id, liveReport) : 0xfacc15,
                              );
                            }}
                            className="px-1.5 py-0.5 rounded bg-white/80 border border-current text-[10px] font-mono cursor-pointer"
                          >
                            {id}
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                ))
              )}
            </div>
          )}

          {rightTab === 'unplaced' && (
            <div className="space-y-2">
              {allUnplaced.length === 0 ? (
                <div className="p-4 rounded bg-emerald-50 text-emerald-800 text-center">
                  所有货物已全部装入！
                </div>
              ) : (
                allUnplaced.map((u, idx) => (
                  <div key={idx} className="p-2.5 rounded border border-slate-200 bg-slate-50 space-y-1">
                    <div className="flex items-center justify-between">
                      <span className="font-semibold text-slate-900">
                        {u.itemCode} · {u.itemName}
                      </span>
                      <span className="font-mono text-red-600 font-semibold">× {u.quantity}</span>
                    </div>
                    <div className="flex items-center gap-1.5 text-[10px]">
                      <span className="px-1.5 py-0.5 rounded bg-slate-200 text-slate-700 font-mono">
                        {u.reasonCode}
                      </span>
                      {u.priority === 'MUST' && (
                        <span className="px-1.5 py-0.5 rounded bg-red-100 text-red-700 font-medium">必装</span>
                      )}
                      {u.provenImpossible && (
                        <span className="px-1.5 py-0.5 rounded bg-amber-100 text-amber-800">单箱不可装</span>
                      )}
                    </div>
                    <p className="text-[11px] text-slate-600">{u.reasonMessage}</p>
                  </div>
                ))
              )}
            </div>
          )}
        </div>
      </aside>
    </div>
  );
}
