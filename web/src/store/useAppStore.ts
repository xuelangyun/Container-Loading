import { create } from 'zustand';
import type {
  CameraMode,
  ColorMode,
  ContainerType,
  MotionState,
  Order,
  Plan,
  Placement,
  PlaybackMode,
  RuleSet,
  SolutionSet,
  TaskProgress,
} from '../types';

export type NavTab = 'workbench' | 'orders' | 'master' | 'system';

interface AppState {
  activeTab: NavTab;
  setActiveTab: (tab: NavTab) => void;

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

  selectedPlacement: Placement | null;
  setSelectedPlacement: (p: Placement | null) => void;

  // 求解任务实时进度
  taskProgress: TaskProgress | null;
  setTaskProgress: (p: TaskProgress | null) => void;

  // 3D 与动画状态（严格禁止存储 THREE 对象）
  colorMode: ColorMode;
  setColorMode: (m: ColorMode) => void;
  ghostMode: boolean;
  setGhostMode: (v: boolean) => void;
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
  setPlaybackSnapshot: (snap: {
    completedStep: number;
    activeStep: number | null;
    totalSteps: number;
    playbackMode: PlaybackMode;
    motionState: MotionState;
  }) => void;

  clipX: number;
  clipY: number;
  clipZ: number;
  setClip: (axis: 'x' | 'y' | 'z', v: number) => void;
}

export const useAppStore = create<AppState>((set) => ({
  activeTab: 'workbench',
  setActiveTab: (activeTab) => set({ activeTab }),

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
  setCurrentPlan: (currentPlan) => set({ currentPlan, selectedPlacement: null }),

  selectedPlacement: null,
  setSelectedPlacement: (selectedPlacement) => set({ selectedPlacement }),

  taskProgress: null,
  setTaskProgress: (taskProgress) => set({ taskProgress }),

  colorMode: 'TYPE',
  setColorMode: (colorMode) => set({ colorMode }),
  ghostMode: true,
  setGhostMode: (ghostMode) => set({ ghostMode }),
  cameraMode: 'FREE',
  setCameraMode: (cameraMode) => set({ cameraMode }),
  animationEnabled: true,
  setAnimationEnabled: (animationEnabled) => set({ animationEnabled }),
  speed: 1,
  setSpeed: (speed) => set({ speed }),

  completedStep: 0,
  activeStep: null,
  totalSteps: 0,
  playbackMode: 'STOPPED',
  motionState: 'IDLE',
  setPlaybackSnapshot: (snap) => set(snap),

  clipX: 1,
  clipY: 1,
  clipZ: 1,
  setClip: (axis, v) =>
    set(axis === 'x' ? { clipX: v } : axis === 'y' ? { clipY: v } : { clipZ: v }),
}));
