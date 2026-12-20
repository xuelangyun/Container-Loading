export type Orientation = 'xyz' | 'xzy' | 'yxz' | 'yzx' | 'zxy' | 'zyx';
export const ALL_ORIENTATIONS: Orientation[] = ['xyz', 'xzy', 'yxz', 'yzx', 'zxy', 'zyx'];

export type LevelTag = 'ANY' | 'TOP' | 'BOTTOM';
export type Priority = 'MUST' | 'NORMAL';
export type SolveMode = 'SINGLE' | 'MULTI';
export type SolveObjective = 'VOLUME' | 'VALUE';
export type BudgetMode = 'TIME' | 'EVALUATIONS';
export type ColorMode = 'TYPE' | 'LEVEL' | 'WEIGHT' | 'STEP' | 'GROUP' | 'STATUS';

export type ThemeMode = 'light' | 'dark';
export type ContainerDisplayMode = 'FRAME' | 'TRANSPARENT' | 'SOLID' | 'FLOOR_ONLY' | 'HIDDEN';
export type CameraPreset = 'ISO' | 'DOOR' | 'INSIDE' | 'LEFT' | 'RIGHT' | 'TOP';
export type CameraMode = 'FOLLOW' | 'FREE' | 'FIXED_DOOR' | 'FIXED_ISO';
export type PathDisplayMode = 'OFF' | 'CURRENT' | 'BATCH';

export type PlaybackMode = 'STOPPED' | 'PLAYING' | 'PAUSED';
export type MotionState = 'IDLE' | 'ANIMATING' | 'SEEKING' | 'STEP_DONE' | 'FINISHED' | 'DISPOSED';
export type ItemMotionPhase =
  | 'WAITING'
  | 'APPEARING'
  | 'LIFTING'
  | 'SLIDING'
  | 'ARRIVING'
  | 'CONFIRMING'
  | 'DONE';

export interface HoverInfo {
  placement: Placement;
  screenX: number;
  screenY: number;
}

export interface BoxViewState {
  completedStep: number;
  selectedId: string | null;
  cameraPosition?: [number, number, number];
  cameraTarget?: [number, number, number];
  clipX: number;
  clipY: number;
  clipZ: number;
}

export interface ContainerType {
  id: number;
  name: string;
  lengthMm: number;
  widthMm: number;
  heightMm: number;
  doorWidthMm: number;
  doorHeightMm: number;
  maxWeightKg: number;
  loadingMode: string;
  builtin: boolean;
  createdAt?: string;
  updatedAt?: string;
}

export interface RuleConfig {
  minSupportRatio: number;
  toleranceMm: number;
  requireCogInSupport: boolean;
  topPolicy: string;
  topMustBeRaised: boolean;
  strictWeightRequired: boolean;
  maxItemsPerStep: number;
  cogLimit: { x: number; y: number };
  clearanceMm: { rear: number; left: number; right: number; top: number; door: number };
}

export interface RuleSet {
  id: number;
  name: string;
  version: number;
  isDefault: boolean;
  config: RuleConfig;
  createdAt?: string;
  updatedAt?: string;
}

export interface CargoTemplate {
  id: number;
  code: string;
  name: string;
  lengthMm: number;
  widthMm: number;
  heightMm: number;
  weightKg: number | null;
  maxLoadKg: number | null;
  value: number | null;
  levelTag: LevelTag;
  priority: Priority;
  orientations: Orientation[];
  groupCode: string;
  remark: string;
}

export interface OrderItem {
  id?: number;
  orderId?: number;
  code: string;
  name: string;
  lengthMm: number;
  widthMm: number;
  heightMm: number;
  quantity: number;
  weightKg: number | null;
  value: number | null;
  maxLoadKg: number | null;
  levelTag: LevelTag;
  orientations: Orientation[];
  priority: Priority;
  groupCode: string;
  unloadSeq: number;
}

export interface Order {
  id: number;
  name: string;
  containerTypeId: number;
  containerName?: string;
  mode: SolveMode;
  objective: SolveObjective;
  maxContainers: number;
  revision: number;
  status: 'DRAFT' | 'SOLVING' | 'SOLVED' | 'ADOPTED' | 'ARCHIVED';
  remark: string;
  adoptedSetId?: number | null;
  itemTypeCount?: number;
  totalQuantity?: number;
  items?: OrderItem[];
  createdAt: string;
  updatedAt: string;
}

export interface Placement {
  id: string;
  itemCode: string;
  itemNo: number;
  x: number;
  y: number;
  z: number;
  l: number;
  w: number;
  h: number;
  orient: Orientation;
  weightKg: number | null;
  maxLoadKg: number | null;
  value?: number | null;
  levelTag: LevelTag;
  priority: Priority;
  groupCode?: string;
  unloadSeq?: number;
  seq: number;
  step: number;
}

