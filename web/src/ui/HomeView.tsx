import { useEffect, useState } from 'react';
import {
  ArrowRight,
  Box,
  CheckCircle2,
  ClipboardList,
  Database,
  Layers,
  Play,
  Plus,
  Sparkles,
} from 'lucide-react';
import { api } from '../api/client';
import { useAppStore } from '../store/useAppStore';
import type { Order, SolveTask } from '../types';

/**
 * §5.1 系统首页（现代工业风概览与快捷业务入口）
 */
export function HomeView() {
  const { orders, setOrders, containers, setCurrentOrderId, setActiveTab } = useAppStore();
  const [recentTasks, setRecentTasks] = useState<SolveTask[]>([]);

  useEffect(() => {
    void (async () => {
      try {
        const [ords, tasks] = await Promise.all([api.listOrders(), api.listTasks()]);
        setOrders(ords);
        setRecentTasks(tasks.slice(0, 8));
      } catch {
        // ignore
      }
    })();
  }, []);

  const adoptedCount = orders.filter((o) => o.status === 'ADOPTED').length;
  const solvedCount = orders.filter((o) => o.status === 'SOLVED' || o.status === 'ADOPTED').length;
  const draftCount = orders.filter((o) => o.status === 'DRAFT').length;
  const runningCount = recentTasks.filter(
    (t) => t.status === 'RUNNING' || t.status === 'PENDING' || t.status === 'CANCELING',
  ).length;

  const openOrderInWorkbench = (order: Order) => {
    setCurrentOrderId(order.id);
    setActiveTab('workbench');
  };

  const statusBadge = (status: Order['status']) => {
    const map: Record<Order['status'], { label: string; cls: string }> = {
      DRAFT: { label: '草稿', cls: 'bg-slate-500/15 text-slate-600 dark:text-slate-300' },
      SOLVING: { label: '求解中', cls: 'bg-blue-500/15 text-blue-600 dark:text-blue-300' },
      SOLVED: { label: '已求解', cls: 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300' },
      ADOPTED: { label: '已采用', cls: 'bg-amber-500/15 text-amber-700 dark:text-amber-300' },
      ARCHIVED: { label: '已归档', cls: 'bg-slate-500/15 text-slate-500' },
    };
    const item = map[status] ?? map.DRAFT;
    return <span className={`px-2 py-0.5 rounded text-xs font-medium ${item.cls}`}>{item.label}</span>;
  };

  return (
    <div className="h-full overflow-auto p-6">
      <div className="max-w-6xl mx-auto space-y-6">
        {/* 顶部标题与主按钮 */}
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h1 className="text-xl font-semibold tracking-tight">集装箱智能装箱系统</h1>
            <p className="text-sm ind-text-secondary mt-1">
              以三维集装箱为核心的工业级智能装箱规划、约束校验与现场装载指导平台
            </p>
          </div>
          <div className="flex items-center gap-2">
            <button
              onClick={() => setActiveTab('orders')}
              className="h-9 px-4 rounded-md border ind-border ind-panel text-sm font-medium flex items-center gap-1.5 hover:border-blue-500 transition cursor-pointer"
            >
              <Plus className="w-4 h-4" />
              新建装箱订单
            </button>
            <button
              onClick={() => setActiveTab('workbench')}
              className="h-9 px-4 rounded-md bg-[#1677ff] hover:bg-[#4096ff] text-white text-sm font-medium flex items-center gap-1.5 transition cursor-pointer"
            >
              <Box className="w-4 h-4" />
              进入三维工作台
            </button>
          </div>
        </div>

        {/* 核心统计 4 卡片 */}
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
          <div className="ind-panel border rounded-lg p-4">
            <div className="text-xs ind-text-secondary">订单总数</div>
            <div className="text-2xl font-semibold tabular-nums mt-1">{orders.length}</div>
            <div className="text-xs ind-text-secondary mt-1">支持 {containers.length} 种箱型规格</div>
          </div>
          <div className="ind-panel border rounded-lg p-4">
            <div className="text-xs ind-text-secondary">已完成方案订单</div>
            <div className="text-2xl font-semibold tabular-nums mt-1 text-[#16803d] dark:text-[#52c41a]">
              {solvedCount}
            </div>
            <div className="text-xs ind-text-secondary mt-1">已采用 {adoptedCount} 个方案</div>
          </div>
          <div className="ind-panel border rounded-lg p-4">
            <div className="text-xs ind-text-secondary">正在计算任务</div>
            <div className="text-2xl font-semibold tabular-nums mt-1 text-[#1677ff] dark:text-[#4096ff]">
              {runningCount}
            </div>
            <div className="text-xs ind-text-secondary mt-1">异步队列 + SSE 实时推送</div>
          </div>
          <div className="ind-panel border rounded-lg p-4">
            <div className="text-xs ind-text-secondary">待处理草稿订单</div>
            <div className="text-2xl font-semibold tabular-nums mt-1 text-[#ad6800] dark:text-[#faad14]">
              {draftCount}
            </div>
            <div className="text-xs ind-text-secondary mt-1">支持 Excel / CSV 批量导入</div>
          </div>
        </div>

        {/* 快捷操作 */}
        <div className="ind-panel border rounded-lg p-4">
          <div className="text-sm font-semibold mb-3">快捷操作</div>
          <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
            {[
              { label: '打开三维工作台', desc: '3D 视口、动画与微调', icon: Box, tab: 'workbench' as const },
              { label: '管理订单与导入', desc: 'Excel/CSV 批量导入货物', icon: ClipboardList, tab: 'orders' as const },
              { label: '历史方案与对比', desc: '多箱方案评估与采用', icon: Layers, tab: 'solutions' as const },
              { label: '箱型与装箱规则', desc: '维护箱型尺寸与承压约束', icon: Database, tab: 'master' as const },
            ].map((item) => {
              const Icon = item.icon;
              return (
                <button
                  key={item.label}
                  onClick={() => setActiveTab(item.tab)}
                  className="text-left p-3 rounded-md border ind-border hover:border-[#1677ff] transition flex items-start gap-3 cursor-pointer"
                >
                  <div className="p-2 rounded bg-blue-500/10 text-[#1677ff] dark:text-[#4096ff] shrink-0">
                    <Icon className="w-4 h-4" />
                  </div>
                  <div className="min-w-0">
                    <div className="text-sm font-medium">{item.label}</div>
                    <div className="text-xs ind-text-secondary mt-0.5">{item.desc}</div>
                  </div>
                </button>
              );
            })}
          </div>
        </div>

        {/* 最近订单 */}
        <div className="ind-panel border rounded-lg overflow-hidden">
          <div className="px-4 py-3 border-b ind-border flex items-center justify-between">
            <span className="text-sm font-semibold">最近订单</span>
            <button
              onClick={() => setActiveTab('orders')}
              className="text-xs text-[#1677ff] hover:underline flex items-center gap-1 cursor-pointer"
            >
              查看全部 <ArrowRight className="w-3.5 h-3.5" />
            </button>
          </div>
          {orders.length === 0 ? (
            <div className="p-8 text-center text-sm ind-text-secondary">
              暂无装箱订单，点击右上角「新建装箱订单」开始规划。
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead className="ind-subtle border-b ind-border text-xs ind-text-secondary">
                  <tr>
                    <th className="text-left px-4 py-2.5 font-medium">订单名称</th>
                    <th className="text-left px-4 py-2.5 font-medium">版本</th>
                    <th className="text-left px-4 py-2.5 font-medium">箱型</th>
                    <th className="text-right px-4 py-2.5 font-medium">种类 / 总件数</th>
                    <th className="text-left px-4 py-2.5 font-medium">模式</th>
                    <th className="text-left px-4 py-2.5 font-medium">状态</th>
                    <th className="text-right px-4 py-2.5 font-medium">操作</th>
                  </tr>
                </thead>
                <tbody className="divide-y ind-border">
                  {orders.slice(0, 8).map((o) => {
                    const ct = containers.find((c) => c.id === o.containerTypeId);
                    return (
                      <tr key={o.id} className="hover:bg-blue-500/5 transition">
                        <td className="px-4 py-2.5 font-medium">
                          <button
                            onClick={() => openOrderInWorkbench(o)}
                            className="hover:text-[#1677ff] text-left cursor-pointer"
                          >
                            {o.name}
                          </button>
                        </td>
                        <td className="px-4 py-2.5 tabular-nums text-xs ind-text-secondary">V{o.revision}</td>
                        <td className="px-4 py-2.5 text-xs">{ct?.name ?? o.containerName ?? '-'}</td>
                        <td className="px-4 py-2.5 text-right tabular-nums text-xs">
                          {o.itemTypeCount ?? 0} 种 / {o.totalQuantity ?? 0} 件
                        </td>
                        <td className="px-4 py-2.5 text-xs">{o.mode === 'MULTI' ? '多箱' : '单箱'}</td>
                        <td className="px-4 py-2.5">{statusBadge(o.status)}</td>
                        <td className="px-4 py-2.5 text-right">
                          <button
                            onClick={() => openOrderInWorkbench(o)}
                            className="px-2.5 py-1 rounded text-xs bg-[#1677ff] hover:bg-[#4096ff] text-white inline-flex items-center gap-1 cursor-pointer"
                          >
                            <Play className="w-3 h-3" /> 打开工作台
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>

        {/* 最近求解任务 */}
        {recentTasks.length > 0 && (
          <div className="ind-panel border rounded-lg overflow-hidden">
            <div className="px-4 py-3 border-b ind-border flex items-center gap-2">
              <Sparkles className="w-4 h-4 text-[#1677ff]" />
              <span className="text-sm font-semibold">最近求解任务</span>
            </div>
            <div className="divide-y ind-border">
              {recentTasks.slice(0, 5).map((t) => {
                const ord = orders.find((o) => o.id === t.orderId);
                return (
                  <div key={t.id} className="px-4 py-2.5 flex items-center justify-between text-xs gap-3">
                    <div className="flex items-center gap-2 min-w-0">
                      <CheckCircle2
                        className={`w-4 h-4 shrink-0 ${
                          t.status === 'SUCCEEDED' ? 'text-[#16803d]' : 'text-slate-400'
                        }`}
                      />
                      <span className="font-medium truncate">
                        任务 #{t.id} · {ord?.name ?? `订单 #${t.orderId}`} (V{t.orderRevision})
                      </span>
                    </div>
                    <div className="flex items-center gap-4 tabular-nums ind-text-secondary shrink-0">
                      <span>利用率 {((t.progress?.bestUtilization ?? 0) * 100).toFixed(1)}%</span>
                      <span>已装 {t.progress?.placedCount ?? 0} 件</span>
                      <span>{((t.progress?.elapsedMs ?? 0) / 1000).toFixed(2)}s</span>
                      <span className="font-medium text-[var(--color-text-primary)]">{t.status}</span>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
