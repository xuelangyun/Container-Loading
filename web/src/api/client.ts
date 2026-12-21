import type {
  AuditLog,
  BackupRecord,
  CargoTemplate,
  ContainerType,
  Order,
  Plan,
  Placement,
  PrecheckResult,
  RuleConfig,
  RuleSet,
  SolutionSet,
  SolveParams,
  SolveTask,
  StepInfo,
  UnplacedItem,
  ValidationReport,
} from '../types';

const BASE = '/api/v1';

async function req<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${BASE}${path}`, {
    headers: { 'Content-Type': 'application/json', ...(init?.headers || {}) },
    ...init,
  });
  if (!res.ok) {
    let msg = `请求失败 (${res.status})`;
    try {
      const errBody = await res.json();
      if (errBody?.message) msg = errBody.message;
    } catch {
      // ignore
    }
    throw new Error(msg);
  }
  if (res.status === 204) return undefined as unknown as T;
  return res.json() as Promise<T>;
}

export const api = {
  health: () => req<{ status: string; dbOk: boolean; time: string }>('/health'),
  version: () => req<{ appVersion: string; algorithmVersion: string; schemaVersion: string }>('/version'),

  // 箱型管理（v2.0 路由：/container-types）
  listContainers: () => req<ContainerType[]>('/container-types'),
  createContainer: (body: Omit<ContainerType, 'id' | 'builtin'>) =>
    req<ContainerType>('/container-types', { method: 'POST', body: JSON.stringify(body) }),
  updateContainer: (id: number, body: Partial<ContainerType>) =>
    req<ContainerType>(`/container-types/${id}`, { method: 'PUT', body: JSON.stringify(body) }),
  deleteContainer: (id: number) => req<void>(`/container-types/${id}`, { method: 'DELETE' }),

  // 货物模板
  listTemplates: () => req<CargoTemplate[]>('/cargo-templates'),
  createTemplate: (body: Omit<CargoTemplate, 'id'>) =>
    req<CargoTemplate>('/cargo-templates', { method: 'POST', body: JSON.stringify(body) }),
  updateTemplate: (id: number, body: Partial<CargoTemplate>) =>
    req<CargoTemplate>(`/cargo-templates/${id}`, { method: 'PUT', body: JSON.stringify(body) }),
  deleteTemplate: (id: number) => req<void>(`/cargo-templates/${id}`, { method: 'DELETE' }),

  // 规则与系统设置
  getRules: () => req<RuleSet>('/settings/rules'),
  updateRules: (cfg: RuleConfig) =>
    req<RuleSet>('/settings/rules', { method: 'PUT', body: JSON.stringify(cfg) }),
  getSettings: () => req<Record<string, unknown>>('/settings'),
  updateSettings: (kv: Record<string, unknown>) =>
    req<Record<string, unknown>>('/settings', { method: 'PUT', body: JSON.stringify(kv) }),

  // 订单
  listOrders: () => req<Order[]>('/orders'),
  getOrder: (id: number) => req<Order>(`/orders/${id}`),
  createOrder: (body: Partial<Order>) =>
    req<Order>('/orders', { method: 'POST', body: JSON.stringify(body) }),
  updateOrder: (id: number, body: Partial<Order>) =>
    req<Order>(`/orders/${id}`, { method: 'PUT', body: JSON.stringify(body) }),
  duplicateOrder: (id: number) => req<Order>(`/orders/${id}/duplicate`, { method: 'POST' }),
  deleteOrder: (id: number) => req<void>(`/orders/${id}`, { method: 'DELETE' }),
  precheckOrder: (id: number) => req<PrecheckResult>(`/orders/${id}/precheck`, { method: 'POST' }),

  // 求解任务
  submitSolve: (orderId: number, params: SolveParams) =>
    req<{ taskId: number; orderId: number; orderRevision: number; status: string; queuePosition: number }>(
      `/orders/${orderId}/solve`,
      { method: 'POST', body: JSON.stringify(params) },
    ),
  listTasks: (orderId?: number) => req<SolveTask[]>(orderId ? `/tasks?orderId=${orderId}` : '/tasks'),
  getTask: (taskId: number) => req<SolveTask>(`/tasks/${taskId}`),
  cancelTask: (taskId: number) => req<SolveTask>(`/tasks/${taskId}/cancel`, { method: 'POST' }),
  taskEventsUrl: (taskId: number) => `${BASE}/tasks/${taskId}/events`,

  // 方案组与单箱方案
  listSolutions: (orderId: number) => req<SolutionSet[]>(`/orders/${orderId}/solutions`),
  getSolution: (setId: number) => req<SolutionSet>(`/solutions/${setId}`),
  deleteSolution: (setId: number) => req<void>(`/solutions/${setId}`, { method: 'DELETE' }),
  adoptSolution: (orderId: number, setId: number) =>
    req<{ orderId: number; adoptedSetId: number }>(`/orders/${orderId}/adopt/${setId}`, { method: 'POST' }),
  cancelAdoption: (orderId: number) => req<void>(`/orders/${orderId}/adoption`, { method: 'DELETE' }),
  revalidateSolution: (setId: number) => req<ValidationReport>(`/solutions/${setId}/validate`, { method: 'POST' }),
  deriveSolution: (
    setId: number,
    name?: string,
    planEdits?: { containerNo: number; placements: Placement[] }[],
  ) =>
    req<SolutionSet>(`/solutions/${setId}/derive`, {
      method: 'POST',
      body: JSON.stringify({ name, planEdits }),
    }),
  importSolution: (
    orderId: number,
    body: { name?: string; plans: Plan[]; unplaced?: UnplacedItem[] },
  ) =>
    req<{ solution: SolutionSet; report: ValidationReport }>(`/orders/${orderId}/solutions/import`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  getPlan: (planId: number) => req<Plan>(`/plans/${planId}`),
  getPlanSteps: (planId: number) => req<StepInfo[]>(`/plans/${planId}/steps`),
  exportPlanUrl: (planId: number, format: 'json' | 'csv' = 'json') => `${BASE}/plans/${planId}/export?format=${format}`,
  exportSolutionUrl: (setId: number) => `${BASE}/solutions/${setId}/export`,

  // 审计、热备份与安全退出
  listAuditLogs: () => req<AuditLog[]>('/audit-logs'),
  createBackup: () => req<BackupRecord>('/admin/backup', { method: 'POST' }),
  listBackups: () => req<BackupRecord[]>('/admin/backups'),
  shutdown: () => req<{ status: string; message: string }>('/admin/shutdown', { method: 'POST' }),
};
