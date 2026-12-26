import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowDownToLine,
  Box,
  Calculator,
  Camera,
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Crosshair,
  Download,
  Eye,
  EyeOff,
  FileCode2,
  FileText,
  Focus,
  Grid2x2,
  Layers,
  Maximize,
  Move,
  PanelLeftClose,
  PanelLeftOpen,
  PanelRightClose,
  PanelRightOpen,
  Pause,
  Play,
  RotateCcw,
  RotateCw,
  Route,
  Save,
  Scissors,
  Search,
  Settings,
  ShieldCheck,
  SkipBack,
  SkipForward,
  Smartphone,
  Square,
  Star,
  Trash2,
  Undo2,
  Upload,
  Video,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import { api } from '../api/client';
import { AnimationController } from '../anim/AnimationController';
import type { LayerFilterMode, SupportAnalysis } from '../render/CargoRenderer';
import { getItemColorHex } from '../render/palette';
import { SceneManager } from '../render/SceneManager';
import { formatStepsLocal } from '../steps/stepFormatter';
import { useAppStore } from '../store/useAppStore';
import {
  type BudgetMode,
  type CameraPreset,
  type ColorMode,
  type ContainerDisplayMode,
  type HoverInfo,
  type OrderItem,
  type PathDisplayMode,
  type Plan,
  type Placement,
  type PrecheckResult,
  type SolveMode,
  type SolveObjective,
  type TaskProgress,
  type UnplacedItem,
  type ValidationReport,
} from '../types';
import {
  detectSupportedVideoMime,
  startCanvasVideoRecording,
  type VideoRecorderHandle,
} from '../utils/recordVideo';
import {
  computeDropZ,
  reorderForLoading,
  summarizePhysicsError,
  trySafeAddUnplacedItem,
  trySafeMovePlacement,
  trySafeRemovePlacement,
  trySafeRotatePlacement,
  trySafeSlidePlacement,
  trySafeSwapPlacements,
  type SafeEditResult,
  type SnapDirection,
} from '../utils/safeEdit';
import { validatePlanTS } from '../validator/validator';
import { PlanarDrawingView } from './PlanarDrawingView';

const UNPLACED_REASON_LABELS: Record<string, string> = {
  TOO_LARGE: '货物大于箱体或无法通过箱门',
  OVERWEIGHT: '超过当前可用载重',
  RULE_CONFLICT: '物理或层级规则冲突',
  UNREACHABLE: '目标空间存在但路径不可达',
  NO_SPACE: '当前搜索未找到合法空间',
  MAX_CONTAINERS: '已达到最大箱数',
  TIME_LIMIT: '求解预算耗尽',
  CANCELED: '任务取消，搜索未完成',
};

type LeftTab = 'cargo' | 'display' | 'clip';
type RightTab = 'stats' | 'detail' | 'unplaced' | 'issues';

/** 独立 3D 悬停浮层：通过 ref 推送更新，避免 30Hz 鼠标扫过货物时触发 3000 行工作台整页重渲染 */
function SceneHoverTooltip({
  subscribe,
  disabled,
  getHostWidth,
}: {
  subscribe: (setter: (info: HoverInfo | null) => void) => () => void;
  disabled: boolean;
  getHostWidth: () => number;
}) {
  const [info, setInfo] = useState<HoverInfo | null>(null);
  useEffect(() => subscribe(setInfo), [subscribe]);
  if (!info || disabled) return null;
  return (
    <div
      className="pointer-events-none absolute z-30 ind-panel border rounded-md shadow-md px-2.5 py-2 text-xs tabular-nums min-w-[160px]"
      style={{
        left: Math.min(info.screenX + 14, getHostWidth() - 190),
        top: Math.max(12, info.screenY - 10),
      }}
    >
      <div className="font-semibold">{info.placement.id}</div>
      <div className="ind-text-secondary">
        {info.placement.l}×{info.placement.w}×{info.placement.h} mm
      </div>
      <div className="ind-text-secondary">
        {info.placement.weightKg == null ? '重量未知' : `${info.placement.weightKg} kg`} ·{' '}
        {info.placement.levelTag} · 第 {info.placement.step} 步
      </div>
    </div>
  );
}