export interface Point3D {
  x: number;
  y: number;
  z: number;
}

export interface PlanSummary {
  utilization: number;
  placedCount: number;
  stepCount: number;
  totalWeightKg: number;
  weightUtilization: number;
  cog: Point3D | null;
  errorCount: number;
  warningCount: number;
  fullyVerified: boolean;
}

export interface Issue {
  code: string;
  level: 'ERROR' | 'WARNING';
  itemIds: string[];
  message: string;
  details?: Record<string, unknown>;
}

export interface ValidationReport {
  valid: boolean;
  fullyVerified: boolean;
  errorCount: number;
  warningCount: number;
  issues: Issue[];
  summary?: PlanSummary;
}

export interface UnplacedItem {
  itemCode: string;
  itemName: string;
  quantity: number;
  priority: Priority;
  reasonCode: string;
  reasonMessage: string;
  provenImpossible: boolean;
}

export interface Plan {
  planId: number;
  setId: number;
  schemaVersion?: string;
  containerNo: number;
  container: ContainerType;
  rules: RuleConfig;
  placements: Placement[];
  issues: Issue[];
  summary: PlanSummary;
}

export interface SolutionSet {
  id: number;
  orderId: number;
  orderRevision: number;
  parentSetId?: number | null;
  sourceType: 'AUTO' | 'MANUAL' | 'IMPORTED';
  algoVersion: string;
  strategyName: string;
  seed: number;
  mode: SolveMode;
  objective: SolveObjective;
  resultStatus: 'FULL' | 'PARTIAL' | 'FAILED';
  validationStatus: 'VALID' | 'INVALID' | 'UNVERIFIED';
  fullyVerified: boolean;
  allMustPlaced: boolean;
  canAdopt: boolean;
  adopted: boolean;
  containerCount: number;
  placedCount: number;
  unplacedCount: number;
  mustUnplacedCount: number;
  utilization: number;
  totalWeightKg: number;
  totalValue: number;
  errorCount: number;
  warningCount: number;
  elapsedMs: number;
  unplaced: UnplacedItem[];
  plans?: Plan[];
  createdAt: string;
}

export interface StepInfo {
  step: number;
  totalSteps: number;
  itemCode: string;
  quantity: number;
  columns: number;
  rows: number;
  orient: Orientation;
  orientationDescription: string;
  distanceDoorMm: number;
  distanceLeftMm: number;
  distanceRightMm: number;
  distanceFloorMm: number;
  stepWeightKg: number | null;
  warnings: string[];
  description: string;
  itemIds: string[];
}

export interface TaskProgress {
  taskId: number;
  orderId: number;
  status: 'PENDING' | 'RUNNING' | 'SUCCEEDED' | 'FAILED' | 'CANCELED' | 'INTERRUPTED';
  progress: number;
  stage: string;
  bestUtilization: number;
  bestPlacedCount: number;
  elapsedMs: number;
  errorMessage?: string;
  solutionSetId?: number;
}

export interface SystemOverview {
  dbPath: string;
  dbSizeBytes: number;
  containerCount: number;
  orderCount: number;
  solutionCount: number;
  taskCount: number;
  uptimeSeconds: number;
  appVersion: string;
  algoVersion: string;
}

export interface BackupInfo {
  fileName: string;
  sizeBytes: number;
  createdAt: string;
}

export interface BackupRecord {
  id: number;
  filePath: string;
  sizeBytes: number;
  integrityOk: boolean;
  triggerType: string;
  createdAt: string;
}

export interface PrecheckResult {
  pass: boolean;
  totalQuantity: number;
  totalVolumeM3: number;
  containerVolumeM3: number;
  estimatedMinContainers: number;
  knownWeightKg: number;
  hasUnknownWeight: boolean;
  issues: Issue[];
}

export interface SolveParams {
  mode: SolveMode;
  objective: SolveObjective;
  maxContainers: number;
  budgetMode: BudgetMode;
  timeBudgetMs?: number;
  maxEvaluations?: number;
  seed?: number;
  strategyName?: string;
}

export interface SolveTask {
  id: number;
  orderId: number;
  orderRevision: number;
  status: TaskProgress['status'];
  progress: number;
  stage: string;
  bestUtilization: number;
  bestPlacedCount: number;
  elapsedMs: number;
  errorMessage?: string;
  solutionSetId?: number;
  createdAt: string;
  updatedAt: string;
}

export interface AuditLog {
  id: number;
  action: string;
  entityType: string;
  entityId: string;
  summary?: string;
  detail?: string;
  createdAt: string;
}

export interface ImportParseResult {
  items: OrderItem[];
  errors: { row: number; field: string; message: string }[];
  totalRows: number;
}
