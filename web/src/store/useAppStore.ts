import { create } from 'zustand';
import type {
  BoxViewState,
  CameraMode,
  ColorMode,
  ContainerDisplayMode,
  ContainerType,
  MotionState,
  Order,
  PathDisplayMode,
  Plan,
  Placement,
  PlaybackMode,
  RuleSet,
  SolutionSet,
  TaskProgress,
  ThemeMode,
} from '../types';

export type NavTab = 'home' | 'workbench' | 'orders' | 'solutions' | 'master' | 'system';

const PREF_KEY = 'container-packing-ui-prefs-v23';

interface PersistedPrefs {
  theme: ThemeMode;
  leftPanelWidth: number;
  rightPanelWidth: number;
  showEdges: boolean;
  showGrid: boolean;
  showAxes: boolean;
  showDimensions: boolean;
  containerMode: ContainerDisplayMode;
  colorMode: ColorMode;
  speed: number;
}

function loadPrefs(): Partial<PersistedPrefs> {
  try {
    const raw = localStorage.getItem(PREF_KEY);
    if (!raw) return {};
    return JSON.parse(raw) as Partial<PersistedPrefs>;
  } catch {
    return {};
  }
}

function savePrefs(patch: Partial<PersistedPrefs>): void {
  try {
    const prev = loadPrefs();
    localStorage.setItem(PREF_KEY, JSON.stringify({ ...prev, ...patch }));
  } catch {
    // ignore storage quota errors
  }
}

const initialPrefs = loadPrefs();

interface AppState {
  activeTab: NavTab;
  setActiveTab: (tab: NavTab) => void;

  // 主题与布局（第 3 章、第 4 章）
  theme: ThemeMode;
  setTheme: (theme: ThemeMode) => void;
  toggleTheme: () => void;

  leftPanelWidth: number;
  setLeftPanelWidth: (w: number) => void;
  rightPanelWidth: number;
  setRightPanelWidth: (w: number) => void;
  leftPanelCollapsed: boolean;
  setLeftPanelCollapsed: (v: boolean) => void;
  rightPanelCollapsed: boolean;
  setRightPanelCollapsed: (v: boolean) => void;

  // 现场作业模式（第 24 章）
  fieldMode: boolean;
  setFieldMode: (v: boolean) => void;

  // 基础数据与订单/方案
  containers: ContainerType[];
  setContainers: (list: ContainerType[]) => void;

  ruleSet: RuleSet | null;
  setRuleSet: (rs: RuleSet | null) => void;

  orders: Order[];
  setOrders: (list: Order[]) => void;

  currentOrderId: number | null;
  setCurrentOrderId: (id: number | null) => void;

  solutions: SolutionSet[];
  setSolutions: (list: SolutionSet[]) => void;

  currentSolution: SolutionSet | null;
  setCurrentSolution: (ss: SolutionSet | null) => void;

  currentPlan: Plan | null;
  setCurrentPlan: (p: Plan | null) => void;

  // 选择与筛选（第 15 章）
  selectedPlacement: Placement | null;
  setSelectedPlacement: (p: Placement | null) => void;
  selectedIds: string[];
  setSelectedIds: (ids: string[]) => void;
  highlightedItemCode: string | null;
  setHighlightedItemCode: (code: string | null) => void;
  hiddenItemCodes: string[];
  toggleHiddenItemCode: (code: string) => void;
  clearHiddenItemCodes: () => void;

  // 求解任务实时进度
  taskProgress: TaskProgress | null;
  setTaskProgress: (p: TaskProgress | null) => void;

