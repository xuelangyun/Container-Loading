import { useEffect, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Download,
  ExternalLink,
  GitCompare,
  Star,
  Trash2,
  X,
} from 'lucide-react';
import { api } from '../api/client';
import { useAppStore } from '../store/useAppStore';
import type { SolutionSet, SolutionSource } from '../types';

const SOURCE_LABELS: Record<SolutionSource, string> = {
  SOLVER: '自动求解',
  MANUAL: '3D微调',
  DERIVED: '派生方案',
  IMPORT: '外部导入',
};

/**
 * §9 方案管理与方案对比页面：
 * - 多维独立状态展示（装载状态 / 校验状态 / 可采用资格 / 已采用）
 * - 采用方案二次确认弹窗（含警告数量提示）
 * - 方案 A vs 方案 B 并排指标差异对比
 */
export function SolutionsView() {
  const {
    orders,
    currentOrderId,
    setCurrentOrderId,
    setCurrentSolution,
    setCurrentPlan,
    setActiveTab,
  } = useAppStore();

  const [selectedOrderId, setSelectedOrderId] = useState<number | null>(
    currentOrderId ?? (orders[0]?.id ?? null),
  );
  const [list, setList] = useState<SolutionSet[]>([]);
  const [loading, setLoading] = useState(false);
  const [compareIds, setCompareIds] = useState<number[]>([]);
  const [adoptTarget, setAdoptTarget] = useState<SolutionSet | null>(null);
  const [msg, setMsg] = useState<string | null>(null);

  const loadList = async (oid: number | null) => {
    if (!oid) {
      setList([]);
      return;
    }
    setLoading(true);
    try {
      const res = await api.listSolutions(oid);
      setList(res);
    } catch (e) {
      setMsg(e instanceof Error ? e.message : '加载方案列表失败');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (!selectedOrderId && orders.length > 0) {
      setSelectedOrderId(orders[0].id);
    }
  }, [orders]);

  useEffect(() => {
    setCompareIds([]);
    void loadList(selectedOrderId);
  }, [selectedOrderId]);

  const toggleCompare = (id: number) => {
    setCompareIds((prev) => {
      if (prev.includes(id)) return prev.filter((x) => x !== id);
      if (prev.length >= 2) return [prev[1], id];
      return [...prev, id];
    });
  };

  const openInWorkbench = async (ss: SolutionSet) => {
    try {
      const full = await api.getSolution(ss.id);
      setCurrentOrderId(ss.orderId);
      setCurrentSolution(full);
      if (full.plans && full.plans.length > 0) {
        const plan = await api.getPlan(full.plans[0].planId);
        setCurrentPlan(plan);
      }
      setActiveTab('workbench');
    } catch (e) {
      setMsg(e instanceof Error ? e.message : '加载方案到工作台失败');
    }
  };

  const confirmAdopt = async () => {
    if (!adoptTarget) return;
    try {
      await api.adoptSolution(adoptTarget.orderId, adoptTarget.id);
      setAdoptTarget(null);
      await loadList(selectedOrderId);
      setMsg(`已采用方案 #${adoptTarget.id}`);
    } catch (e) {
      setMsg(e instanceof Error ? e.message : '采用方案失败');
    }
  };

  const handleDelete = async (ss: SolutionSet) => {
    if (!window.confirm(`确认删除方案 #${ss.id}？该操作不可恢复。`)) return;
    try {
      await api.deleteSolution(ss.id);
      await loadList(selectedOrderId);
    } catch (e) {
      setMsg(e instanceof Error ? e.message : '删除失败');
    }
  };

  const currentOrder = orders.find((o) => o.id === selectedOrderId);
  const compA = compareIds.length === 2 ? list.find((s) => s.id === compareIds[0]) : null;
  const compB = compareIds.length === 2 ? list.find((s) => s.id === compareIds[1]) : null;

  return (
    <div className="h-full overflow-auto p-6">
      <div className="max-w-6xl mx-auto space-y-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h1 className="text-xl font-semibold">方案管理与对比</h1>
            <p className="text-xs ind-text-secondary mt-0.5">
              勾选任意两个历史方案即可横向对比体积利用率、装入件数、箱数与重量差异
            </p>
          </div>
          <div className="flex items-center gap-2">
            <label className="text-xs ind-text-secondary">所属订单：</label>
            <select
              value={selectedOrderId ?? ''}
              onChange={(e) => setSelectedOrderId(e.target.value ? Number(e.target.value) : null)}
              className="h-9 px-3 rounded-md border ind-border ind-panel text-sm"
            >
              {orders.map((o) => (
                <option key={o.id} value={o.id}>
                  #{o.id} {o.name} (V{o.revision})
                </option>
              ))}
            </select>
          </div>
        </div>

        {msg && (
          <div className="px-4 py-2.5 rounded-md border border-blue-500/30 bg-blue-500/10 text-sm flex items-center justify-between">
            <span>{msg}</span>
            <button onClick={() => setMsg(null)} className="cursor-pointer">
              <X className="w-4 h-4" />
            </button>
          </div>
        )}

        {/* §9.5 方案 A vs 方案 B 对比面板 */}
        {compA && compB && (
          <div className="ind-panel border-2 border-[#1677ff] rounded-lg p-4 space-y-3">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2 font-semibold text-sm">
                <GitCompare className="w-4 h-4 text-[#1677ff]" />
                方案指标对比：方案 #{compA.id} vs 方案 #{compB.id}
              </div>
              <button
                onClick={() => setCompareIds([])}
                className="text-xs ind-text-secondary hover:text-[#1677ff] cursor-pointer"
              >
                清空对比
              </button>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-sm tabular-nums">
                <thead className="ind-subtle border-b ind-border text-xs ind-text-secondary">
                  <tr>
                    <th className="text-left px-3 py-2">对比指标</th>
                    <th className="text-right px-3 py-2">
                      方案 #{compA.id} ({SOURCE_LABELS[compA.source] ?? compA.source})
                    </th>
                    <th className="text-right px-3 py-2">
                      方案 #{compB.id} ({SOURCE_LABELS[compB.source] ?? compB.source})
                    </th>
                    <th className="text-right px-3 py-2">差异 (B - A)</th>
                  </tr>
                </thead>
                <tbody className="divide-y ind-border">
                  {[
                    {
                      label: '体积利用率',
                      a: `${(compA.totalUtilization * 100).toFixed(2)}%`,
                      b: `${(compB.totalUtilization * 100).toFixed(2)}%`,
                      diff: `${compB.totalUtilization - compA.totalUtilization >= 0 ? '+' : ''}${((compB.totalUtilization - compA.totalUtilization) * 100).toFixed(2)}%`,
                      good: compB.totalUtilization >= compA.totalUtilization,
                    },
                    {
                      label: '已装件数',
                      a: `${compA.totalPlaced} 件`,
                      b: `${compB.totalPlaced} 件`,
                      diff: `${compB.totalPlaced - compA.totalPlaced >= 0 ? '+' : ''}${compB.totalPlaced - compA.totalPlaced}`,
                      good: compB.totalPlaced >= compA.totalPlaced,
                    },
                    {
                      label: '未装件数',
                      a: `${compA.totalUnplaced} 件`,
                      b: `${compB.totalUnplaced} 件`,
                      diff: `${compB.totalUnplaced - compA.totalUnplaced >= 0 ? '+' : ''}${compB.totalUnplaced - compA.totalUnplaced}`,
                      good: compB.totalUnplaced <= compA.totalUnplaced,
                    },
                    {
                      label: '使用箱数',
                      a: `${compA.containerCount} 箱`,
                      b: `${compB.containerCount} 箱`,
                      diff: `${compB.containerCount - compA.containerCount >= 0 ? '+' : ''}${compB.containerCount - compA.containerCount}`,
                      good: compB.containerCount <= compA.containerCount,
                    },
                    {
                      label: '总装重量',
                      a: `${compA.totalWeightKg.toFixed(1)} kg`,
                      b: `${compB.totalWeightKg.toFixed(1)} kg`,
                      diff: `${compB.totalWeightKg - compA.totalWeightKg >= 0 ? '+' : ''}${(compB.totalWeightKg - compA.totalWeightKg).toFixed(1)} kg`,
                      good: true,
                    },
                    {
                      label: '校验问题（错误/警告）',
                      a: `${compA.errorCount} / ${compA.warningCount}`,
                      b: `${compB.errorCount} / ${compB.warningCount}`,
                      diff: `${compB.errorCount - compA.errorCount} / ${compB.warningCount - compA.warningCount}`,
                      good: compB.errorCount <= compA.errorCount,
                    },
                  ].map((row) => (
                    <tr key={row.label}>
                      <td className="px-3 py-2 font-medium">{row.label}</td>
                      <td className="px-3 py-2 text-right">{row.a}</td>
                      <td className="px-3 py-2 text-right">{row.b}</td>
                      <td
                        className={`px-3 py-2 text-right font-semibold ${
                          row.good ? 'text-[#16803d] dark:text-[#52c41a]' : 'text-[#cf1322] dark:text-[#ff7875]'
                        }`}
                      >
                        {row.diff}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {/* 方案列表 */}
        <div className="ind-panel border rounded-lg overflow-hidden">
          {loading ? (
            <div className="p-8 text-center text-sm ind-text-secondary">加载中...</div>
          ) : list.length === 0 ? (
            <div className="p-8 text-center text-sm ind-text-secondary">
              该订单暂无历史方案，请在「装箱工作台」执行求解。
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead className="ind-subtle border-b ind-border text-xs ind-text-secondary">
                  <tr>
                    <th className="px-3 py-2.5 text-center w-10">对比</th>
                    <th className="px-3 py-2.5 text-left">方案编号 / 来源</th>
                    <th className="px-3 py-2.5 text-left">订单版本</th>
                    <th className="px-3 py-2.5 text-right">箱数 / 已装 / 未装</th>
                    <th className="px-3 py-2.5 text-right">利用率</th>
                    <th className="px-3 py-2.5 text-left">多维状态（装载 / 校验 / 资格）</th>
                    <th className="px-3 py-2.5 text-right">操作</th>
                  </tr>
                </thead>
                <tbody className="divide-y ind-border">
                  {list.map((ss) => {
                    const checked = compareIds.includes(ss.id);
                    const isHistorical = ss.outdated || (currentOrder && ss.orderRevision !== currentOrder.revision);
                    const isFull = ss.totalUnplaced === 0 && !ss.partialResult;
                    const isValid = ss.errorCount === 0;
                    const adoptDisabledReason = ss.outdated
                      ? '订单已修改，历史版本方案不可采用'
                      : '存在校验错误或必装未装，无法采用';
                    return (
                      <tr key={ss.id} className={checked ? 'bg-blue-500/10' : 'hover:bg-blue-500/5'}>
                        <td className="px-3 py-2.5 text-center">
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={() => toggleCompare(ss.id)}
                            className="cursor-pointer"
                            aria-label={`选择方案 ${ss.id} 对比`}
                          />
                        </td>
                        <td className="px-3 py-2.5">
                          <div className="font-medium tabular-nums flex items-center gap-1.5">
                            #{ss.id}
                            <span className="text-[11px] px-1.5 py-0.5 rounded bg-slate-500/15">
                              {SOURCE_LABELS[ss.source] ?? ss.source}
                            </span>
                            {ss.adopted && (
                              <span className="text-[11px] px-1.5 py-0.5 rounded bg-amber-500/20 text-amber-700 dark:text-amber-300 inline-flex items-center gap-0.5">
                                <Star className="w-3 h-3 fill-current" /> 已采用
                              </span>
                            )}
                          </div>
                          <div className="text-[11px] ind-text-secondary mt-0.5">
                            {ss.name} · v{ss.algorithmVersion}
                          </div>
                        </td>
                        <td className="px-3 py-2.5 tabular-nums text-xs">
                          V{ss.orderRevision}
                          {isHistorical && (
                            <span className="ml-1 text-[10px] px-1 py-0.5 rounded bg-amber-500/15 text-amber-700 dark:text-amber-300">
                              历史版本
                            </span>
                          )}
                        </td>
                        <td className="px-3 py-2.5 text-right tabular-nums text-xs">
                          {ss.containerCount} 箱 · {ss.totalPlaced} 装 / {ss.totalUnplaced} 未装
                        </td>
                        <td className="px-3 py-2.5 text-right tabular-nums font-semibold">
                          {(ss.totalUtilization * 100).toFixed(2)}%
                        </td>
                        <td className="px-3 py-2.5">
                          <div className="flex flex-wrap gap-1 text-[11px]">
                            <span
                              className={`px-1.5 py-0.5 rounded ${
                                isFull
                                  ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                                  : 'bg-amber-500/15 text-amber-700 dark:text-amber-300'
                              }`}
                            >
                              {isFull ? '全部装入' : ss.partialResult ? '部分结果' : '部分未装'}
                            </span>
                            <span
                              className={`px-1.5 py-0.5 rounded ${
                                isValid
                                  ? ss.fullyVerified
                                    ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                                    : 'bg-amber-500/15 text-amber-700 dark:text-amber-300'
                                  : 'bg-red-500/15 text-red-700 dark:text-red-300'
                              }`}
                            >
                              {isValid ? (ss.fullyVerified ? '校验通过' : '未完整验证') : `错误 ${ss.errorCount}`}
                            </span>
                            <span
                              className={`px-1.5 py-0.5 rounded ${
                                ss.canAdopt
                                  ? 'bg-blue-500/15 text-blue-700 dark:text-blue-300'
                                  : 'bg-slate-500/15 ind-text-secondary'
                              }`}
                            >
                              {ss.canAdopt ? '可采用' : '不可采用'}
                            </span>
                          </div>
                        </td>
                        <td className="px-3 py-2.5 text-right">
                          <div className="inline-flex items-center gap-1.5">
                            <button
                              onClick={() => void openInWorkbench(ss)}
                              className="px-2 py-1 rounded text-xs bg-[#1677ff] hover:bg-[#4096ff] text-white inline-flex items-center gap-1 cursor-pointer"
                            >
                              <ExternalLink className="w-3 h-3" /> 工作台查看
                            </button>
                            <button
                              disabled={!ss.canAdopt || ss.adopted}
                              onClick={() => setAdoptTarget(ss)}
                              className="px-2 py-1 rounded text-xs border ind-border hover:border-[#1677ff] disabled:opacity-40 cursor-pointer"
                              title={ss.canAdopt ? '采用此方案' : adoptDisabledReason}
                            >
                              采用
                            </button>
                            <a
                              href={api.exportSolutionUrl(ss.id)}
                              download={`solution-${ss.id}.json`}
                              className="p-1.5 rounded border ind-border hover:border-[#1677ff]"
                              title="导出方案 JSON"
                            >
                              <Download className="w-3.5 h-3.5" />
                            </a>
                            <button
                              onClick={() => void handleDelete(ss)}
                              className="p-1.5 rounded border ind-border hover:border-red-500 text-red-500 cursor-pointer"
                              title="删除方案"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </div>

      {/* §9.3 采用方案二次确认弹窗 */}
      {adoptTarget && (
        <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4">
          <div className="ind-panel border rounded-lg max-w-md w-full p-5 space-y-4 shadow-xl">
            <div className="flex items-center gap-2 font-semibold text-base">
              <CheckCircle2 className="w-5 h-5 text-[#1677ff]" />
              确认采用方案 #{adoptTarget.id}？
            </div>
            <div className="text-sm space-y-1.5 tabular-nums">
              <div>所属订单：{currentOrder?.name ?? `#${adoptTarget.orderId}`}</div>
              <div>使用集装箱：{adoptTarget.containerCount} 个</div>
              <div>已装货物：{adoptTarget.totalPlaced} 件 · 未装：{adoptTarget.totalUnplaced} 件</div>
              <div>体积利用率：{(adoptTarget.totalUtilization * 100).toFixed(2)}%</div>
              <div>
                校验错误：{adoptTarget.errorCount} 项 · 警告：{adoptTarget.warningCount} 项
              </div>
            </div>
            {adoptTarget.warningCount > 0 && (
              <div className="p-2.5 rounded bg-amber-500/15 text-amber-800 dark:text-amber-200 text-xs flex items-start gap-2">
                <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                <span>该方案存在 {adoptTarget.warningCount} 项非阻塞警告，建议在工作台「校验」面板核对详情。</span>
              </div>
            )}
            <div className="flex justify-end gap-2 pt-2">
              <button
                onClick={() => setAdoptTarget(null)}
                className="h-9 px-4 rounded border ind-border text-sm cursor-pointer"
              >
                取消
              </button>
              <button
                onClick={() => void confirmAdopt()}
                className="h-9 px-4 rounded bg-[#1677ff] hover:bg-[#4096ff] text-white text-sm font-medium cursor-pointer"
              >
                确认采用
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