export function WorkbenchView({ isActive = true }: { isActive?: boolean }) {
  const {
    theme,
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
    selectedIds,
    setSelectedIds,
    highlightedItemCode,
    setHighlightedItemCode,
    hiddenItemCodes,
    toggleHiddenItemCode,
    clearHiddenItemCodes,
    taskProgress,
    setTaskProgress,
    colorMode,
    setColorMode,
    containerMode,
    setContainerMode,
    showEdges,
    setShowEdges,
    showGrid,
    setShowGrid,
    showAxes,
    setShowAxes,
    showDimensions,
    setShowDimensions,
    showCog,
    setShowCog,
    showTargetOutline,
    setShowTargetOutline,
    pathMode,
    setPathMode,
    ghostMode,
    setGhostMode,
    cameraMode,
    setCameraMode,
    animationEnabled,
    setAnimationEnabled,
    speed,
    setSpeed,
    completedStep,
    activeStep,
    totalSteps,
    playbackMode,
    arrivedCount,
    setPlaybackSnapshot,
    clipX,
    clipY,
    clipZ,
    setClip,
    resetClip,
    leftPanelWidth,
    setLeftPanelWidth,
    rightPanelWidth,
    setRightPanelWidth,
    leftPanelCollapsed,
    setLeftPanelCollapsed,
    rightPanelCollapsed,
    setRightPanelCollapsed,
    fieldMode,
    setFieldMode,
    boxViewStates,
    saveBoxViewState,
    ruleSet,
    pendingSolveOrderId,
    setPendingSolveOrderId,
  } = useAppStore();

  const mountRef = useRef<HTMLDivElement | null>(null);
  const sceneHostRef = useRef<HTMLDivElement | null>(null);
  const sceneRef = useRef<SceneManager | null>(null);
  const animRef = useRef<AnimationController | null>(null);
  const sseRef = useRef<EventSource | null>(null);
  const pollTimerRef = useRef<number | null>(null);
  const recorderRef = useRef<VideoRecorderHandle | null>(null);
  const importSolutionRef = useRef<HTMLInputElement | null>(null);
  const exportMenuRef = useRef<HTMLDivElement | null>(null);
  const hoverSetterRef = useRef<((info: HoverInfo | null) => void) | null>(null);
  const orderReqSeqRef = useRef(0);
  const planReqSeqRef = useRef(0);

  // 面板 Tab 与搜索
  const [leftTab, setLeftTab] = useState<LeftTab>('cargo');
  const [rightTab, setRightTab] = useState<RightTab>('stats');
  const [viewportMode, setViewportMode] = useState<'3D' | '2D'>('3D');
  const [cargoSearch, setCargoSearch] = useState('');
  const [showExportMenu, setShowExportMenu] = useState(false);
  const [toastMsg, setToastMsg] = useState<string | null>(null);
  const [webglError, setWebglError] = useState<string | null>(null);
  const [isRecording, setIsRecording] = useState(false);

  const subscribeHover = useMemo(
    () => (setter: (info: HoverInfo | null) => void) => {
      hoverSetterRef.current = setter;
      return () => {
        if (hoverSetterRef.current === setter) hoverSetterRef.current = null;
      };
    },
    [],
  );

  // 分层查看（§16.3）与孤立查看（§15.7）
  const [layerFilterZ, setLayerFilterZ] = useState<number | null>(null);
  const [layerFilterMode, setLayerFilterMode] = useState<LayerFilterMode>('EXACT');
  const [isolatedIds, setIsolatedIds] = useState<string[] | null>(null);

  // 求解配置与预检弹窗（§8.2）及采用方案二次确认弹窗（§9.3）
  const [showSolveConfig, setShowSolveConfig] = useState(false);
  const [precheckModal, setPrecheckModal] = useState<PrecheckResult | null>(null);
  const [showAdoptModal, setShowAdoptModal] = useState(false);
  const [adopting, setAdopting] = useState(false);
  const [solveMode, setSolveMode] = useState<SolveMode>('SINGLE');
  const [solveObjective, setSolveObjective] = useState<SolveObjective>('VOLUME');
  const [maxContainers, setMaxContainers] = useState(3);
  const [budgetMode, setBudgetMode] = useState<BudgetMode>('TIME');
  const [timeBudgetSec, setTimeBudgetSec] = useState(5);
  const [maxEvaluations, setMaxEvaluations] = useState(400);
  const [allowLiftInsideDoor, setAllowLiftInsideDoor] = useState<boolean>(
    Boolean(ruleSet?.config?.allowLiftInsideDoor),
  );

  useEffect(() => {
    if (ruleSet?.config) {
      setAllowLiftInsideDoor(Boolean(ruleSet.config.allowLiftInsideDoor));
    }
  }, [ruleSet?.config?.allowLiftInsideDoor]);

  // 订单详情与消息
  const [orderDetail, setOrderDetail] = useState<{ items?: OrderItem[]; revision: number } | null>(null);
  const [banner, setBanner] = useState<{ type: 'ok' | 'err' | 'info'; text: string } | null>(null);

  // 3D 单件拖拽微调模式（MANUAL）
  const [editMode, setEditMode] = useState(false);
  const [snapMm, setSnapMm] = useState(10);
  const [draftPlacements, setDraftPlacements] = useState<Placement[] | null>(null);
  const [draftUndoStack, setDraftUndoStack] = useState<Placement[][]>([]);
  const [liveReport, setLiveReport] = useState<ValidationReport | null>(null);
  const [savingDraft, setSavingDraft] = useState(false);
  const [supportInfo, setSupportInfo] = useState<SupportAnalysis | null>(null);

  const editModeRef = useRef(editMode);
  editModeRef.current = editMode;
  const draftPlacementsRef = useRef<Placement[] | null>(draftPlacements);
  draftPlacementsRef.current = draftPlacements;
  const currentPlanRef = useRef<Plan | null>(currentPlan);
  currentPlanRef.current = currentPlan;
  const selectedIdsRef = useRef<string[]>(selectedIds);
  selectedIdsRef.current = selectedIds;
  const cameraModeRef = useRef(cameraMode);
  cameraModeRef.current = cameraMode;
  const orderItemsRef = useRef<OrderItem[]>([]);
  orderItemsRef.current = orderDetail?.items ?? [];
  const dragOriginRef = useRef<Placement[] | null>(null);

  const showToast = (text: string) => {
    setToastMsg(text);
    window.setTimeout(() => {
      setToastMsg((cur) => (cur === text ? null : cur));
    }, 2200);
  };

  // 拉取单个箱体完整方案并保存/恢复独立视角与步骤（§9.4 & §30.7 防竞态）
  const selectPlanById = async (planId: number) => {
    const reqSeq = ++planReqSeqRef.current;
    const prev = currentPlanRef.current;
    if (prev && sceneRef.current) {
      const pose = sceneRef.current.getCameraPose();
      saveBoxViewState(prev.planId, {
        completedStep: useAppStore.getState().completedStep,
        selectedId: useAppStore.getState().selectedPlacement?.id ?? null,
        cameraPosition: pose.position,
        cameraTarget: pose.target,
        clipX: useAppStore.getState().clipX,
        clipY: useAppStore.getState().clipY,
        clipZ: useAppStore.getState().clipZ,
      });
    }
    try {
      const fullPlan = await api.getPlan(planId);
      if (reqSeq !== planReqSeqRef.current) return;
      setCurrentPlan(fullPlan);
    } catch (e) {
      if (reqSeq !== planReqSeqRef.current) return;
      setBanner({ type: 'err', text: e instanceof Error ? e.message : '加载单箱详情失败' });
    }
  };

  const evaluateDraft = (list: Placement[]): ValidationReport | null => {
    const plan = currentPlanRef.current;
    if (!plan) return null;
    const reordered = reorderForLoading(list, plan.rules.maxItemsPerStep ?? 12);
    const report = validatePlanTS(plan.container, plan.rules, reordered, orderItemsRef.current);
    setLiveReport(report);
    sceneRef.current?.setIssues(report.issues);
    return report;
  };

  const getHighlightColorForItem = (itemId: string, report: ValidationReport | null): number => {
    if (!report) return 0xfacc15;
    const hasErr = report.issues.some((i) => i.level === 'ERROR' && i.itemIds.includes(itemId));
    if (hasErr) return 0xef4444;
    const hasWarn = report.issues.some((i) => i.level === 'WARNING' && i.itemIds.includes(itemId));
    if (hasWarn) return 0xf59e0b;
    return 0x22c55e;
  };

  // 初始化 three.js SceneManager 与 AnimationController（§30.5 WebGL 不可用友好降级）
  useEffect(() => {
    if (!mountRef.current) return;
    let sm: SceneManager | null = null;
    try {
      sm = new SceneManager(mountRef.current, {
        onPick: (p, additive) => {
          setSupportInfo(null);
          sm?.highlightSupportRelations(null);
          if (!p) {
            setSelectedPlacement(null);
            setSelectedIds([]);
            sm?.setSelectedIds([]);
            return;
          }
          let nextIds: string[];
          if (additive && !editModeRef.current) {
            const cur = selectedIdsRef.current;
            nextIds = cur.includes(p.id) ? cur.filter((id) => id !== p.id) : [...cur, p.id];
          } else {
            nextIds = [p.id];
          }
          setSelectedIds(nextIds);
          setSelectedPlacement(nextIds.length === 1 ? p : null);
          sm?.setSelectedIds(nextIds);
          setRightTab('detail');
        },
        onHover: (info) => hoverSetterRef.current?.(info),
        onUserOrbit: () => {
          if (cameraModeRef.current === 'FOLLOW') {
            setCameraMode('FREE');
            showToast('已切换为自由视角');
          }
        },
        onDragStart: () => {
          const cur = draftPlacementsRef.current;
          dragOriginRef.current = cur ? cur.map((item) => ({ ...item })) : null;
        },
        onDragChange: (updated) => {
          const cur = draftPlacementsRef.current;
          if (!cur) return;
          const next = cur.map((item) => (item.id === updated.id ? { ...updated } : item));
          draftPlacementsRef.current = next;
          setDraftPlacements(next);
          setSelectedPlacement({ ...updated });
          const rep = evaluateDraft(next);
          sm?.setHighlightColor(getHighlightColorForItem(updated.id, rep));
        },
        onDragEnd: (updated) => {
          const plan = currentPlanRef.current;
          const origin = dragOriginRef.current ?? draftPlacementsRef.current;
          dragOriginRef.current = null;
          if (!plan || !origin) return;
          // 严格物理门禁：松手时校验 E01-E14，非法则自动回弹至拖动前合法位置
          const res = trySafeMovePlacement(
            plan.container,
            plan.rules,
            origin,
            orderItemsRef.current,
            updated.id,
            updated.x,
            updated.y,
            updated.z,
          );
          if (res.ok) {
            setDraftUndoStack((prev) => [...prev.slice(-19), origin]);
            draftPlacementsRef.current = res.placements;
            setDraftPlacements(res.placements);
            setSelectedPlacement(res.selected ?? null);
            setSelectedIds(res.selected ? [res.selected.id] : []);
            setLiveReport(res.report);
            sm?.syncAllPlacements(
              res.placements,
              res.report.issues,
              res.selected?.id ?? null,
              res.selected ? getHighlightColorForItem(res.selected.id, res.report) : undefined,
            );
            showToast(res.message);
          } else {
            draftPlacementsRef.current = origin;
            setDraftPlacements(origin);
            const restored = origin.find((p) => p.id === updated.id) ?? null;
            setSelectedPlacement(restored);
            const rep = evaluateDraft(origin);
            sm?.syncAllPlacements(
              origin,
              rep?.issues ?? [],
              restored?.id ?? null,
              restored ? getHighlightColorForItem(restored.id, rep) : undefined,
            );
            showToast(`已自动回弹：${res.message}`);
          }
        },
      });
      sm.setTheme(theme);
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
        setPlaybackSnapshot(snap);
      },
      (_step, list) => {
        if (cameraModeRef.current === 'FOLLOW') {
          sm?.focusOnStep(list);
        }
      },
    );
    animRef.current = ac;

    return () => {
      sseRef.current?.close();
      if (pollTimerRef.current !== null) window.clearInterval(pollTimerRef.current);
      recorderRef.current?.stop();
      ac.dispose();
      sm?.dispose();
      animRef.current = null;
      sceneRef.current = null;
    };
  }, []);

  // 同步主题与各项显示设置到 SceneManager（切到其他 Tab 或 2D 时自动暂停 3D 渲染）
  useEffect(() => {
    sceneRef.current?.setPaused(!isActive || viewportMode !== '3D');
  }, [isActive, viewportMode]);

  // 点击外部自动收起导出菜单
  useEffect(() => {
    if (!showExportMenu) return;
    const onDocDown = (e: MouseEvent) => {
      if (exportMenuRef.current && !exportMenuRef.current.contains(e.target as Node)) {
        setShowExportMenu(false);
      }
    };
    document.addEventListener('mousedown', onDocDown);
    return () => document.removeEventListener('mousedown', onDocDown);
  }, [showExportMenu]);

  useEffect(() => {
    sceneRef.current?.setTheme(theme);
  }, [theme]);

  useEffect(() => {
    sceneRef.current?.setContainerDisplayOptions({
      mode: containerMode,
      showGrid,
      showAxes,
      showDimensions,
    });
  }, [containerMode, showGrid, showAxes, showDimensions]);

  useEffect(() => {
    sceneRef.current?.setShowEdges(showEdges);
  }, [showEdges]);

  useEffect(() => {
    sceneRef.current?.setShowCog(showCog);
  }, [showCog]);

  useEffect(() => {
    sceneRef.current?.setPathOptions(pathMode, showTargetOutline);
  }, [pathMode, showTargetOutline]);

  useEffect(() => {
    sceneRef.current?.setColorMode(colorMode);
  }, [colorMode]);

  useEffect(() => {
    sceneRef.current?.setGhostMode(ghostMode);
  }, [ghostMode]);

  useEffect(() => {
    sceneRef.current?.setFilterState(highlightedItemCode, hiddenItemCodes);
  }, [highlightedItemCode, hiddenItemCodes]);

  useEffect(() => {
    sceneRef.current?.setIsolatedIds(isolatedIds);
  }, [isolatedIds]);

  useEffect(() => {
    sceneRef.current?.setLayerFilter(layerFilterZ, layerFilterZ === null ? 'ALL' : layerFilterMode);
  }, [layerFilterZ, layerFilterMode]);

  useEffect(() => {
    sceneRef.current?.setClipping(clipX, clipY, clipZ);
  }, [clipX, clipY, clipZ]);

  // §26.6 工作台键盘快捷键（输入框/弹窗激活或非当前 Tab 时自动跳过；手动调整模式支持方向键/R/Del/Ctrl+Z）
  useEffect(() => {
    if (!isActive) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (fieldMode) return;
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return;
      }

      // 手动调整模式支持 Ctrl+Z / Cmd+Z 撤销
      if ((e.ctrlKey || e.metaKey) && !e.altKey && (e.key === 'z' || e.key === 'Z')) {
        if (editMode) {
          e.preventDefault();
          undoDraft();
        }
        return;
      }
      if (e.ctrlKey || e.metaKey || e.altKey) return;

      if (e.key === 'Escape') {
        if (showExportMenu) {
          setShowExportMenu(false);
          return;
        }
        if (showAdoptModal) {
          setShowAdoptModal(false);
          return;
        }
        if (precheckModal) {
          setPrecheckModal(null);
          return;
        }
        if (showSolveConfig) {
          setShowSolveConfig(false);
          return;
        }
        if (isolatedIds) {
          setIsolatedIds(null);
          showToast('已退出孤立查看');
          return;
        }
        if (selectedPlacement || selectedIds.length > 0) {
          setSelectedIds([]);
          setSelectedPlacement(null);
          setSupportInfo(null);
          sceneRef.current?.setSelectedIds([]);
          sceneRef.current?.highlightSupportRelations(null);
          return;
        }
        if (editMode) {
          toggleEditMode();
        }
        return;
      }

      if (precheckModal || showAdoptModal) return;

      // 手动调整模式快捷操作：方向键步进微调、Shift+方向键一键贴靠、R 旋转90°、Delete 移出
      if (editMode && selectedPlacement) {
        if (e.key === 'r' || e.key === 'R') {
          e.preventDefault();
          handleSafeRotate(selectedPlacement.id);
          return;
        }
        if (e.key === 'Delete' || e.key === 'Backspace') {
          e.preventDefault();
          handleSafeRemove(selectedPlacement.id);
          return;
        }
        const dirMap: Record<string, SnapDirection> = {
          ArrowLeft: 'left',
          ArrowRight: 'right',
          ArrowUp: 'rear',
          ArrowDown: 'door',
        };
        const dir = dirMap[e.key];
        if (dir) {
          e.preventDefault();
          handleSafeSlide(selectedPlacement.id, dir, e.shiftKey ? undefined : snapMm);
          return;
        }
      }

      switch (e.key) {
        case ' ':
          e.preventDefault();
          animRef.current?.togglePlayPause();
          break;
        case 'ArrowLeft':
          e.preventDefault();
          animRef.current?.prevStep();
          break;
        case 'ArrowRight':
          e.preventDefault();
          animRef.current?.nextStep();
          break;
        case 'Home':
          e.preventDefault();
          animRef.current?.seekToStep(0);
          break;
        case 'End':
          e.preventDefault();
          animRef.current?.seekToStep(useAppStore.getState().totalSteps);
          break;
        case 'f':
        case 'F': {
          const sel = useAppStore.getState().selectedPlacement;
          if (sel) sceneRef.current?.focusOnPlacement(sel);
          break;
        }
        case 'r':
        case 'R':
          setCameraMode('FREE');
          sceneRef.current?.setCameraPreset('ISO', true);
          break;
        case '1':
          setCameraMode('FREE');
          sceneRef.current?.setCameraPreset('ISO', true);
          break;
        case '2':
          setCameraMode('FREE');
          sceneRef.current?.setCameraPreset('TOP', true);
          break;
        case '3':
          setCameraMode('FREE');
          sceneRef.current?.setCameraPreset('LEFT', true);
          break;
        case '4':
          setCameraMode('FREE');
          sceneRef.current?.setCameraPreset('RIGHT', true);
          break;
        case '5':
          setCameraMode('FREE');
          sceneRef.current?.setCameraPreset('DOOR', true);
          break;
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    isActive,
    fieldMode,
    precheckModal,
    showAdoptModal,
    showSolveConfig,
    showExportMenu,
    isolatedIds,
    editMode,
    selectedPlacement,
    selectedIds,
    snapMm,
    draftPlacements,
    draftUndoStack,
  ]);

  useEffect(() => {
    animRef.current?.setSpeed(speed);
  }, [speed]);

  useEffect(() => {
    animRef.current?.setEnabled(animationEnabled);
  }, [animationEnabled]);

  useEffect(() => {
    sceneRef.current?.setEditMode(editMode);
  }, [editMode]);

  useEffect(() => {
    sceneRef.current?.setSnapMm(snapMm);
  }, [snapMm]);

  // 切换订单时加载订单详情与历史方案（§30.7 防竞态版本号）
  useEffect(() => {
    const reqSeq = ++orderReqSeqRef.current;
    if (!currentOrderId) {
      setOrderDetail(null);
      setSolutions([]);
      setCurrentSolution(null);
      setCurrentPlan(null);
      return;
    }
    void (async () => {
      try {
        const [ord, sols] = await Promise.all([
          api.getOrder(currentOrderId),
          api.listSolutions(currentOrderId),
        ]);
        if (reqSeq !== orderReqSeqRef.current) return;
        setOrderDetail(ord);
        setSolveMode(ord.mode);
        setSolveObjective(ord.objective);
        setMaxContainers(ord.maxContainers || 3);
        setSolutions(sols);
        if (sols.length > 0) {
          const full = await api.getSolution(sols[0].id);
          if (reqSeq !== orderReqSeqRef.current) return;
          setCurrentSolution(full);
          if (full.plans && full.plans.length > 0) {
            await selectPlanById(full.plans[0].planId);
          } else {
            setCurrentPlan(null);
          }
        } else {
          setCurrentSolution(null);
          setCurrentPlan(null);
        }
      } catch (e) {
        if (reqSeq !== orderReqSeqRef.current) return;
        setBanner({ type: 'err', text: e instanceof Error ? e.message : '加载订单方案失败' });
      }
    })();
  }, [currentOrderId]);

  // 切换单箱 Plan 时加载 3D 场景与动画（恢复该箱独立视角与步骤）
  useEffect(() => {
    setEditMode(false);
    setDraftPlacements(null);
    setDraftUndoStack([]);
    setLiveReport(null);
    setSupportInfo(null);
    setIsolatedIds(null);
    setLayerFilterZ(null);

    if (!currentPlan || !animRef.current) return;
    const saved = boxViewStates[currentPlan.planId];
    const restoreCam =
      saved?.cameraPosition && saved?.cameraTarget
        ? { position: saved.cameraPosition, target: saved.cameraTarget }
        : undefined;
    if (sceneRef.current) {
      sceneRef.current.loadPlan(currentPlan, restoreCam);
      sceneRef.current.setColorMode(colorMode);
      sceneRef.current.setGhostMode(ghostMode);
      sceneRef.current.setShowEdges(showEdges);
      sceneRef.current.setShowCog(showCog);
      sceneRef.current.setContainerDisplayOptions({
        mode: containerMode,
        showGrid,
        showAxes,
        showDimensions,
      });
    }
    if (saved) {
      setClip('x', saved.clipX);
      setClip('y', saved.clipY);
      setClip('z', saved.clipZ);
    } else {
      resetClip();
    }
    animRef.current.loadPlan(currentPlan.container, currentPlan.placements, saved?.completedStep);
  }, [currentPlan]);

  // 面板拖动调整宽度（§4.2）
  const startResize = (side: 'left' | 'right', startX: number) => {
    const startWidth = side === 'left' ? leftPanelWidth : rightPanelWidth;
    const onMove = (ev: MouseEvent) => {
      const dx = ev.clientX - startX;
      if (side === 'left') setLeftPanelWidth(startWidth + dx);
      else setRightPanelWidth(startWidth - dx);
    };
    const onUp = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  };

  // 订单管理“保存并求解”一键联动：订单加载就绪后自动发起求解
  useEffect(() => {
    if (!isActive || !pendingSolveOrderId || currentOrderId !== pendingSolveOrderId) return;
    if (!orderDetail) return;
    setPendingSolveOrderId(null);
    void handleSolve();
  }, [isActive, pendingSolveOrderId, currentOrderId, orderDetail]);

  // §8.2 求解前预检：仅阻断性 ERROR 弹窗拦截；非阻塞 WARNING 直接开始求解并温和提示，日常求解一步到位
  const handleSolve = async () => {
    if (!currentOrderId) return;
    setBanner(null);
    setShowSolveConfig(false);
    try {
      const pre = await api.precheckOrder(currentOrderId);
      const hasBlockingError = !pre.pass || pre.issues.some((i) => i.level === 'ERROR');
      if (hasBlockingError) {
        setPrecheckModal(pre);
        return;
      }
      const warnCount = pre.issues.filter((i) => i.level === 'WARNING').length;
      if (warnCount > 0) {
        showToast(`预检通过（含 ${warnCount} 项非阻塞提示），正在计算...`);
      }
      await executeSolve();
    } catch (e) {
      setBanner({ type: 'err', text: e instanceof Error ? e.message : '求解前预检失败' });
    }
  };

  // 提交求解 + SSE 实时进度订阅 + §30.6 断线轮询恢复
  const executeSolve = async () => {
    if (!currentOrderId) return;
    setPrecheckModal(null);
    setBanner(null);
    if (pollTimerRef.current !== null) {
      window.clearInterval(pollTimerRef.current);
      pollTimerRef.current = null;
    }
    try {
      const res = await api.submitSolve(currentOrderId, {
        orderRevision: orderDetail?.revision ?? orders.find((o) => o.id === currentOrderId)?.revision,
        mode: solveMode,
        objective: solveObjective,
        maxContainers,
        budgetMode,
        timeBudgetSec: budgetMode === 'TIME' ? timeBudgetSec : undefined,
        maxEvaluations: budgetMode === 'EVALUATIONS' ? maxEvaluations : undefined,
        blockBuild: true,
        allowLiftInsideDoor,
      });
      setTaskProgress({
        taskId: res.taskId,
        status: (res.status as TaskProgress['status']) || 'PENDING',
        queuePosition: res.queuePosition,
        elapsedMs: 0,
        generation: 0,
        evaluations: 0,
        bestUtilization: 0,
        placedCount: 0,
        containers: 0,
      });

      let terminated = false;
      const handleTerminal = (status: string, setId?: number | null, errorMessage?: string) => {
        if (terminated) return;
        terminated = true;
        sseRef.current?.close();
        sseRef.current = null;
        if (pollTimerRef.current !== null) {
          window.clearInterval(pollTimerRef.current);
          pollTimerRef.current = null;
        }
        if ((status === 'SUCCEEDED' || status === 'CANCELED') && setId) {
          void (async () => {
            const [ords, sols, full] = await Promise.all([
              api.listOrders(),
              api.listSolutions(currentOrderId),
              api.getSolution(setId),
            ]);
            setOrders(ords);
            setSolutions(sols);
            setCurrentSolution(full);
            if (full.plans && full.plans.length > 0) {
              await selectPlanById(full.plans[0].planId);
            }
            const siblingCount = full.taskId
              ? sols.filter((s) => s.taskId === full.taskId).length
              : 1;
            const multiTip = siblingCount > 1 ? `（已生成 ${siblingCount} 套堆叠策略对比方案，可在下方一键切换）` : '';
            setBanner({
              type: status === 'SUCCEEDED' ? 'ok' : 'info',
              text:
                status === 'SUCCEEDED'
                  ? `求解完成${multiTip}：当前主方案利用率 ${(full.totalUtilization * 100).toFixed(2)}%，装入 ${full.totalPlaced} 件，未装 ${full.totalUnplaced} 件`
                  : `求解已取消（已保存部分结果）：利用率 ${(full.totalUtilization * 100).toFixed(2)}%，装入 ${full.totalPlaced} 件`,
            });
          })();
        } else if (status === 'FAILED') {
          setBanner({ type: 'err', text: errorMessage || '求解失败' });
        } else if (status === 'CANCELED') {
          setBanner({ type: 'info', text: '求解任务已取消' });
        }
      };

      sseRef.current?.close();
      const es = new EventSource(api.taskEventsUrl(res.taskId));
      sseRef.current = es;
      const onEvt = (ev: MessageEvent) => {
        try {
          const data = JSON.parse(ev.data) as TaskProgress;
          setTaskProgress(data);
          if (data.status === 'SUCCEEDED' || data.status === 'FAILED' || data.status === 'CANCELED') {
            handleTerminal(data.status, data.setId, data.errorMessage);
          }
        } catch {
          // ignore
        }
      };
      for (const evType of ['pending', 'started', 'progress', 'best', 'done', 'canceled', 'failed']) {
        es.addEventListener(evType, onEvt);
      }
      es.onerror = () => {
        if (terminated) return;
        // §30.6 SSE 断开不将任务标为失败，切换为轮询恢复任务状态
        es.close();
        sseRef.current = null;
        setBanner({ type: 'info', text: '实时进度连接已断开，正在尝试通过任务接口恢复状态...' });
        if (pollTimerRef.current === null) {
          pollTimerRef.current = window.setInterval(() => {
            void (async () => {
              try {
                const t = await api.getTask(res.taskId);
                const resolvedSetId = t.resultSetId ?? t.progress?.setId ?? null;
                setTaskProgress({
                  taskId: t.id,
                  status: t.status,
                  queuePosition: t.queuePosition,
                  elapsedMs: t.progress?.elapsedMs ?? 0,
                  generation: t.progress?.generation ?? 0,
                  evaluations: t.progress?.evaluations ?? 0,
                  bestUtilization: t.progress?.bestUtilization ?? 0,
                  placedCount: t.progress?.placedCount ?? 0,
                  containers: t.progress?.containers ?? 0,
                  setId: resolvedSetId,
                  stopReason: t.stopReason,
                  errorMessage: t.errorMessage,
                });
                if (t.status === 'SUCCEEDED' || t.status === 'FAILED' || t.status === 'CANCELED') {
                  handleTerminal(t.status, resolvedSetId, t.errorMessage);
                }
              } catch {
                // 等待下一次轮询重试
              }
            })();
          }, 1500);
        }
      };
    } catch (e) {
      setBanner({ type: 'err', text: e instanceof Error ? e.message : '提交求解失败' });
    }
  };

  const handleCancelSolve = async () => {
    if (!taskProgress) return;
    try {
      await api.cancelTask(taskProgress.taskId);
      sseRef.current?.close();
      if (pollTimerRef.current !== null) {
        window.clearInterval(pollTimerRef.current);
        pollTimerRef.current = null;
      }
      setTaskProgress(null);
      setBanner({ type: 'info', text: '已发送取消求解请求' });
    } catch (e) {
      setBanner({ type: 'err', text: e instanceof Error ? e.message : '取消失败' });
    }
  };

  // 手动调整模式操作（3D 与 2D 共享同一份安全草稿，严格防穿模/防悬空/防超界）
  const toggleEditMode = () => {
    if (!currentPlan) return;
    if (!editMode) {
      animRef.current?.seekToStep(totalSteps);
      const copy = currentPlan.placements.map((p) => ({ ...p }));
      setDraftPlacements(copy);
      draftPlacementsRef.current = copy;
      setDraftUndoStack([]);
      setEditMode(true);
      evaluateDraft(copy);
      showToast('已进入安全手动调整：所有移动/旋转/互换均受物理约束保护');
    } else {
      setEditMode(false);
      setDraftPlacements(null);
      draftPlacementsRef.current = null;
      setDraftUndoStack([]);
      setLiveReport(null);
      sceneRef.current?.syncAllPlacements(currentPlan.placements, currentPlan.issues, selectedPlacement?.id ?? null);
    }
  };

  const applySafeEditResult = (res: SafeEditResult, snapshotBefore: Placement[]) => {
    if (!res.ok) {
      showToast(res.message);
      return;
    }
    setDraftUndoStack((prev) => [...prev.slice(-19), snapshotBefore.map((x) => ({ ...x }))]);
    setDraftPlacements(res.placements);
    draftPlacementsRef.current = res.placements;
    setSelectedPlacement(res.selected ?? null);
    setSelectedIds(res.selected ? [res.selected.id] : []);
    setLiveReport(res.report);
    sceneRef.current?.syncAllPlacements(
      res.placements,
      res.report.issues,
      res.selected?.id ?? null,
      res.selected ? getHighlightColorForItem(res.selected.id, res.report) : undefined,
    );
    showToast(res.message);
  };

  const handleSafeMove = (id: string, x: number, y: number, z?: number) => {
    if (!editMode || !currentPlan || !draftPlacements) return;
    const res = trySafeMovePlacement(
      currentPlan.container,
      currentPlan.rules,
      draftPlacements,
      orderDetail?.items ?? [],
      id,
      x,
      y,
      z,
    );
    applySafeEditResult(res, draftPlacements);
  };

  const handleSafeSlide = (id: string, dir: SnapDirection, stepMm?: number) => {
    if (!editMode || !currentPlan || !draftPlacements) return;
    const res = trySafeSlidePlacement(
      currentPlan.container,
      currentPlan.rules,
      draftPlacements,
      orderDetail?.items ?? [],
      id,
      dir,
      stepMm,
    );
    applySafeEditResult(res, draftPlacements);
  };

  const handleSafeRotate = (id: string) => {
    if (!editMode || !currentPlan || !draftPlacements) return;
    const res = trySafeRotatePlacement(
      currentPlan.container,
      currentPlan.rules,
      draftPlacements,
      orderDetail?.items ?? [],
      id,
    );
    applySafeEditResult(res, draftPlacements);
  };

  const handleSafeSwap = (idA: string, idB: string) => {
    if (!editMode || !currentPlan || !draftPlacements) return;
    const res = trySafeSwapPlacements(
      currentPlan.container,
      currentPlan.rules,
      draftPlacements,
      orderDetail?.items ?? [],
      idA,
      idB,
    );
    applySafeEditResult(res, draftPlacements);
  };

  const handleSafeRemove = (id: string) => {
    if (!editMode || !currentPlan || !draftPlacements) return;
    const res = trySafeRemovePlacement(
      currentPlan.container,
      currentPlan.rules,
      draftPlacements,
      orderDetail?.items ?? [],
      id,
    );
    applySafeEditResult(res, draftPlacements);
  };

  const handleSafeAdd = (itemCode: string) => {
    if (!editMode || !currentPlan || !draftPlacements) return;
    const res = trySafeAddUnplacedItem(
      currentPlan.container,
      currentPlan.rules,
      draftPlacements,
      orderDetail?.items ?? [],
      itemCode,
    );
    applySafeEditResult(res, draftPlacements);
  };

  const undoDraft = () => {
    if (draftUndoStack.length === 0) return;
    const prev = draftUndoStack[draftUndoStack.length - 1];
    setDraftUndoStack((s) => s.slice(0, -1));
    setDraftPlacements(prev);
    draftPlacementsRef.current = prev;
    const rep = evaluateDraft(prev);
    const curSel = selectedPlacement ? prev.find((p) => p.id === selectedPlacement.id) ?? null : null;
    setSelectedPlacement(curSel);
    sceneRef.current?.syncAllPlacements(
      prev,
      rep?.issues ?? [],
      curSel?.id ?? null,
      curSel ? getHighlightColorForItem(curSel.id, rep) : undefined,
    );
  };

  const resetDraft = () => {
    if (!currentPlan) return;
    const copy = currentPlan.placements.map((p) => ({ ...p }));
    setDraftPlacements(copy);
    draftPlacementsRef.current = copy;
    setDraftUndoStack([]);
    const rep = evaluateDraft(copy);
    const curSel = selectedPlacement ? copy.find((p) => p.id === selectedPlacement.id) ?? null : null;
    setSelectedPlacement(curSel);
    sceneRef.current?.syncAllPlacements(copy, rep?.issues ?? [], curSel?.id ?? null);
  };

  const saveDraftAsDerived = async () => {
    if (!currentSolution || !currentPlan || !draftPlacements) return;
    const reordered = reorderForLoading(draftPlacements, currentPlan.rules.maxItemsPerStep ?? 12);
    const check = validatePlanTS(currentPlan.container, currentPlan.rules, reordered, orderDetail?.items ?? []);
    if (!check.valid) {
      setLiveReport(check);
      setBanner({ type: 'err', text: `无法保存：${summarizePhysicsError(check)}` });
      return;
    }
    setSavingDraft(true);
    try {
      const derived = await api.deriveSolution(currentSolution.id, `手动调整 #${currentSolution.id}`, [
        { containerNo: currentPlan.containerNo, placements: reordered },
      ]);
      const [sols, full] = await Promise.all([
        currentOrderId ? api.listSolutions(currentOrderId) : Promise.resolve(solutions),
        api.getSolution(derived.id),
      ]);
      setSolutions(sols);
      setCurrentSolution(full);
      setEditMode(false);
      setDraftPlacements(null);
      draftPlacementsRef.current = null;
      setDraftUndoStack([]);
      setLiveReport(null);
      const targetPlan = full.plans?.find((p) => p.containerNo === currentPlan.containerNo) ?? full.plans?.[0];
      if (targetPlan) await selectPlanById(targetPlan.planId);
      setBanner({ type: 'ok', text: `已保存为新方案 #${derived.id}（原方案保持不可变）` });
    } catch (e) {
      setBanner({ type: 'err', text: e instanceof Error ? e.message : '保存手动调整方案失败' });
    } finally {
      setSavingDraft(false);
    }
  };

  // 导入/采用/复检/导出
  const handleImportSolutionJson = async (file: File) => {
    if (!currentOrderId) return;
    try {
      const parsed = JSON.parse(await file.text()) as { plans?: Plan[]; planId?: number; container?: Plan['container']; unplaced?: UnplacedItem[]; name?: string };
      const plans: Plan[] = Array.isArray(parsed.plans) ? parsed.plans : parsed.container ? [parsed as unknown as Plan] : [];
      if (plans.length === 0) throw new Error('JSON 文件中未找到有效的 plans 数据');
      const res = await api.importSolution(currentOrderId, {
        name: parsed.name || file.name.replace(/\.json$/i, ''),
        plans,
        unplaced: parsed.unplaced || [],
      });
      const [sols, full] = await Promise.all([api.listSolutions(currentOrderId), api.getSolution(res.solution.id)]);
      setSolutions(sols);
      setCurrentSolution(full);
      if (full.plans?.[0]) await selectPlanById(full.plans[0].planId);
      setBanner({
        type: 'ok',
        text: `已导入方案 #${res.solution.id}（后端复检：${res.report.valid ? '通过' : `发现 ${res.report.errorCount} 项错误`}）`,
      });
    } catch (e) {
      setBanner({ type: 'err', text: e instanceof Error ? e.message : '导入 JSON 失败' });
    }
  };

  const handleAdopt = async () => {
    if (!currentOrderId || !currentSolution) return;
    setAdopting(true);
    try {
      await api.adoptSolution(currentOrderId, currentSolution.id);
      const [ords, sols, full] = await Promise.all([
        api.listOrders(),
        api.listSolutions(currentOrderId),
        api.getSolution(currentSolution.id),
      ]);
      setOrders(ords);
      setSolutions(sols);
      setCurrentSolution(full);
      setShowAdoptModal(false);
      setBanner({ type: 'ok', text: `已采用方案 #${currentSolution.id}` });
    } catch (e) {
      setBanner({ type: 'err', text: e instanceof Error ? e.message : '采用方案失败' });
    } finally {
      setAdopting(false);
    }
  };

  const handleRevalidate = async () => {
    if (!currentSolution) return;
    try {
      const rep = await api.revalidateSolution(currentSolution.id);
      setBanner({
        type: rep.valid ? 'ok' : 'err',
        text: `后端权威复检完成：错误 ${rep.errorCount} 项，警告 ${rep.warningCount} 项`,
      });
      if (currentPlan) await selectPlanById(currentPlan.planId);
    } catch (e) {
      setBanner({ type: 'err', text: e instanceof Error ? e.message : '复检失败' });
    }
  };

  const handleScreenshot = () => {
    if (!sceneRef.current) return;
    const url = sceneRef.current.captureDataURL();
    const a = document.createElement('a');
    a.href = url;
    a.download = `container-plan-${currentPlan?.planId ?? 'view'}.png`;
    a.click();
  };

  const handleFourViewScreenshot = () => {
    if (!sceneRef.current) return;
    const url = sceneRef.current.captureFourViewDataURL();
    const a = document.createElement('a');
    a.href = url;
    a.download = `container-4view-${currentPlan?.planId ?? 'view'}.png`;
    a.click();
    showToast('已导出四视角合页截图，原始视角已恢复');
  };

  const handleExportPdf = async () => {
    if (!currentPlan) return;
    const currentView = sceneRef.current?.captureDataURL();
    const fourView = sceneRef.current?.captureFourViewDataURL();
    const effectivePlan: Plan =
      editMode && draftPlacements
        ? {
            ...currentPlan,
            placements: activePlacements,
            issues: activeIssues,
            summary: liveReport?.summary ?? currentPlan.summary,
          }
        : currentPlan;
    const { exportPlanPdf } = await import('../utils/exportPdf');
    await exportPlanPdf({
      orderName: currentOrder?.name,
      solution: currentSolution,
      plan: effectivePlan,
      steps,
      unplaced: sortedUnplaced,
      currentViewDataUrl: currentView,
      fourViewDataUrl: fourView,
    });
    showToast('已导出中文 PDF 装箱指导书');
  };

  const handleExportDxf = async () => {
    if (!currentPlan) return;
    const { exportPlanDxf } = await import('../utils/exportDxf');
    exportPlanDxf(currentPlan, activePlacements);
    showToast('已导出 AutoCAD DXF 图纸（含 3D 模型与 2D 三视图，单位 mm）');
  };

  const videoSupported = useMemo(() => detectSupportedVideoMime() !== null, []);

  const handleToggleRecordVideo = () => {
    if (isRecording) {
      recorderRef.current?.stop();
      recorderRef.current = null;
      setIsRecording(false);
      return;
    }
    if (!sceneRef.current || !currentPlan) return;
    const res = startCanvasVideoRecording({
      sourceCanvas: sceneRef.current.getCanvas(),
      beforeFrame: () => sceneRef.current?.renderNow(),
      filename: `container-loading-${currentPlan.planId}-box${currentPlan.containerNo}.webm`,
      theme,
      getOverlayText: () => {
        const st = useAppStore.getState();
        const stepNum = st.activeStep ?? st.completedStep;
        return `第 ${stepNum} / ${st.totalSteps} 步 · 已到位 ${st.arrivedCount} 件 · ${currentPlan.container.name} 第 ${currentPlan.containerNo} 箱`;
      },
      onStop: (err) => {
        setIsRecording(false);
        recorderRef.current = null;
        if (err) setBanner({ type: 'err', text: err });
        else showToast('装载动画视频已保存为 WebM 文件');
      },
    });
    if ('error' in res) {
      setBanner({ type: 'err', text: res.error });
      return;
    }
    recorderRef.current = res;
    setIsRecording(true);
    showToast('正在录制 3D 装载动画（含底部步骤字幕）...');
  };

  const toggleFullscreen = () => {
    const el = sceneHostRef.current;
    if (!el) return;
    if (!document.fullscreenElement) void el.requestFullscreen?.();
    else void document.exitFullscreen?.();
  };

  // 计算数据：当前展示的 placements、步骤列表、实时到位统计、货物汇总卡片
  const activePlacements = editMode && draftPlacements ? draftPlacements : currentPlan?.placements ?? [];
  const activeIssues = editMode && liveReport ? liveReport.issues : currentPlan?.issues ?? [];

  const steps = useMemo(() => {
    if (!currentPlan) return [];
    return formatStepsLocal(currentPlan.container, activePlacements);
  }, [currentPlan, activePlacements]);

  const displayStepNum = activeStep ?? (completedStep > 0 ? completedStep : 1);
  const currentStepInfo = steps.find((s) => s.step === displayStepNum) ?? null;

  const sortedActivePlacements = useMemo(
    () => activePlacements.slice().sort((a, b) => a.seq - b.seq),
    [activePlacements],
  );

  // §23.4 实时增量统计（仅统计已到位件数，避免动画帧重复排序）
  const liveStats = useMemo(() => {
    if (!currentPlan) return null;
    const count = editMode ? sortedActivePlacements.length : Math.min(arrivedCount, sortedActivePlacements.length);
    const cVol = currentPlan.container.lengthMm * currentPlan.container.widthMm * currentPlan.container.heightMm;
    let vol = 0;
    let weight = 0;
    let unknownWeight = 0;
    let wx = 0, wy = 0, wz = 0;
    for (let i = 0; i < count; i++) {
      const p = sortedActivePlacements[i];
      vol += p.l * p.w * p.h;
      if (p.weightKg == null) {
        unknownWeight++;
      } else {
        weight += p.weightKg;
        wx += p.weightKg * (p.x + p.l / 2);
        wy += p.weightKg * (p.y + p.w / 2);
        wz += p.weightKg * (p.z + p.h / 2);
      }
    }
    const cog = weight > 0 && unknownWeight === 0 ? { x: wx / weight, y: wy / weight, z: wz / weight } : null;
    return {
      placedCount: count,
      totalInBox: sortedActivePlacements.length,
      utilization: cVol > 0 ? vol / cVol : 0,
      totalWeightKg: weight,
      unknownWeightCount: unknownWeight,
      weightUtilization: currentPlan.container.maxWeightKg > 0 ? weight / currentPlan.container.maxWeightKg : 0,
      cog,
    };
  }, [currentPlan, sortedActivePlacements, arrivedCount, editMode]);

  // 实时同步重心球位置
  useEffect(() => {
    if (liveStats) {
      sceneRef.current?.updateCog(liveStats.cog);
    }
  }, [liveStats?.cog?.x, liveStats?.cog?.y, liveStats?.cog?.z]);

  // 左侧货物分组卡片数据
  const cargoCards = useMemo(() => {
    const placedByCode = new Map<string, number>();
    for (const p of activePlacements) {
      placedByCode.set(p.itemCode, (placedByCode.get(p.itemCode) ?? 0) + 1);
    }
    const items = orderDetail?.items ?? [];
    const q = cargoSearch.trim().toLowerCase();
    return items
      .filter((it) => !q || it.code.toLowerCase().includes(q) || it.name.toLowerCase().includes(q))
      .map((it) => ({
        ...it,
        placedInCurrentBox: placedByCode.get(it.code) ?? 0,
        color: getItemColorHex(it.code),
      }));
  }, [orderDetail, activePlacements, cargoSearch]);

  // 多选汇总数据（§15.3）
  const multiSelectSummary = useMemo(() => {
    if (selectedIds.length <= 1) return null;
    const set = new Set(selectedIds);
    const items = activePlacements.filter((p) => set.has(p.id));
    let volMm3 = 0;
    let weightKg = 0;
    let hasUnknown = false;
    let minStep = Infinity;
    let maxStep = 0;
    for (const p of items) {
      volMm3 += p.l * p.w * p.h;
      if (p.weightKg == null) hasUnknown = true;
      else weightKg += p.weightKg;
      minStep = Math.min(minStep, p.step);
      maxStep = Math.max(maxStep, p.step);
    }
    return {
      count: items.length,
      volumeM3: volMm3 / 1e9,
      weightKg: hasUnknown ? null : weightKg,
      stepRange: items.length ? `${minStep} ~ ${maxStep}` : '-',
    };
  }, [selectedIds, activePlacements]);

  // §16.3 按真实底面 Z 坐标构建分层列表
  const zLayers = useMemo(() => {
    const map = new Map<number, number>();
    for (const p of activePlacements) {
      map.set(p.z, (map.get(p.z) ?? 0) + 1);
    }
    return Array.from(map.entries())
      .sort((a, b) => a[0] - b[0])
      .map(([z, count], idx) => ({ index: idx + 1, z, count }));
  }, [activePlacements]);

  // 未装清单：MUST 置顶（§23.7）
  const sortedUnplaced = useMemo(() => {
    return (currentSolution?.unplaced ?? []).slice().sort((a, b) => {
      if (a.priority === 'MUST' && b.priority !== 'MUST') return -1;
      if (b.priority === 'MUST' && a.priority !== 'MUST') return 1;
      return b.quantity - a.quantity;
    });
  }, [currentSolution]);

  const currentOrder = orders.find((o) => o.id === currentOrderId) ?? null;
  const isHistoricalSolution =
    currentOrder && currentSolution && currentSolution.orderRevision !== currentOrder.revision;
  const isSolving =
    taskProgress?.status === 'RUNNING' ||
    taskProgress?.status === 'PENDING' ||
    taskProgress?.status === 'CANCELING';
  const solveProgressPct = useMemo(() => {
    if (!taskProgress) return 0;
    if (taskProgress.status === 'PENDING') return 5;
    if (budgetMode === 'EVALUATIONS') {
      return Math.min(95, Math.max(8, Math.round((taskProgress.evaluations / Math.max(1, maxEvaluations)) * 100)));
    }
    return Math.min(95, Math.max(8, Math.round((taskProgress.elapsedMs / Math.max(1000, timeBudgetSec * 1000)) * 100)));
  }, [taskProgress, budgetMode, maxEvaluations, timeBudgetSec]);

  return (
    <div className="h-full flex flex-col overflow-hidden bg-[var(--color-page-bg)]">
      {/* §6.3 顶部订单与求解工具栏 (48px) */}
      <div className="h-[var(--toolbar-height)] px-3 border-b ind-border ind-panel flex items-center justify-between gap-2 shrink-0 overflow-x-auto">
        <div className="flex items-center gap-2 shrink-0">
          <select
            value={currentOrderId ?? ''}
            onChange={(e) => setCurrentOrderId(e.target.value ? Number(e.target.value) : null)}
            className="h-8 px-2.5 rounded border ind-border ind-subtle text-xs font-medium max-w-[200px]"
          >
            {orders.length === 0 && <option value="">请先创建订单</option>}
            {orders.map((o) => (
              <option key={o.id} value={o.id}>
                #{o.id} {o.name} (V{o.revision})
              </option>
            ))}
          </select>

          {solutions.length > 0 && (
            <select
              value={currentSolution?.id ?? ''}
              onChange={(e) => {
                const sid = Number(e.target.value);
                void (async () => {
                  const full = await api.getSolution(sid);
                  setCurrentSolution(full);
                  if (full.plans?.[0]) await selectPlanById(full.plans[0].planId);
                })();
              }}
              className="h-8 px-2 rounded border ind-border ind-subtle text-xs tabular-nums"
            >
              {solutions.map((s) => (
                <option key={s.id} value={s.id}>
                  #{s.id} {s.name} · {(s.totalUtilization * 100).toFixed(1)}% / {s.totalPlaced}件 {s.adopted ? '★' : ''}
                </option>
              ))}
            </select>
          )}

          {currentPlan && (
            <span className="text-xs px-2 py-1 rounded ind-subtle border ind-border tabular-nums hidden xl:inline-block">
              {currentPlan.container.name} ({currentPlan.container.lengthMm}×{currentPlan.container.widthMm}×{currentPlan.container.heightMm})
            </span>
          )}
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          <input
            ref={importSolutionRef}
            type="file"
            accept=".json,application/json"
            className="hidden"
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) void handleImportSolutionJson(f);
              e.target.value = '';
            }}
          />

          {currentPlan && (
            <button
              onClick={toggleEditMode}
              className={`h-8 px-2.5 rounded border text-xs flex items-center gap-1 cursor-pointer ${
                editMode
                  ? 'border-[#1677ff] bg-[#1677ff] text-white'
                  : 'ind-border hover:border-[#1677ff]'
              }`}
              title="开启/退出安全手动调整（支持方向键微调、Shift+方向键贴靠、R旋转90°、Del移出、Ctrl+Z撤销）"
            >
              <Move className="w-3.5 h-3.5" /> {editMode ? '退出调整' : '手动调整'}
            </button>
          )}

          {currentSolution && (
            <button
              onClick={() => setShowAdoptModal(true)}
              disabled={!currentSolution.canAdopt || currentSolution.adopted}
              className="h-8 px-2.5 rounded border ind-border text-xs flex items-center gap-1 hover:border-amber-500 disabled:opacity-40 cursor-pointer"
              title={
                currentSolution.adopted
                  ? '该方案已采用'
                  : currentSolution.canAdopt
                    ? '采用当前方案（弹出二次确认）'
                    : currentSolution.outdated
                      ? '订单已修改，历史版本方案不可采用'
                      : '存在校验错误或必装未装，无法采用'
              }
            >
              <Star className={`w-3.5 h-3.5 ${currentSolution.adopted ? 'fill-amber-400 text-amber-400' : ''}`} />
              {currentSolution.adopted ? '已采用' : '采用方案'}
            </button>
          )}

          <label
            className={`h-8 px-2.5 rounded border text-xs flex items-center gap-1.5 cursor-pointer select-none transition ${
              allowLiftInsideDoor
                ? 'border-[#1677ff] bg-[var(--color-selected-bg)] text-[#1677ff] font-medium'
                : 'ind-border ind-subtle ind-text-secondary hover:border-[#1677ff]'
            }`}
            title="开启后单件过门即可，箱内按箱体内高举升堆叠（如 40HQ 2698mm）"
          >
            <input
              type="checkbox"
              checked={allowLiftInsideDoor}
              onChange={(e) => setAllowLiftInsideDoor(e.target.checked)}
              className="accent-[#1677ff]"
            />
            箱内举升
          </label>

          <button
            onClick={() => setShowSolveConfig((v) => !v)}
            className={`h-8 px-2.5 rounded border text-xs flex items-center gap-1 cursor-pointer ${
              showSolveConfig
                ? 'border-[#1677ff] bg-[var(--color-selected-bg)] text-[#1677ff]'
                : 'ind-border hover:border-[#1677ff]'
            }`}
            title="展开/收起求解模式、目标与时间预算设置"
          >
            <Settings className="w-3.5 h-3.5" /> 选项
          </button>

          {isSolving ? (
            <button
              onClick={() => void handleCancelSolve()}
              className="h-8 px-3 rounded bg-[#cf1322] text-white text-xs font-medium flex items-center gap-1 cursor-pointer"
            >
              <Square className="w-3.5 h-3.5" /> 取消求解
            </button>
          ) : (
            <button
              onClick={() => void handleSolve()}
              disabled={!currentOrderId}
              className="h-8 px-3.5 rounded bg-[#1677ff] hover:bg-[#4096ff] text-white text-xs font-medium flex items-center gap-1 disabled:opacity-40 cursor-pointer"
            >
              <Calculator className="w-3.5 h-3.5" /> 开始求解
            </button>
          )}
        </div>
      </div>

      {/* 状态提示条：历史版本警示 (§6.8) / 求解实时进度 / 操作反馈 */}
      {isHistoricalSolution && (
        <div className="px-4 py-1.5 bg-amber-500/15 text-amber-800 dark:text-amber-200 border-b ind-border text-xs flex items-center justify-between shrink-0">
          <span className="flex items-center gap-1.5">
            <AlertTriangle className="w-3.5 h-3.5" />
            当前方案基于订单版本 V{currentSolution.orderRevision} 生成，当前订单版本为 V{currentOrder.revision}。该方案仅用于历史查看，请重新求解。
          </span>
        </div>
      )}

      {isSolving && taskProgress && (
        <div className="px-4 py-1.5 bg-blue-500/10 border-b ind-border text-xs flex items-center justify-between gap-4 shrink-0 tabular-nums">
          <span className="font-medium text-[#1677ff]">
            {taskProgress.status === 'PENDING'
              ? `排队中${taskProgress.queuePosition ? ` (#${taskProgress.queuePosition})` : ''}...`
              : taskProgress.status === 'CANCELING'
                ? '正在取消求解...'
                : `求解中 · 第 ${taskProgress.generation} 代 · 评估 ${taskProgress.evaluations} 次`}
          </span>
          <div className="flex-1 max-w-md h-2 rounded-full bg-slate-300/50 overflow-hidden">
            <div
              className="h-full bg-[#1677ff] transition-all"
              style={{ width: `${solveProgressPct}%` }}
            />
          </div>
          <span>
            最优利用率 {(taskProgress.bestUtilization * 100).toFixed(1)}% · 已装 {taskProgress.placedCount} 件 ·{' '}
            {(taskProgress.elapsedMs / 1000).toFixed(1)}s
          </span>
        </div>
      )}

      {banner && (
        <div
          className={`px-4 py-1.5 border-b ind-border text-xs flex items-center justify-between shrink-0 ${
            banner.type === 'err'
              ? 'bg-red-500/15 text-[#cf1322] dark:text-[#ff7875]'
              : banner.type === 'ok'
                ? 'bg-emerald-500/15 text-[#16803d] dark:text-[#52c41a]'
                : 'bg-blue-500/10 text-[#1677ff]'
          }`}
        >
          <span>{banner.text}</span>
          <button onClick={() => setBanner(null)} className="cursor-pointer">
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* 求解参数抽屉 */}
      {showSolveConfig && (
        <div className="px-4 py-2.5 ind-subtle border-b ind-border flex flex-wrap items-center gap-4 text-xs shrink-0">
          <label className="flex items-center gap-1.5">
            模式
            <select
              value={solveMode}
              onChange={(e) => setSolveMode(e.target.value as SolveMode)}
              className="h-7 px-2 rounded border ind-border ind-panel"
            >
              <option value="SINGLE">单箱装载</option>
              <option value="MULTI">多箱装载</option>
            </select>
          </label>
          {solveMode === 'MULTI' && (
            <label className="flex items-center gap-1.5">
              最大箱数
              <input
                type="number"
                min={1}
                max={20}
                value={maxContainers}
                onChange={(e) => setMaxContainers(Math.max(1, Number(e.target.value)))}
                className="h-7 w-14 px-2 rounded border ind-border ind-panel tabular-nums"
              />
            </label>
          )}
          <label className="flex items-center gap-1.5">
            优化目标
            <select
              value={solveObjective}
              onChange={(e) => setSolveObjective(e.target.value as SolveObjective)}
              className="h-7 px-2 rounded border ind-border ind-panel"
            >
              <option value="VOLUME">体积利用率优先</option>
              <option value="VALUE">货物价值优先</option>
            </select>
          </label>
          <label className="flex items-center gap-1.5">
            预算模式
            <select
              value={budgetMode}
              onChange={(e) => setBudgetMode(e.target.value as BudgetMode)}
              className="h-7 px-2 rounded border ind-border ind-panel"
            >
              <option value="TIME">按耗时 (秒)</option>
              <option value="EVALUATIONS">按评估次数</option>
            </select>
          </label>
          {budgetMode === 'TIME' ? (
            <input
              type="number"
              min={1}
              max={300}
              step={1}
              value={timeBudgetSec}
              onChange={(e) => setTimeBudgetSec(Math.max(1, Math.min(300, Number(e.target.value))))}
              className="h-7 w-20 px-2 rounded border ind-border ind-panel tabular-nums"
            />
          ) : (
            <input
              type="number"
              min={50}
              max={5000}
              step={50}
              value={maxEvaluations}
              onChange={(e) => setMaxEvaluations(Number(e.target.value))}
              className="h-7 w-20 px-2 rounded border ind-border ind-panel tabular-nums"
            />
          )}
          <label
            className="flex items-center gap-1.5 cursor-pointer"
            title="开启后单件尺寸通过箱门即可，箱内允许举升堆叠至箱体内高（如 40HQ 2698mm，支持 885mm×3层=2655mm）"
          >
            <input
              type="checkbox"
              checked={allowLiftInsideDoor}
              onChange={(e) => setAllowLiftInsideDoor(e.target.checked)}
            />
            允许箱内举升（单件过门·按箱体内高堆叠）
          </label>
          <button
            onClick={() => setShowSolveConfig(false)}
            className="ml-auto text-xs ind-text-secondary hover:text-[#1677ff] cursor-pointer"
          >
            收起配置
          </button>
        </div>
      )}

      {/* 同批次多策略对比快捷切换条（极限利用率 / 平衡推荐 / 同型号堆叠优先 / 自由极限参考） */}
      {(() => {
        if (!currentSolution) return null;
        const batchSols = currentSolution.taskId
          ? solutions.filter((s) => s.taskId === currentSolution.taskId)
          : solutions.filter((s) => currentOrder && s.orderRevision === currentOrder.revision).slice(0, 5);
        if (batchSols.length < 2) return null;
        return (
          <div className="px-3 py-1.5 ind-subtle border-b ind-border flex items-center gap-2 text-xs shrink-0 overflow-x-auto">
            <span className="ind-text-secondary font-medium shrink-0">对比方案：</span>
            {batchSols.map((s) => {
              const active = s.id === currentSolution.id;
              const shortLabel = s.name.replace(/^方案\s*#\d+\s*·\s*/, '');
              const isRelaxed =
                Boolean(s.plans?.[0]?.rules?.relaxedLayout) || shortLabel.includes('自由极限参考');
              return (
                <button
                  key={s.id}
                  type="button"
                  onClick={() => {
                    if (active) return;
                    void (async () => {
                      const full = await api.getSolution(s.id);
                      setCurrentSolution(full);
                      if (full.plans?.[0]) await selectPlanById(full.plans[0].planId);
                    })();
                  }}
                  className={`h-7 px-2.5 rounded border flex items-center gap-1.5 shrink-0 cursor-pointer tabular-nums transition ${
                    active
                      ? isRelaxed
                        ? 'border-amber-500 bg-amber-500/10 text-amber-700 dark:text-amber-300 font-semibold'
                        : 'border-[#1677ff] bg-[var(--color-selected-bg)] text-[#1677ff] font-semibold'
                      : isRelaxed
                        ? 'border-amber-500/40 ind-panel hover:border-amber-500'
                        : 'ind-border ind-panel hover:border-[#1677ff]'
                  }`}
                  title={`切换到方案 #${s.id}：${s.name}`}
                >
                  {isRelaxed && (
                    <span className="px-1 py-0.2 rounded text-[10px] font-semibold bg-amber-500/15 text-amber-700 dark:text-amber-300">
                      参考
                    </span>
                  )}
                  <span>{shortLabel}</span>
                  <span className="opacity-80">
                    {(s.totalUtilization * 100).toFixed(1)}% · {s.totalPlaced}件
                  </span>
                  {s.adopted && <Star className="w-3 h-3 fill-amber-400 text-amber-400" />}
                </button>
              );
            })}
          </div>
        );
      })()}

      {(currentPlan?.rules?.relaxedLayout ||
        currentSolution?.plans?.[0]?.rules?.relaxedLayout ||
        currentSolution?.name?.includes('自由极限参考')) && (
        <div className="px-3 py-1.5 bg-amber-500/10 border-b border-amber-500/30 text-amber-800 dark:text-amber-200 text-xs flex items-center gap-2 shrink-0">
          <span className="px-1.5 py-0.5 rounded bg-amber-500/20 font-semibold shrink-0">自由极限参考</span>
          <span>
            本方案已忽略直线装入顺序与箱门净空限制，允许跨列搭接（支撑率 ≥ 30%）并仅保留箱内边界/防穿模/数量守恒门禁；超门高或搭接件已在右侧校验提示中列出，现场请结合叉车与垫板执行。
          </span>
        </div>
      )}

      {/* §4.3 中间三栏主区域：左侧面板 + 3D 视口 + 右侧面板 */}
      <div className="flex-1 min-h-0 flex overflow-hidden">
        {/* 左侧面板（可折叠、可拖动宽度） */}
        {!leftPanelCollapsed && (
          <>
            <aside
              style={{ width: leftPanelWidth }}
              className="ind-panel border-r ind-border flex flex-col min-h-0 shrink-0"
            >
              <div className="h-10 px-2 border-b ind-border flex items-center justify-between shrink-0">
                <div className="flex items-center gap-1">
                  {(
                    [
                      ['cargo', '货物'],
                      ['display', '显示'],
                      ['clip', '剖切'],
                    ] as [LeftTab, string][]
                  ).map(([k, label]) => (
                    <button
                      key={k}
                      onClick={() => setLeftTab(k)}
                      className={`h-7 px-2.5 rounded text-xs font-medium cursor-pointer ${
                        leftTab === k
                          ? 'bg-[var(--color-selected-bg)] text-[#1677ff] dark:text-[#69b1ff]'
                          : 'ind-text-secondary hover:bg-slate-500/10'
                      }`}
                    >
                      {label}
                    </button>
                  ))}
                </div>
                <button
                  onClick={() => setLeftPanelCollapsed(true)}
                  className="p-1 rounded hover:bg-slate-500/10 ind-text-secondary cursor-pointer"
                  title="收起左侧面板"
                >
                  <PanelLeftClose className="w-4 h-4" />
                </button>
              </div>

              <div className="flex-1 min-h-0 overflow-y-auto p-3 space-y-3">
                {leftTab === 'cargo' && (
                  <>
                    <div className="relative">
                      <Search className="w-3.5 h-3.5 absolute left-2.5 top-1/2 -translate-y-1/2 ind-text-secondary" />
                      <input
                        value={cargoSearch}
                        onChange={(e) => setCargoSearch(e.target.value)}
                        placeholder="搜索货物编码或名称..."
                        className="w-full h-8 pl-8 pr-2.5 rounded border ind-border ind-subtle text-xs"
                      />
                    </div>

                    {(highlightedItemCode || hiddenItemCodes.length > 0) && (
                      <div className="flex items-center justify-between text-[11px] px-2 py-1 rounded bg-blue-500/10 text-[#1677ff]">
                        <span>
                          {highlightedItemCode ? `已高亮 ${highlightedItemCode}` : ''}
                          {hiddenItemCodes.length > 0 ? ` 已隐藏 ${hiddenItemCodes.length} 类` : ''}
                        </span>
                        <button
                          onClick={() => {
                            setHighlightedItemCode(null);
                            clearHiddenItemCodes();
                          }}
                          className="underline cursor-pointer"
                        >
                          重置
                        </button>
                      </div>
                    )}

                    {cargoCards.length === 0 ? (
                      <div className="text-xs ind-text-secondary text-center py-6">当前订单暂无货物</div>
                    ) : (
                      <div className="space-y-2">
                        {cargoCards.map((c) => {
                          const isHidden = hiddenItemCodes.includes(c.code);
                          const isHighlighted = highlightedItemCode === c.code;
                          const pct = c.quantity > 0 ? Math.min(100, Math.round((c.placedInCurrentBox / c.quantity) * 100)) : 0;
                          return (
                            <div
                              key={c.code}
                              onClick={() => setHighlightedItemCode(isHighlighted ? null : c.code)}
                              className={`p-2.5 rounded-md border transition cursor-pointer ${
                                isHighlighted
                                  ? 'border-[#1677ff] bg-[var(--color-selected-bg)]'
                                  : 'ind-border ind-subtle hover:border-[#1677ff]/60'
                              } ${isHidden ? 'opacity-50' : ''}`}
                            >
                              <div className="flex items-center justify-between gap-2">
                                <div className="flex items-center gap-1.5 min-w-0">
                                  <span
                                    className="w-3 h-3 rounded-sm shrink-0"
                                    style={{ backgroundColor: c.color }}
                                  />
                                  <span className="text-xs font-semibold truncate">
                                    {c.code} {c.name}
                                  </span>
                                  {c.priority === 'MUST' && (
                                    <span className="text-[10px] px-1 rounded bg-red-500/15 text-[#cf1322] dark:text-[#ff7875] shrink-0">
                                      必装
                                    </span>
                                  )}
                                </div>
                                <button
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    toggleHiddenItemCode(c.code);
                                  }}
                                  className="p-1 rounded hover:bg-slate-500/15 ind-text-secondary cursor-pointer"
                                  title={isHidden ? '显示该类型货物' : '隐藏该类型货物'}
                                >
                                  {isHidden ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                                </button>
                              </div>
                              <div className="text-[11px] ind-text-secondary tabular-nums mt-1">
                                {c.lengthMm}×{c.widthMm}×{c.heightMm} mm · {c.weightKg ?? '未知'}kg · {c.levelTag}
                              </div>
                              <div className="mt-1.5 flex items-center justify-between text-[11px] tabular-nums">
                                <span>本箱已装 {c.placedInCurrentBox} / {c.quantity}</span>
                                <span>{pct}%</span>
                              </div>
                              <div className="h-1.5 rounded-full bg-slate-300/40 overflow-hidden mt-1">
                                <div
                                  className="h-full rounded-full"
                                  style={{ width: `${pct}%`, backgroundColor: c.color }}
                                />
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </>
                )}

                {leftTab === 'display' && (
                  <div className="space-y-4 text-xs">
                    <div>
                      <div className="font-semibold mb-1.5">箱体显示模式（§11.6）</div>
                      <div className="grid grid-cols-2 gap-1.5">
                        {(
                          [
                            ['TRANSPARENT', '半透明墙体'],
                            ['FRAME', '仅线框'],
                            ['SOLID', '实体墙体'],
                            ['FLOOR_ONLY', '仅底板'],
                            ['HIDDEN', '隐藏箱体'],
                          ] as [ContainerDisplayMode, string][]
                        ).map(([m, label]) => (
                          <button
                            key={m}
                            onClick={() => setContainerMode(m)}
                            className={`h-8 px-2 rounded border text-left cursor-pointer ${
                              containerMode === m
                                ? 'border-[#1677ff] bg-[var(--color-selected-bg)] text-[#1677ff]'
                                : 'ind-border ind-subtle'
                            }`}
                          >
                            {label}
                          </button>
                        ))}
                      </div>
                    </div>

                    <div>
                      <div className="font-semibold mb-1.5">货物着色模式（§12.4）</div>
                      <select
                        value={colorMode}
                        onChange={(e) => setColorMode(e.target.value as ColorMode)}
                        className="w-full h-8 px-2 rounded border ind-border ind-subtle"
                      >
                        <option value="TYPE">按货物类型（色盲友好）</option>
                        <option value="LEVEL">按层级标签 (BOTTOM/ANY/TOP)</option>
                        <option value="WEIGHT">按重量热力梯度</option>
                        <option value="STEP">按装载步骤顺序</option>
                        <option value="GROUP">按货物分组</option>
                        <option value="STATUS">按校验状态 (正常/警告/错误)</option>
                      </select>
                    </div>

                    <div>
                      <div className="font-semibold mb-1.5">装入路径预览（§21.5）</div>
                      <select
                        value={pathMode}
                        onChange={(e) => setPathMode(e.target.value as PathDisplayMode)}
                        className="w-full h-8 px-2 rounded border ind-border ind-subtle"
                      >
                        <option value="OFF">隐藏全部路径</option>
                        <option value="CURRENT">显示当前货物路径</option>
                        <option value="BATCH">显示当前批次路径</option>
                      </select>
                    </div>

                    <div className="space-y-2 pt-1">
                      <div className="font-semibold">辅助视觉开关</div>
                      {[
                        ['显示货物边线', showEdges, setShowEdges],
                        ['显示三维重心与投影', showCog, setShowCog],
                        ['显示地面 500mm 网格', showGrid, setShowGrid],
                        ['显示业务坐标轴', showAxes, setShowAxes],
                        ['显示外侧尺寸标注', showDimensions, setShowDimensions],
                        ['显示目标位置绿色虚线框', showTargetOutline, setShowTargetOutline],
                        ['显示未来货物（幽灵模式）', ghostMode, setGhostMode],
                      ].map(([label, val, setter]) => (
                        <label key={label as string} className="flex items-center justify-between cursor-pointer">
                          <span>{label as string}</span>
                          <input
                            type="checkbox"
                            checked={val as boolean}
                            onChange={(e) => (setter as (v: boolean) => void)(e.target.checked)}
                            className="cursor-pointer"
                          />
                        </label>
                      ))}
                    </div>
                  </div>
                )}

                {leftTab === 'clip' && (
                  <div className="space-y-4 text-xs">
                    <div className="ind-text-secondary">
                      拖动滑块沿业务 X（长）、Y（宽）、Z（高）方向实时剖切集装箱内部货物。
                    </div>
                    {(
                      [
                        ['X 轴（箱长方向）', 'x', clipX],
                        ['Y 轴（箱宽方向）', 'y', clipY],
                        ['Z 轴（箱高方向）', 'z', clipZ],
                      ] as [string, 'x' | 'y' | 'z', number][]
                    ).map(([label, axis, val]) => (
                      <div key={axis} className="space-y-1">
                        <div className="flex justify-between tabular-nums">
                          <span>{label}</span>
                          <span className="font-medium">{Math.round(val * 100)}%</span>
                        </div>
                        <input
                          type="range"
                          min={0.05}
                          max={1}
                          step={0.01}
                          value={val}
                          onChange={(e) => setClip(axis, Number(e.target.value))}
                          className="w-full accent-[#1677ff]"
                        />
                      </div>
                    ))}
                    <button
                      onClick={() => {
                        resetClip();
                        setLayerFilterZ(null);
                      }}
                      className="w-full h-8 rounded border ind-border hover:border-[#1677ff] flex items-center justify-center gap-1 cursor-pointer"
                    >
                      <RotateCcw className="w-3.5 h-3.5" /> 一键恢复全部显示
                    </button>

                    {/* §16.3 按真实底面 Z 坐标分层查看 */}
                    <div className="pt-3 border-t ind-border space-y-2">
                      <div className="flex items-center justify-between">
                        <span className="font-semibold flex items-center gap-1">
                          <Layers className="w-3.5 h-3.5 text-[#1677ff]" /> 按底面高度分层查看
                        </span>
                        <select
                          value={layerFilterMode}
                          onChange={(e) => setLayerFilterMode(e.target.value as LayerFilterMode)}
                          className="h-6 px-1.5 rounded border ind-border ind-subtle text-[11px]"
                        >
                          <option value="EXACT">仅看该层</option>
                          <option value="UP_TO">累计至该层</option>
                        </select>
                      </div>
                      {zLayers.length === 0 ? (
                        <div className="ind-text-secondary text-[11px]">暂无分层数据</div>
                      ) : (
                        <div className="space-y-1">
                          <button
                            onClick={() => setLayerFilterZ(null)}
                            className={`w-full h-7 px-2 rounded border text-left flex items-center justify-between cursor-pointer ${
                              layerFilterZ === null
                                ? 'border-[#1677ff] bg-[var(--color-selected-bg)] text-[#1677ff]'
                                : 'ind-border ind-subtle'
                            }`}
                          >
                            <span>全部层</span>
                            <span className="tabular-nums">{activePlacements.length} 件</span>
                          </button>
                          {zLayers.map((ly) => (
                            <button
                              key={ly.z}
                              onClick={() => setLayerFilterZ(layerFilterZ === ly.z ? null : ly.z)}
                              className={`w-full h-7 px-2 rounded border text-left flex items-center justify-between tabular-nums cursor-pointer ${
                                layerFilterZ === ly.z
                                  ? 'border-[#1677ff] bg-[var(--color-selected-bg)] text-[#1677ff]'
                                  : 'ind-border ind-subtle'
                              }`}
                            >
                              <span>第 {ly.index} 层 · Z={ly.z}mm</span>
                              <span>{ly.count} 件</span>
                            </button>
                          ))}
                        </div>
                      )}
                    </div>
                  </div>
                )}
              </div>
            </aside>
            <div
              onMouseDown={(e) => startResize('left', e.clientX)}
              className="w-1.5 cursor-col-resize hover:bg-[#1677ff]/40 transition shrink-0"
              title="拖动调整左侧面板宽度"
            />
          </>
        )}

        {/* 中间 three.js 3D 视口（§6.6） */}
        <section
          ref={sceneHostRef}
          className="relative flex-1 min-w-0 min-h-0 overflow-hidden bg-[var(--color-scene-bg)]"
        >
          <div ref={mountRef} className="w-full h-full" />

          {/* 展开被收起的侧边栏快捷按钮 */}
          {leftPanelCollapsed && (
            <button
              onClick={() => setLeftPanelCollapsed(false)}
              className="absolute top-3 left-3 z-20 h-8 w-8 rounded-md ind-panel border shadow-sm flex items-center justify-center hover:border-[#1677ff] cursor-pointer"
              title="展开左侧面板"
            >
              <PanelLeftOpen className="w-4 h-4" />
            </button>
          )}
          {rightPanelCollapsed && (
            <button
              onClick={() => setRightPanelCollapsed(false)}
              className="absolute top-3 right-3 z-20 h-8 w-8 rounded-md ind-panel border shadow-sm flex items-center justify-center hover:border-[#1677ff] cursor-pointer"
              title="展开右侧面板"
            >
              <PanelRightOpen className="w-4 h-4" />
            </button>
          )}

          {/* §6.2.1 主视口 3D / 2D 平面图切换条 */}
          {currentPlan && (
            <div className="absolute top-3 left-14 z-30 ind-panel border rounded-md shadow-sm p-0.5 flex items-center gap-0.5 text-xs">
              <button
                type="button"
                onClick={() => setViewportMode('3D')}
                className={`h-7 px-2.5 rounded cursor-pointer transition ${
                  viewportMode === '3D'
                    ? 'bg-[#1677ff] text-white font-medium'
                    : 'ind-text-secondary hover:bg-slate-500/10'
                }`}
              >
                三维视图
              </button>
              <button
                type="button"
                onClick={() => setViewportMode('2D')}
                className={`h-7 px-2.5 rounded cursor-pointer transition ${
                  viewportMode === '2D'
                    ? 'bg-[#1677ff] text-white font-medium'
                    : 'ind-text-secondary hover:bg-slate-500/10'
                }`}
              >
                二维平面图
              </button>
            </div>
          )}

          {/* M9 二维平面装箱图覆盖层（共享同一份正式 Placement 坐标，不销毁 WebGL 上下文） */}
          {viewportMode === '2D' && currentPlan && (
            <div className="absolute inset-0 z-20 pt-12 bg-[var(--color-page-bg)]">
              <PlanarDrawingView
                plan={currentPlan}
                placements={activePlacements}
                orderItems={orderDetail?.items ?? []}
                orderName={currentOrder?.name}
                selectedIds={selectedIds}
                highlightedItemCode={highlightedItemCode}
                onSelectPlacement={(p) => {
                  setSelectedPlacement(p);
                  setSelectedIds([p.id]);
                  sceneRef.current?.setSelectedIds([p.id]);
                  setRightTab('detail');
                }}
                onHighlightCode={(code) => setHighlightedItemCode(code)}
                editMode={editMode}
                onToggleEditMode={toggleEditMode}
                canUndo={draftUndoStack.length > 0}
                savingDraft={savingDraft}
                hasPhysicsErrors={Boolean(liveReport && !liveReport.valid)}
                onSafeMove={(id, x, y) => handleSafeMove(id, x, y)}
                onSafeSlide={handleSafeSlide}
                onSafeRotate={handleSafeRotate}
                onSafeSwap={handleSafeSwap}
                onSafeRemove={handleSafeRemove}
                onSafeAdd={handleSafeAdd}
                onUndo={undoDraft}
                onReset={resetDraft}
                onSaveDraft={() => void saveDraftAsDerived()}
              />
            </div>
          )}

          {/* §6.6 顶部悬浮视角预设栏 */}
          <div className="absolute top-3 left-1/2 -translate-x-1/2 z-10 ind-panel border rounded-md shadow-sm px-1.5 py-1 flex items-center gap-1 text-xs">
            {(
              [
                ['ISO', '等轴测'],
                ['TOP', '俯视'],
                ['LEFT', '左视'],
                ['RIGHT', '右视'],
                ['DOOR', '箱门'],
                ['INSIDE', '箱内'],
              ] as [CameraPreset, string][]
            ).map(([preset, label]) => (
              <button
                key={preset}
                onClick={() => {
                  setCameraMode('FREE');
                  sceneRef.current?.setCameraPreset(preset, true);
                }}
                className="h-7 px-2 rounded hover:bg-slate-500/10 transition cursor-pointer"
              >
                {label}
              </button>
            ))}
            <div className="w-px h-4 bg-[var(--color-border)] mx-0.5" />
            <button
              onClick={() => sceneRef.current?.setCameraPreset('ISO', true)}
              className="h-7 px-2 rounded hover:bg-slate-500/10 flex items-center gap-1 cursor-pointer"
              title="重置默认视角"
            >
              <RotateCcw className="w-3.5 h-3.5" />
            </button>
            <button
              onClick={toggleFullscreen}
              className="h-7 px-2 rounded hover:bg-slate-500/10 flex items-center gap-1 cursor-pointer"
              title="全屏查看三维场景"
            >
              <Maximize className="w-3.5 h-3.5" />
            </button>
          </div>

          {/* §6.6 右侧浮动快捷工具栏 */}
          <div className="absolute right-3 top-1/2 -translate-y-1/2 z-10 ind-panel border rounded-md shadow-sm p-1 flex flex-col gap-1">
            {[
              { icon: ZoomIn, title: '放大视角', onClick: () => sceneRef.current?.zoomBy(0.8), active: false },
              { icon: ZoomOut, title: '缩小视角', onClick: () => sceneRef.current?.zoomBy(1.25), active: false },
              {
                icon: Scissors,
                title: '剖切控制',
                onClick: () => {
                  setLeftPanelCollapsed(false);
                  setLeftTab('clip');
                },
                active: clipX < 0.99 || clipY < 0.99 || clipZ < 0.99,
              },
              {
                icon: Box,
                title: '切换透明/线框箱体',
                onClick: () => setContainerMode(containerMode === 'TRANSPARENT' ? 'FRAME' : 'TRANSPARENT'),
                active: containerMode === 'FRAME',
              },
              {
                icon: Crosshair,
                title: '显示/隐藏三维重心',
                onClick: () => setShowCog(!showCog),
                active: showCog,
              },
              {
                icon: Route,
                title: '切换装入路径显示',
                onClick: () => setPathMode(pathMode === 'OFF' ? 'BATCH' : 'OFF'),
                active: pathMode !== 'OFF',
              },
              {
                icon: Move,
                title: '3D 单件拖拽微调',
                onClick: toggleEditMode,
                active: editMode,
              },
            ].map((btn) => {
              const Icon = btn.icon;
              return (
                <button
                  key={btn.title}
                  onClick={btn.onClick}
                  title={btn.title}
                  aria-label={btn.title}
                  className={`w-8 h-8 rounded flex items-center justify-center transition cursor-pointer ${
                    btn.active
                      ? 'bg-[#1677ff] text-white'
                      : 'hover:bg-slate-500/10 ind-text-secondary'
                  }`}
                >
                  <Icon className="w-4 h-4" />
                </button>
              );
            })}
          </div>

          {/* 3D 手动调整悬浮操作栏（严格受物理约束保护，非法移动自动回弹） */}
          {editMode && viewportMode === '3D' && (
            <div className="absolute top-14 left-1/2 -translate-x-1/2 z-20 ind-panel border-2 border-[#1677ff] rounded-lg shadow-lg px-3 py-2 flex flex-wrap items-center gap-2 text-xs">
              <span className="font-semibold text-[#1677ff]">安全手动调整</span>
              <span className="ind-text-secondary">步进</span>
              {[10, 50].map((v) => (
                <button
                  key={v}
                  onClick={() => setSnapMm(v)}
                  className={`h-6 px-2 rounded border cursor-pointer tabular-nums ${
                    snapMm === v ? 'bg-[#1677ff] text-white border-[#1677ff]' : 'ind-border'
                  }`}
                >
                  {v}mm
                </button>
              ))}
              {selectedPlacement && (
                <>
                  <button
                    onClick={() => {
                      if (!draftPlacements) return;
                      const dz = computeDropZ(selectedPlacement, draftPlacements);
                      handleSafeMove(selectedPlacement.id, selectedPlacement.x, selectedPlacement.y, dz);
                    }}
                    className="h-6 px-2 rounded border ind-border hover:border-[#1677ff] flex items-center gap-1 cursor-pointer"
                  >
                    <ArrowDownToLine className="w-3 h-3" /> 落地
                  </button>
                  <button
                    onClick={() => handleSafeRotate(selectedPlacement.id)}
                    className="h-6 px-2 rounded border ind-border hover:border-[#1677ff] flex items-center gap-1 cursor-pointer"
                    title="在允许朝向间安全旋转 90°"
                  >
                    <RotateCw className="w-3 h-3" /> 旋转90°
                  </button>
                  <button
                    onClick={() => handleSafeRemove(selectedPlacement.id)}
                    className="h-6 px-2 rounded border border-red-300 dark:border-red-800 text-[#cf1322] dark:text-[#ff7875] hover:bg-red-500/10 flex items-center gap-1 cursor-pointer"
                    title="移出本箱（上方无压货时允许）"
                  >
                    <Trash2 className="w-3 h-3" /> 移出
                  </button>
                </>
              )}
              <button
                onClick={undoDraft}
                disabled={draftUndoStack.length === 0}
                className="h-6 px-2 rounded border ind-border disabled:opacity-40 flex items-center gap-1 cursor-pointer"
              >
                <Undo2 className="w-3 h-3" /> 撤销
              </button>
              <button
                onClick={resetDraft}
                className="h-6 px-2 rounded border ind-border flex items-center gap-1 cursor-pointer"
              >
                <RotateCcw className="w-3 h-3" /> 重置
              </button>
              <button
                onClick={() => void saveDraftAsDerived()}
                disabled={savingDraft || Boolean(liveReport && !liveReport.valid)}
                className="h-6 px-2.5 rounded bg-[#16803d] text-white font-medium disabled:opacity-40 flex items-center gap-1 cursor-pointer"
              >
                <Save className="w-3 h-3" /> {savingDraft ? '保存中...' : '保存为新方案'}
              </button>
            </div>
          )}

          {/* §15.1 鼠标悬停轻量浮层 Tooltip（独立订阅，零工作台重渲染） */}
          <SceneHoverTooltip
            subscribe={subscribeHover}
            disabled={editMode}
            getHostWidth={() => sceneHostRef.current?.clientWidth ?? 800}
          />

          {/* 短提示 Toast（如「已切换为自由视角」） */}
          {toastMsg && (
            <div className="absolute bottom-14 left-1/2 -translate-x-1/2 z-30 px-3 py-1.5 rounded-full bg-slate-900/85 text-white text-xs shadow">
              {toastMsg}
            </div>
          )}

          {/* §6.6 左下角状态 HUD */}
          {currentPlan && (
            <div className="absolute bottom-3 left-3 z-10 ind-panel border rounded-md px-2.5 py-1.5 text-[11px] tabular-nums shadow-sm pointer-events-none">
              <div className="font-semibold">
                {currentPlan.container.name} · 第 {currentPlan.containerNo} 箱
              </div>
              <div className="ind-text-secondary">
                已显示 {liveStats?.placedCount ?? 0} / {liveStats?.totalInBox ?? 0} 件 · {containerMode}
              </div>
            </div>
          )}

          {/* §9.4 底部居中多箱切换标签 */}
          {currentSolution?.plans && currentSolution.plans.length > 1 && (
            <div className="absolute bottom-3 left-1/2 -translate-x-1/2 z-10 ind-panel border rounded-md shadow-sm p-1 flex items-center gap-1 text-xs">
              {currentSolution.plans.map((p) => (
                <button
                  key={p.planId}
                  onClick={() => void selectPlanById(p.planId)}
                  className={`h-7 px-2.5 rounded tabular-nums cursor-pointer ${
                    currentPlan?.planId === p.planId
                      ? 'bg-[#1677ff] text-white font-medium'
                      : 'hover:bg-slate-500/10'
                  }`}
                >
                  第{p.containerNo}箱 {(p.summary.utilization * 100).toFixed(1)}%
                </button>
              ))}
            </div>
          )}

          {/* §15.7 孤立查看退出浮标 */}
          {isolatedIds && (
            <div className="absolute top-14 right-14 z-20 px-3 py-1.5 rounded-md bg-amber-500 text-white text-xs font-medium shadow flex items-center gap-2">
              <span>孤立查看中（仅显示 {isolatedIds.length} 件）</span>
              <button
                onClick={() => setIsolatedIds(null)}
                className="underline cursor-pointer"
              >
                恢复全部 (Esc)
              </button>
            </div>
          )}

          {/* §30.5 WebGL 不可用友好降级卡片 */}
          {webglError && (
            <div className="absolute inset-0 z-30 flex items-center justify-center p-6 bg-[var(--color-scene-bg)]">
              <div className="ind-panel border rounded-lg p-6 max-w-md space-y-3 shadow">
                <div className="flex items-center gap-2 text-[#cf1322] font-semibold text-sm">
                  <AlertTriangle className="w-5 h-5" />
                  当前浏览器或设备无法初始化三维渲染
                </div>
                <div className="text-xs ind-text-secondary space-y-1">
                  <div>请尝试以下操作：</div>
                  <div>1. 更新浏览器至最新版本。</div>
                  <div>2. 在浏览器设置中开启硬件加速。</div>
                  <div>3. 检查显卡驱动是否正常。</div>
                  <div>4. 更换支持 WebGL 的设备。</div>
                </div>
                <div className="text-xs text-[#1677ff]">
                  您仍可在右侧正常查看方案统计、装载步骤清单、未装清单及导出 PDF / CAD / JSON 数据。
                </div>
              </div>
            </div>
          )}

          {!currentPlan && !webglError && (
            <div className="absolute inset-0 flex items-center justify-center pointer-events-none">
              <div className="ind-panel border rounded-lg px-6 py-5 text-center shadow-sm max-w-sm">
                <Box className="w-8 h-8 text-[#1677ff] mx-auto mb-2" />
                <div className="text-sm font-semibold">暂无三维装箱方案</div>
                <div className="text-xs ind-text-secondary mt-1">
                  请在上方选择订单后点击「开始求解」，或导入已有的 JSON 装箱方案。
                </div>
              </div>
            </div>
          )}
        </section>

        {/* 右侧面板（可折叠、可拖动宽度，§6.5） */}
        {!rightPanelCollapsed && (
          <>
            <div
              onMouseDown={(e) => startResize('right', e.clientX)}
              className="w-1.5 cursor-col-resize hover:bg-[#1677ff]/40 transition shrink-0"
              title="拖动调整右侧面板宽度"
            />
            <aside
              style={{ width: rightPanelWidth }}
              className="ind-panel border-l ind-border flex flex-col min-h-0 shrink-0"
            >
              <div className="h-10 px-2 border-b ind-border flex items-center justify-between shrink-0">
                <div className="flex items-center gap-1">
                  {(
                    [
                      ['stats', '统计'],
                      ['detail', '详情'],
                      ['unplaced', `未装(${sortedUnplaced.length})`],
                      ['issues', `校验(${activeIssues.length})`],
                    ] as [RightTab, string][]
                  ).map(([k, label]) => (
                    <button
                      key={k}
                      onClick={() => setRightTab(k)}
                      className={`h-7 px-2 rounded text-xs font-medium cursor-pointer ${
                        rightTab === k
                          ? 'bg-[var(--color-selected-bg)] text-[#1677ff] dark:text-[#69b1ff]'
                          : 'ind-text-secondary hover:bg-slate-500/10'
                      }`}
                    >
                      {label}
                    </button>
                  ))}
                </div>
                <button
                  onClick={() => setRightPanelCollapsed(true)}
                  className="p-1 rounded hover:bg-slate-500/10 ind-text-secondary cursor-pointer"
                  title="收起右侧面板"
                >
                  <PanelRightClose className="w-4 h-4" />
                </button>
              </div>

              <div className="flex-1 min-h-0 overflow-y-auto p-3 space-y-3 text-xs">
                {rightTab === 'stats' && (
                  liveStats && currentPlan ? (
                    <div className="space-y-3">
                      {/* §23.1 当前进度 vs 最终方案双维度对照 */}
                      <div className="p-3 rounded-md border ind-border ind-subtle space-y-2">
                        <div className="flex items-center justify-between">
                          <span className="ind-text-secondary">当前已到位体积利用率</span>
                          <span className="text-[11px] ind-text-secondary tabular-nums">
                            最终方案 {(currentPlan.summary.utilization * 100).toFixed(2)}%
                          </span>
                        </div>
                        <div className="text-2xl font-semibold tabular-nums text-[#1677ff]">
                          {(liveStats.utilization * 100).toFixed(2)}%
                        </div>
                        <div className="h-2 rounded-full bg-slate-300/40 overflow-hidden">
                          <div
                            className="h-full bg-[#1677ff] transition-all"
                            style={{ width: `${Math.min(100, liveStats.utilization * 100)}%` }}
                          />
                        </div>
                        <div className="flex items-center justify-between text-[11px] ind-text-secondary tabular-nums pt-0.5">
                          <span>已到位 {liveStats.placedCount} / {liveStats.totalInBox} 件</span>
                          <span>最终总重 {currentPlan.summary.totalWeightKg.toFixed(1)} kg</span>
                        </div>
                      </div>

                      <div className="grid grid-cols-2 gap-2 tabular-nums">
                        <div className="p-2.5 rounded border ind-border ind-subtle">
                          <div className="ind-text-secondary">本箱已到位</div>
                          <div className="text-base font-semibold mt-0.5">
                            {liveStats.placedCount} / {liveStats.totalInBox} 件
                          </div>
                        </div>
                        <button
                          onClick={() => setRightTab('unplaced')}
                          className="p-2.5 rounded border ind-border ind-subtle text-left hover:border-[#1677ff] cursor-pointer"
                        >
                          <div className="ind-text-secondary">整单未装</div>
                          <div
                            className={`text-base font-semibold mt-0.5 ${
                              (currentSolution?.totalUnplaced ?? 0) > 0 ? 'text-[#cf1322]' : 'text-[#16803d]'
                            }`}
                          >
                            {currentSolution?.totalUnplaced ?? 0} 件
                          </div>
                        </button>
                        <div className="p-2.5 rounded border ind-border ind-subtle">
                          <div className="ind-text-secondary">已装重量</div>
                          <div className="text-base font-semibold mt-0.5">
                            {liveStats.totalWeightKg.toFixed(1)} kg
                          </div>
                          <div className="text-[11px] ind-text-secondary">
                            载重 {(liveStats.weightUtilization * 100).toFixed(1)}%
                          </div>
                        </div>
                        <button
                          onClick={() => setRightTab('issues')}
                          className="p-2.5 rounded border ind-border ind-subtle text-left hover:border-[#1677ff] cursor-pointer"
                        >
                          <div className="ind-text-secondary">约束校验</div>
                          <div
                            className={`text-base font-semibold mt-0.5 ${
                              activeIssues.some((i) => i.level === 'ERROR')
                                ? 'text-[#cf1322]'
                                : 'text-[#16803d]'
                            }`}
                          >
                            {activeIssues.length === 0 ? '全部通过' : `${activeIssues.length} 项`}
                          </div>
                        </button>
                      </div>

                      {/* 重心卡片（§23.6） */}
                      <div className="p-3 rounded-md border ind-border ind-subtle space-y-1.5 tabular-nums">
                        <div className="flex items-center justify-between">
                          <span className="font-semibold">静态质量重心</span>
                          <button
                            onClick={() => setShowCog(!showCog)}
                            className="text-[11px] text-[#1677ff] hover:underline cursor-pointer"
                          >
                            {showCog ? '隐藏3D重心' : '在3D中显示'}
                          </button>
                        </div>
                        {liveStats.cog ? (
                          <>
                            <div>
                              X: {Math.round(liveStats.cog.x)}mm · Y: {Math.round(liveStats.cog.y)}mm · Z:{' '}
                              {Math.round(liveStats.cog.z)}mm
                            </div>
                            <div className="ind-text-secondary">
                              纵向偏移{' '}
                              {(((liveStats.cog.x - currentPlan.container.lengthMm / 2) / currentPlan.container.lengthMm) * 100).toFixed(1)}%
                              · 横向偏移{' '}
                              {(((liveStats.cog.y - currentPlan.container.widthMm / 2) / currentPlan.container.widthMm) * 100).toFixed(1)}%
                            </div>
                          </>
                        ) : (
                          <div className="ind-text-secondary">重量信息不完整或尚未装入，无法计算有效重心</div>
                        )}
                      </div>
                    </div>
                  ) : (
                    <div className="ind-text-secondary text-center py-8">暂无统计数据</div>
                  )
                )}

                {rightTab === 'detail' && (
                  multiSelectSummary ? (
                    <div className="space-y-3 tabular-nums">
                      <div className="font-semibold text-sm">已多选 {multiSelectSummary.count} 件货物</div>
                      <div className="p-3 rounded border ind-border ind-subtle space-y-1.5">
                        <div>汇总体积：{multiSelectSummary.volumeM3.toFixed(3)} m³</div>
                        <div>
                          汇总重量：
                          {multiSelectSummary.weightKg == null
                            ? '包含未知重量货物'
                            : `${multiSelectSummary.weightKg.toFixed(2)} kg`}
                        </div>
                        <div>所在步骤范围：第 {multiSelectSummary.stepRange} 步</div>
                      </div>
                      <div className="grid grid-cols-2 gap-1.5">
                        <button
                          onClick={() =>
                            setIsolatedIds(isolatedIds ? null : selectedIds.slice())
                          }
                          className="h-8 rounded border ind-border hover:border-[#1677ff] cursor-pointer"
                        >
                          {isolatedIds ? '退出孤立查看' : '孤立查看选中'}
                        </button>
                        <button
                          onClick={() => {
                            setSelectedIds([]);
                            setSelectedPlacement(null);
                            setIsolatedIds(null);
                            sceneRef.current?.setSelectedIds([]);
                          }}
                          className="h-8 rounded border ind-border cursor-pointer"
                        >
                          清空多选
                        </button>
                      </div>
                    </div>
                  ) : selectedPlacement ? (
                    <div className="space-y-3 tabular-nums">
                      <div className="flex items-center justify-between">
                        <div>
                          <div className="text-sm font-semibold">{selectedPlacement.id}</div>
                          <div className="ind-text-secondary">类型 {selectedPlacement.itemCode}</div>
                        </div>
                        <button
                          onClick={() => sceneRef.current?.focusOnPlacement(selectedPlacement)}
                          className="h-7 px-2 rounded border ind-border hover:border-[#1677ff] flex items-center gap-1 cursor-pointer"
                        >
                          <Focus className="w-3.5 h-3.5" /> 聚焦
                        </button>
                      </div>

                      <div className="p-2.5 rounded border ind-border ind-subtle space-y-1">
                        <div>实际摆放尺寸：{selectedPlacement.l} × {selectedPlacement.w} × {selectedPlacement.h} mm</div>
                        <div>坐标 (X, Y, Z)：{selectedPlacement.x}, {selectedPlacement.y}, {selectedPlacement.z} mm</div>
                        <div>朝向：{selectedPlacement.orient} · 层级：{selectedPlacement.levelTag} · 优先级：{selectedPlacement.priority}</div>
                        <div>装载顺序：seq #{selectedPlacement.seq} · 第 {selectedPlacement.step} 步</div>
                        <div>
                          自重：{selectedPlacement.weightKg == null ? '未知' : `${selectedPlacement.weightKg} kg`} · 最大承压：
                          {selectedPlacement.maxLoadKg == null ? '不限/未知' : `${selectedPlacement.maxLoadKg} kg`}
                        </div>
                      </div>

                      {/* 安全调整模式下提供带物理门禁的数值精调输入 */}
                      {editMode && (
                        <div className="p-2.5 rounded border border-[#1677ff]/40 space-y-2">
                          <div className="font-semibold text-[#1677ff]">坐标数值微调 (mm·受物理约束保护)</div>
                          <div className="grid grid-cols-3 gap-1.5">
                            {(['x', 'y', 'z'] as const).map((axis) => (
                              <label key={axis} className="space-y-0.5">
                                <span className="uppercase ind-text-secondary">{axis}</span>
                                <input
                                  type="number"
                                  step={snapMm}
                                  value={selectedPlacement[axis]}
                                  onChange={(e) => {
                                    const val = Math.round(Number(e.target.value));
                                    if (!Number.isFinite(val)) return;
                                    const nx = axis === 'x' ? val : selectedPlacement.x;
                                    const ny = axis === 'y' ? val : selectedPlacement.y;
                                    const nz = axis === 'z' ? Math.max(0, val) : selectedPlacement.z;
                                    handleSafeMove(selectedPlacement.id, nx, ny, nz);
                                  }}
                                  className="w-full h-7 px-1.5 rounded border ind-border ind-panel"
                                />
                              </label>
                            ))}
                          </div>
                        </div>
                      )}

                      {/* §15.4 & §15.7 联动按钮 */}
                      <div className="space-y-1.5">
                        <button
                          onClick={() =>
                            setIsolatedIds(
                              isolatedIds?.length === 1 && isolatedIds[0] === selectedPlacement.id
                                ? null
                                : [selectedPlacement.id],
                            )
                          }
                          className={`w-full h-8 rounded border text-left px-3 cursor-pointer ${
                            isolatedIds?.includes(selectedPlacement.id)
                              ? 'border-[#1677ff] bg-[var(--color-selected-bg)] text-[#1677ff]'
                              : 'ind-border hover:border-[#1677ff]'
                          }`}
                        >
                          {isolatedIds?.includes(selectedPlacement.id) ? '退出孤立查看 (Esc)' : '孤立查看当前货物'}
                        </button>
                        <button
                          onClick={() => {
                            const rel = sceneRef.current?.highlightSupportRelations(selectedPlacement.id);
                            if (rel) setSupportInfo(rel);
                          }}
                          className="w-full h-8 rounded border ind-border hover:border-[#1677ff] text-left px-3 cursor-pointer"
                        >
                          查看支撑关系（绿=下方支撑 / 橙=上方承压）
                        </button>
                        <button
                          onClick={() => sceneRef.current?.previewPlacementPath(selectedPlacement)}
                          className="w-full h-8 rounded border ind-border hover:border-[#1677ff] text-left px-3 cursor-pointer"
                        >
                          查看装入路径与目标轮廓
                        </button>
                        <button
                          onClick={() => animRef.current?.seekToStep(selectedPlacement.step)}
                          className="w-full h-8 rounded border ind-border hover:border-[#1677ff] text-left px-3 cursor-pointer"
                        >
                          定位到第 {selectedPlacement.step} 装载步骤
                        </button>
                      </div>

                      {supportInfo && (
                        <div className="p-2.5 rounded border ind-border ind-subtle space-y-1.5">
                          <div className="font-semibold flex items-center justify-between">
                            <span>支撑关系分析（§16.4）</span>
                            <span className="text-[#16803d] dark:text-[#52c41a]">
                              支撑率 {(supportInfo.supportRatio * 100).toFixed(1)}%
                            </span>
                          </div>
                          {supportInfo.isOnFloor ? (
                            <div>直接放置于集装箱底板（底板 100% 支撑）</div>
                          ) : supportInfo.supporters.length > 0 ? (
                            <div className="space-y-1">
                              <div className="ind-text-secondary">下方直接支撑物（{supportInfo.supporters.length}）：</div>
                              {supportInfo.supporters.map((s) => (
                                <div key={s.placement.id} className="pl-2 flex items-center justify-between">
                                  <span>• {s.placement.id}</span>
                                  <span>
                                    占比 {(s.areaShare * 100).toFixed(1)}%
                                    {s.loadShareKg != null ? ` · 分担 ${s.loadShareKg}kg` : ''}
                                  </span>
                                </div>
                              ))}
                            </div>
                          ) : (
                            <div className="text-[#cf1322]">无直接下方支撑物</div>
                          )}
                          <div>
                            上方承压物（{supportInfo.supported.length}）：
                            {supportInfo.supported.length > 0
                              ? supportInfo.supported.map((s) => s.placement.id).join(', ')
                              : '无'}
                          </div>
                        </div>
                      )}
                    </div>
                  ) : (
                    <div className="ind-text-secondary text-center py-8">
                      在三维场景中单击货物查看详情，按住 Ctrl/Shift 单击可多选汇总。
                    </div>
                  )
                )}

                {rightTab === 'unplaced' && (
                  sortedUnplaced.length === 0 ? (
                    <div className="text-center py-8 text-[#16803d] dark:text-[#52c41a] flex flex-col items-center gap-1.5">
                      <CheckCircle2 className="w-6 h-6" />
                      <span>所有货物均已装入集装箱</span>
                    </div>
                  ) : (
                    <div className="space-y-2">
                      {sortedUnplaced.map((u, idx) => (
                        <div
                          key={`${u.itemCode}-${idx}`}
                          className={`p-2.5 rounded border ${
                            u.priority === 'MUST'
                              ? 'border-red-500/50 bg-red-500/10'
                              : 'ind-border ind-subtle'
                          }`}
                        >
                          <div className="flex items-center justify-between">
                            <span className="font-semibold">
                              {u.itemCode} {u.itemName}
                            </span>
                            <span className="tabular-nums font-semibold text-[#cf1322] dark:text-[#ff7875]">
                              未装 {u.quantity} 件
                            </span>
                          </div>
                          <div className="mt-1 flex items-center gap-1.5">
                            {u.priority === 'MUST' && (
                              <span className="text-[10px] px-1.5 py-0.5 rounded bg-[#cf1322] text-white">必装未装</span>
                            )}
                            <span className="ind-text-secondary">
                              {UNPLACED_REASON_LABELS[u.reasonCode] || u.reasonMessage || u.reasonCode}
                            </span>
                          </div>
                        </div>
                      ))}
                    </div>
                  )
                )}

                {rightTab === 'issues' && (
                  <div className="space-y-2">
                    <button
                      onClick={() => void handleRevalidate()}
                      disabled={!currentSolution}
                      className="w-full h-8 rounded border ind-border hover:border-[#1677ff] flex items-center justify-center gap-1 disabled:opacity-40 cursor-pointer"
                    >
                      <ShieldCheck className="w-3.5 h-3.5" /> 触发后端权威复检
                    </button>
                    {activeIssues.length === 0 ? (
                      <div className="text-center py-6 text-[#16803d] dark:text-[#52c41a]">
                        所有 E01–E14 物理与业务约束校验通过
                      </div>
                    ) : (
                      activeIssues.map((iss, idx) => (
                        <div
                          key={idx}
                          onClick={() => {
                            if (iss.itemIds?.length) {
                              setSelectedIds(iss.itemIds);
                              sceneRef.current?.setSelectedIds(iss.itemIds, iss.level === 'ERROR' ? 0xef4444 : 0xf59e0b);
                              const first = activePlacements.find((p) => p.id === iss.itemIds[0]);
                              if (first) {
                                setSelectedPlacement(first);
                                sceneRef.current?.focusOnPlacement(first);
                              }
                            }
                          }}
                          className={`p-2.5 rounded border cursor-pointer ${
                            iss.level === 'ERROR'
                              ? 'border-red-500/40 bg-red-500/10'
                              : 'border-amber-500/40 bg-amber-500/10'
                          }`}
                        >
                          <div className="font-semibold flex items-center justify-between">
                            <span>{iss.code}</span>
                            <span className="text-[10px]">{iss.level}</span>
                          </div>
                          <div className="mt-0.5">{iss.message}</div>
                          {iss.itemIds?.length > 0 && (
                            <div className="text-[11px] ind-text-secondary mt-1 truncate">
                              涉及：{iss.itemIds.join(', ')}
                            </div>
                          )}
                        </div>
                      ))
                    )}
                  </div>
                )}
              </div>
            </aside>
          </>
        )}
      </div>

      {/* §6.7 底部步骤指导与动画播放控制栏 */}
      {!currentPlan ? (
        <footer className="h-10 px-4 border-t ind-border ind-panel flex items-center justify-center text-xs ind-text-secondary shrink-0">
          完成装箱计算后可查看装载步骤与三维装载动画
        </footer>
      ) : (
        <footer className="min-h-[116px] px-4 py-2 border-t ind-border ind-panel flex flex-col justify-between gap-2 shrink-0">
          {/* 上排：标准化步骤文字指导（§22.2） */}
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
            {currentStepInfo ? (
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1 tabular-nums">
                <span className="text-sm font-semibold text-[#1677ff]">
                  第 {currentStepInfo.step} / {currentStepInfo.totalSteps} 步
                </span>
                <span className="font-medium">
                  装入 {currentStepInfo.itemCode} × {currentStepInfo.quantity} 件（横向 {currentStepInfo.columns} 列，纵深 {currentStepInfo.rows} 排）
                </span>
                <span className="ind-text-secondary">
                  距箱门 {currentStepInfo.distanceDoorMm}mm · 距左壁 {currentStepInfo.distanceLeftMm}mm · 距右壁 {currentStepInfo.distanceRightMm}mm · 距箱底 {currentStepInfo.distanceFloorMm}mm
                </span>
                <span className="ind-text-secondary">
                  本步重 {currentStepInfo.stepWeightKg == null ? '未知' : `${currentStepInfo.stepWeightKg}kg`}
                </span>
                {currentStepInfo.warnings.slice(0, 2).map((w) => (
                  <span key={w} className="px-1.5 py-0.5 rounded bg-amber-500/15 text-amber-800 dark:text-amber-200 text-[11px]">
                    {w}
                  </span>
                ))}
              </div>
            ) : (
              <span className="ind-text-secondary">当前方案暂无装载步骤</span>
            )}
          </div>

          {/* 下排：播放控制 + 进度条 + 倍速 + 跟随 + 现场模式 + 导出 */}
          <div className="flex flex-wrap items-center gap-2">
            <div className="flex items-center gap-1">
              <button
                onClick={() => animRef.current?.seekToStep(0)}
                className="h-8 w-8 rounded border ind-border flex items-center justify-center hover:border-[#1677ff] cursor-pointer"
                title="跳至首步（空箱）"
              >
                <SkipBack className="w-4 h-4" />
              </button>
              <button
                onClick={() => animRef.current?.prevStep()}
                className="h-8 w-8 rounded border ind-border flex items-center justify-center hover:border-[#1677ff] cursor-pointer"
                title="上一步"
              >
                <ChevronLeft className="w-4 h-4" />
              </button>
              <button
                onClick={() => animRef.current?.togglePlayPause()}
                className="h-8 px-3 rounded bg-[#1677ff] hover:bg-[#4096ff] text-white text-xs font-medium flex items-center gap-1 cursor-pointer"
                title={playbackMode === 'PLAYING' ? '暂停动画' : '播放装载动画'}
              >
                {playbackMode === 'PLAYING' ? <Pause className="w-3.5 h-3.5" /> : <Play className="w-3.5 h-3.5" />}
                {playbackMode === 'PLAYING' ? '暂停' : '播放'}
              </button>
              <button
                onClick={() => animRef.current?.nextStep()}
                className="h-8 w-8 rounded border ind-border flex items-center justify-center hover:border-[#1677ff] cursor-pointer"
                title="下一步"
              >
                <ChevronRight className="w-4 h-4" />
              </button>
              <button
                onClick={() => animRef.current?.seekToStep(totalSteps)}
                className="h-8 w-8 rounded border ind-border flex items-center justify-center hover:border-[#1677ff] cursor-pointer"
                title="跳至末步（全部装完）"
              >
                <SkipForward className="w-4 h-4" />
              </button>
            </div>

            <div className="flex-1 min-w-[140px] flex items-center gap-2">
              <input
                type="range"
                min={0}
                max={totalSteps}
                value={completedStep}
                onChange={(e) => animRef.current?.seekToStep(Number(e.target.value))}
                className="flex-1 accent-[#1677ff]"
              />
              <span className="text-xs tabular-nums ind-text-secondary w-12 text-right">
                {completedStep}/{totalSteps}
              </span>
            </div>

            {/* 附录 B 倍速：0.5× / 1× / 2× / 4× */}
            <select
              value={speed}
              onChange={(e) => setSpeed(Number(e.target.value))}
              className="h-8 px-2 rounded border ind-border ind-subtle text-xs tabular-nums"
              title="播放倍速"
            >
              {[0.5, 1, 2, 4].map((s) => (
                <option key={s} value={s}>
                  {s}×
                </option>
              ))}
            </select>

            <button
              onClick={() => setCameraMode(cameraMode === 'FOLLOW' ? 'FREE' : 'FOLLOW')}
              className={`h-8 px-2.5 rounded border text-xs cursor-pointer ${
                cameraMode === 'FOLLOW'
                  ? 'border-[#1677ff] bg-[var(--color-selected-bg)] text-[#1677ff]'
                  : 'ind-border'
              }`}
              title="按业务步骤平滑跟随相机"
            >
              相机跟随
            </button>

            <button
              onClick={() => setAnimationEnabled(!animationEnabled)}
              className={`h-8 px-2.5 rounded border text-xs cursor-pointer ${
                animationEnabled
                  ? 'border-[#1677ff] bg-[var(--color-selected-bg)] text-[#1677ff]'
                  : 'ind-border ind-text-secondary'
              }`}
              title="开启/关闭平滑滑入动画"
            >
              动画:{animationEnabled ? '开' : '关'}
            </button>

            <button
              onClick={() => setFieldMode(true)}
              className="h-8 px-2.5 rounded border border-[#16803d] text-[#16803d] dark:text-[#52c41a] text-xs font-medium flex items-center gap-1 hover:bg-emerald-500/10 cursor-pointer"
              title="进入手机/现场大按钮作业指导模式"
            >
              <Smartphone className="w-3.5 h-3.5" /> 现场模式
            </button>

            <button
              onClick={handleToggleRecordVideo}
              disabled={!isRecording && !videoSupported}
              className={`h-8 px-2.5 rounded border text-xs flex items-center gap-1 disabled:opacity-40 cursor-pointer ${
                isRecording
                  ? 'border-[#cf1322] bg-[#cf1322] text-white'
                  : 'ind-border hover:border-[#1677ff]'
              }`}
              title={
                videoSupported
                  ? '录制 3D 装载动画视频 (WebM)'
                  : '当前浏览器不支持 WebM 视频录制，请使用最新版 Chrome 或 Edge'
              }
            >
              <Video className="w-3.5 h-3.5" /> {isRecording ? '停止录制' : '录屏'}
            </button>

            {/* 统一导出 / 导入收纳菜单，减少底部按钮拥挤 */}
            <div ref={exportMenuRef} className="relative">
              <button
                type="button"
                onClick={() => setShowExportMenu((v) => !v)}
                className={`h-8 px-2.5 rounded border text-xs flex items-center gap-1 cursor-pointer ${
                  showExportMenu
                    ? 'border-[#1677ff] bg-[var(--color-selected-bg)] text-[#1677ff]'
                    : 'ind-border hover:border-[#1677ff]'
                }`}
                title="导出 PDF / 截图 / CAD(DXF) / JSON 或导入外部方案"
              >
                <Download className="w-3.5 h-3.5" /> 导出/导入
                <ChevronDown className="w-3 h-3" />
              </button>
              {showExportMenu && (
                <div className="absolute right-0 bottom-full mb-1.5 w-48 ind-panel border rounded-lg shadow-lg py-1 z-40 text-xs">
                  <button
                    type="button"
                    onClick={() => {
                      setShowExportMenu(false);
                      void handleExportPdf();
                    }}
                    className="w-full px-3 py-2 text-left hover:bg-blue-500/10 flex items-center gap-2 cursor-pointer"
                  >
                    <FileText className="w-3.5 h-3.5 text-[#1677ff]" /> PDF 装箱指导书
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setShowExportMenu(false);
                      handleScreenshot();
                    }}
                    className="w-full px-3 py-2 text-left hover:bg-blue-500/10 flex items-center gap-2 cursor-pointer"
                  >
                    <Camera className="w-3.5 h-3.5" /> 当前视角 PNG 截图
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setShowExportMenu(false);
                      handleFourViewScreenshot();
                    }}
                    className="w-full px-3 py-2 text-left hover:bg-blue-500/10 flex items-center gap-2 cursor-pointer"
                  >
                    <Grid2x2 className="w-3.5 h-3.5" /> 四视角合页 PNG
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setShowExportMenu(false);
                      void handleExportDxf();
                    }}
                    className="w-full px-3 py-2 text-left hover:bg-blue-500/10 flex items-center gap-2 cursor-pointer"
                  >
                    <FileCode2 className="w-3.5 h-3.5" /> AutoCAD 图纸 (DXF)
                  </button>
                  <div className="my-1 border-t ind-border" />
                  {currentSolution && (
                    <a
                      href={api.exportSolutionUrl(currentSolution.id)}
                      download={`solution-${currentSolution.id}.json`}
                      onClick={() => setShowExportMenu(false)}
                      className="w-full px-3 py-2 text-left hover:bg-blue-500/10 flex items-center gap-2"
                    >
                      <Download className="w-3.5 h-3.5" /> 导出整组方案 JSON
                    </a>
                  )}
                  <button
                    type="button"
                    disabled={!currentOrderId}
                    onClick={() => {
                      setShowExportMenu(false);
                      importSolutionRef.current?.click();
                    }}
                    className="w-full px-3 py-2 text-left hover:bg-blue-500/10 flex items-center gap-2 disabled:opacity-40 cursor-pointer"
                  >
                    <Upload className="w-3.5 h-3.5" /> 导入外部方案 JSON
                  </button>
                </div>
              )}
            </div>
          </div>
        </footer>
      )}

      {/* §8.2 求解前预检弹窗 */}
      {precheckModal && (
        <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4">
          <div className="ind-panel border rounded-lg max-w-lg w-full p-5 space-y-4 shadow-xl">
            <div className="flex items-center justify-between">
              <div className="font-semibold text-base flex items-center gap-2">
                <AlertTriangle
                  className={`w-5 h-5 ${precheckModal.pass ? 'text-amber-500' : 'text-[#cf1322]'}`}
                />
                求解前预检结果
              </div>
              <button onClick={() => setPrecheckModal(null)} className="cursor-pointer">
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="grid grid-cols-3 gap-2 text-xs tabular-nums">
              <div className="p-2 rounded border ind-border ind-subtle">
                <div className="ind-text-secondary">货物总数</div>
                <div className="font-semibold text-sm">{precheckModal.totalQuantity} 件</div>
              </div>
              <div className="p-2 rounded border ind-border ind-subtle">
                <div className="ind-text-secondary">总体积 / 估算箱数</div>
                <div className="font-semibold text-sm">
                  {precheckModal.totalVolumeM3.toFixed(2)} m³ · ≥{precheckModal.estimatedMinContainers}箱
                </div>
              </div>
              <div className="p-2 rounded border ind-border ind-subtle">
                <div className="ind-text-secondary">已知重量</div>
                <div className="font-semibold text-sm">
                  {precheckModal.knownWeightKg.toFixed(1)} kg
                  {precheckModal.hasUnknownWeight ? ' (含未知)' : ''}
                </div>
              </div>
            </div>

            {precheckModal.requiredFootprintM2 != null && precheckModal.availableFootprintM2 != null && (
              <div className="px-3 py-2 rounded border ind-border ind-subtle text-xs tabular-nums flex flex-wrap items-center justify-between gap-2">
                <span className="ind-text-secondary">
                  底面积可行性（理论最多 {precheckModal.maxVerticalLayers ?? 0} 层）：
                </span>
                <span
                  className={
                    precheckModal.requiredFootprintM2 > precheckModal.availableFootprintM2
                      ? 'font-semibold text-[#ad6800] dark:text-[#faad14]'
                      : 'font-semibold text-[#16803d] dark:text-[#52c41a]'
                  }
                >
                  最小需 {precheckModal.requiredFootprintM2.toFixed(2)} m² / 单箱上限{' '}
                  {precheckModal.availableFootprintM2.toFixed(2)} m²
                </span>
              </div>
            )}

            <div className="max-h-56 overflow-y-auto space-y-1.5 text-xs">
              {precheckModal.issues.map((iss, idx) => (
                <div
                  key={idx}
                  className={`p-2.5 rounded border ${
                    iss.level === 'ERROR'
                      ? 'border-red-500/40 bg-red-500/10 text-[#cf1322] dark:text-[#ff7875]'
                      : iss.level === 'WARNING'
                        ? 'border-amber-500/40 bg-amber-500/10 text-amber-800 dark:text-amber-200'
                        : 'ind-border ind-subtle'
                  }`}
                >
                  <span className="font-semibold mr-1.5">[{iss.level}] {iss.code}</span>
                  <span>{iss.message}</span>
                </div>
              ))}
            </div>

            <div className="flex justify-end gap-2 pt-1">
              <button
                onClick={() => setPrecheckModal(null)}
                className="h-9 px-4 rounded-md border ind-border text-sm cursor-pointer"
              >
                返回修改
              </button>
              <button
                disabled={!precheckModal.pass}
                onClick={() => void executeSolve()}
                className="h-9 px-4 rounded-md bg-[#1677ff] hover:bg-[#4096ff] text-white text-sm font-medium disabled:opacity-40 cursor-pointer"
                title={precheckModal.pass ? '忽略警告并继续求解' : '存在阻断性错误，请先修改订单'}
              >
                继续计算规划方案
              </button>
            </div>
          </div>
        </div>
      )}

      {/* §9.3 采用方案二次确认弹窗 */}
      {showAdoptModal && currentSolution && (
        <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4">
          <div className="ind-panel border rounded-lg max-w-md w-full p-5 space-y-4 shadow-xl">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2 font-semibold text-base">
                <CheckCircle2 className="w-5 h-5 text-[#1677ff]" />
                确认采用方案 #{currentSolution.id}？
              </div>
              <button
                onClick={() => setShowAdoptModal(false)}
                className="p-1 rounded hover:bg-slate-500/15 ind-text-secondary cursor-pointer"
                aria-label="关闭确认弹窗"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="text-sm space-y-1.5 tabular-nums">
              <div>
                所属订单：{currentOrder?.name ?? `#${currentSolution.orderId}`} (V{currentSolution.orderRevision})
              </div>
              <div>方案名称：{currentSolution.name}</div>
              <div>使用集装箱：{currentSolution.containerCount} 个</div>
              <div>
                已装货物：{currentSolution.totalPlaced} 件 · 未装：{currentSolution.totalUnplaced} 件
              </div>
              <div>体积利用率：{(currentSolution.totalUtilization * 100).toFixed(2)}%</div>
              <div>
                校验错误：{currentSolution.errorCount} 项 · 警告：{currentSolution.warningCount} 项
              </div>
            </div>

            {currentSolution.warningCount > 0 && (
              <div className="p-2.5 rounded bg-amber-500/15 text-amber-800 dark:text-amber-200 text-xs flex items-start gap-2">
                <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                <span>
                  该方案存在 {currentSolution.warningCount} 项非阻塞警告，建议在右侧「校验」面板核对详情后再采用。
                </span>
              </div>
            )}

            {!currentSolution.fullyVerified && (
              <div className="p-2.5 rounded bg-amber-500/15 text-amber-800 dark:text-amber-200 text-xs flex items-start gap-2">
                <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                <span>当前方案包含未知重量货物，载重与承压校验未完整验证。</span>
              </div>
            )}

            <div className="flex justify-end gap-2 pt-1">
              <button
                onClick={() => setShowAdoptModal(false)}
                disabled={adopting}
                className="h-9 px-4 rounded-md border ind-border text-sm cursor-pointer disabled:opacity-50"
              >
                取消
              </button>
              <button
                onClick={() => void handleAdopt()}
                disabled={adopting}
                className="h-9 px-4 rounded-md bg-[#1677ff] hover:bg-[#4096ff] text-white text-sm font-medium cursor-pointer disabled:opacity-50"
              >
                {adopting ? '采用中...' : '确认采用'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