  // 3D 显示控制（严格禁止存储 THREE 对象，第 27.5 节）
  colorMode: ColorMode;
  setColorMode: (m: ColorMode) => void;
  containerMode: ContainerDisplayMode;
  setContainerMode: (m: ContainerDisplayMode) => void;
  showEdges: boolean;
  setShowEdges: (v: boolean) => void;
  showGrid: boolean;
  setShowGrid: (v: boolean) => void;
  showAxes: boolean;
  setShowAxes: (v: boolean) => void;
  showDimensions: boolean;
  setShowDimensions: (v: boolean) => void;
  showCog: boolean;
  setShowCog: (v: boolean) => void;
  showTargetOutline: boolean;
  setShowTargetOutline: (v: boolean) => void;
  pathMode: PathDisplayMode;
  setPathMode: (m: PathDisplayMode) => void;
  ghostMode: boolean;
  setGhostMode: (v: boolean) => void;

  // 相机与播放状态（第 20/21/27.6 节）
  cameraMode: CameraMode;
  setCameraMode: (m: CameraMode) => void;
  animationEnabled: boolean;
  setAnimationEnabled: (v: boolean) => void;
  speed: number;
  setSpeed: (s: number) => void;

  completedStep: number;
  activeStep: number | null;
  totalSteps: number;
  playbackMode: PlaybackMode;
  motionState: MotionState;
  arrivedCount: number;
  setPlaybackSnapshot: (snap: {
    completedStep: number;
    activeStep: number | null;
    totalSteps: number;
    playbackMode: PlaybackMode;
    motionState: MotionState;
    arrivedCount?: number;
  }) => void;

  // 剖切
  clipX: number;
  clipY: number;
  clipZ: number;
  setClip: (axis: 'x' | 'y' | 'z', v: number) => void;
  resetClip: () => void;

  // 多箱独立观察状态缓存（第 9.4 节）
  boxViewStates: Record<number, BoxViewState>;
  saveBoxViewState: (planId: number, state: BoxViewState) => void;

  // 订单管理“保存并求解”一键触发信号
  pendingSolveOrderId: number | null;
  setPendingSolveOrderId: (orderId: number | null) => void;
}

export const useAppStore = create<AppState>((set) => ({
  activeTab: 'workbench',
  setActiveTab: (activeTab) => set({ activeTab }),

  theme: initialPrefs.theme ?? 'light',
  setTheme: (theme) => {
    savePrefs({ theme });
    set({ theme });
  },
  toggleTheme: () =>
    set((s) => {
      const next: ThemeMode = s.theme === 'light' ? 'dark' : 'light';
      savePrefs({ theme: next });
      return { theme: next };
    }),

  leftPanelWidth: initialPrefs.leftPanelWidth ?? 300,
  setLeftPanelWidth: (w) => {
    const clamped = Math.max(240, Math.min(460, Math.round(w)));
    savePrefs({ leftPanelWidth: clamped });
    set({ leftPanelWidth: clamped });
  },
  rightPanelWidth: initialPrefs.rightPanelWidth ?? 320,
  setRightPanelWidth: (w) => {
    const clamped = Math.max(260, Math.min(480, Math.round(w)));
    savePrefs({ rightPanelWidth: clamped });
    set({ rightPanelWidth: clamped });
  },
  leftPanelCollapsed: false,
  setLeftPanelCollapsed: (leftPanelCollapsed) => set({ leftPanelCollapsed }),
  rightPanelCollapsed: false,
  setRightPanelCollapsed: (rightPanelCollapsed) => set({ rightPanelCollapsed }),

  fieldMode: false,
  setFieldMode: (fieldMode) => set({ fieldMode }),

  containers: [],
  setContainers: (containers) => set({ containers }),

  ruleSet: null,
  setRuleSet: (ruleSet) => set({ ruleSet }),

  orders: [],
  setOrders: (orders) => set({ orders }),

  currentOrderId: null,
  setCurrentOrderId: (currentOrderId) => set({ currentOrderId }),

  solutions: [],
  setSolutions: (solutions) => set({ solutions }),

  currentSolution: null,
  setCurrentSolution: (currentSolution) => set({ currentSolution }),

  currentPlan: null,
  setCurrentPlan: (currentPlan) =>
    set({
      currentPlan,
      selectedPlacement: null,
      selectedIds: [],
      highlightedItemCode: null,
      hiddenItemCodes: [],
    }),

  selectedPlacement: null,
  setSelectedPlacement: (selectedPlacement) =>
    set({
      selectedPlacement,
      selectedIds: selectedPlacement ? [selectedPlacement.id] : [],
    }),
  selectedIds: [],
  setSelectedIds: (selectedIds) => set({ selectedIds }),
  highlightedItemCode: null,
  setHighlightedItemCode: (highlightedItemCode) => set({ highlightedItemCode }),
  hiddenItemCodes: [],
  toggleHiddenItemCode: (code) =>
    set((s) => ({
      hiddenItemCodes: s.hiddenItemCodes.includes(code)
        ? s.hiddenItemCodes.filter((c) => c !== code)
        : [...s.hiddenItemCodes, code],
    })),
  clearHiddenItemCodes: () => set({ hiddenItemCodes: [] }),

  taskProgress: null,
  setTaskProgress: (taskProgress) => set({ taskProgress }),

  colorMode: initialPrefs.colorMode ?? 'TYPE',
  setColorMode: (colorMode) => {
    savePrefs({ colorMode });
    set({ colorMode });
  },
  containerMode: initialPrefs.containerMode ?? 'TRANSPARENT',
  setContainerMode: (containerMode) => {
    savePrefs({ containerMode });
    set({ containerMode });
  },
  showEdges: initialPrefs.showEdges ?? true,
  setShowEdges: (showEdges) => {
    savePrefs({ showEdges });
    set({ showEdges });
  },
  showGrid: initialPrefs.showGrid ?? true,
  setShowGrid: (showGrid) => {
    savePrefs({ showGrid });
    set({ showGrid });
  },
  showAxes: initialPrefs.showAxes ?? true,
  setShowAxes: (showAxes) => {
    savePrefs({ showAxes });
    set({ showAxes });
  },
  showDimensions: initialPrefs.showDimensions ?? true,
  setShowDimensions: (showDimensions) => {
    savePrefs({ showDimensions });
    set({ showDimensions });
  },
  showCog: false,
  setShowCog: (showCog) => set({ showCog }),
  showTargetOutline: true,
  setShowTargetOutline: (showTargetOutline) => set({ showTargetOutline }),
  pathMode: 'OFF',
  setPathMode: (pathMode) => set({ pathMode }),
  ghostMode: false,
  setGhostMode: (ghostMode) => set({ ghostMode }),

  cameraMode: 'FREE',
  setCameraMode: (cameraMode) => set({ cameraMode }),
  animationEnabled: true,
  setAnimationEnabled: (animationEnabled) => set({ animationEnabled }),
  speed: initialPrefs.speed ?? 1,
  setSpeed: (speed) => {
    savePrefs({ speed });
    set({ speed });
  },

  completedStep: 0,
  activeStep: null,
  totalSteps: 0,
  playbackMode: 'STOPPED',
  motionState: 'IDLE',
  arrivedCount: 0,
  setPlaybackSnapshot: (snap) =>
    set((s) => ({
      ...snap,
      arrivedCount: snap.arrivedCount ?? s.arrivedCount,
    })),

  clipX: 1,
  clipY: 1,
  clipZ: 1,
  setClip: (axis, v) =>
    set(axis === 'x' ? { clipX: v } : axis === 'y' ? { clipY: v } : { clipZ: v }),
  resetClip: () => set({ clipX: 1, clipY: 1, clipZ: 1 }),

  boxViewStates: {},
  saveBoxViewState: (planId, state) =>
    set((s) => ({
      boxViewStates: { ...s.boxViewStates, [planId]: state },
    })),

  pendingSolveOrderId: null,
  setPendingSolveOrderId: (pendingSolveOrderId) => set({ pendingSolveOrderId }),
}));
