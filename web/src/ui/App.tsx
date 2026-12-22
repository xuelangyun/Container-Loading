import { lazy, Suspense, useEffect, useState } from 'react';
import {
  Box,
  CheckCircle2,
  ClipboardList,
  Database,
  House,
  Layers,
  Moon,
  Power,
  Settings,
  Sun,
} from 'lucide-react';
import { api } from '../api/client';
import { useAppStore, type NavTab } from '../store/useAppStore';
import { WorkbenchView } from './WorkbenchView';

// 非默认工作台页面按需懒加载：首屏不下载 Excel 导入引擎（xlsx ~333KB）与低频管理页
const HomeView = lazy(() => import('./HomeView').then((m) => ({ default: m.HomeView })));
const OrderManagerView = lazy(() => import('./OrderManagerView').then((m) => ({ default: m.OrderManagerView })));
const SolutionsView = lazy(() => import('./SolutionsView').then((m) => ({ default: m.SolutionsView })));
const MasterDataView = lazy(() => import('./MasterDataView').then((m) => ({ default: m.MasterDataView })));
const SystemView = lazy(() => import('./SystemView').then((m) => ({ default: m.SystemView })));
const FieldView = lazy(() => import('./FieldView').then((m) => ({ default: m.FieldView })));

function tryCloseBrowserTab(): void {
  try {
    window.open('', '_self');
  } catch {
    // 忽略部分浏览器对 window.open 的限制
  }
  try {
    window.close();
  } catch {
    // 忽略脚本关闭窗口限制，由已退出提示页兜底
  }
}

export function App() {
  const {
    activeTab, setActiveTab, theme, toggleTheme, fieldMode, setFieldMode,
    setContainers, setOrders, setRuleSet, currentOrderId, setCurrentOrderId, setCurrentPlan,
    taskProgress, setTaskProgress,
  } = useAppStore();

  const [showExitConfirm, setShowExitConfirm] = useState(false);
  const [exiting, setExiting] = useState(false);
  const [exited, setExited] = useState(false);
  const [exitError, setExitError] = useState<string | null>(null);

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
  }, [theme]);

  useEffect(() => {
    void (async () => {
      try {
        const [cts, ords, rs] = await Promise.all([api.listContainers(), api.listOrders(), api.getRules()]);
        setContainers(cts);
        setOrders(ords);
        setRuleSet(rs);
        if (!currentOrderId && ords.length > 0) setCurrentOrderId(ords[0].id);
      } catch (e) {
        console.error('初始化基础数据失败:', e);
      }
    })();
  }, []);

  const navs: { key: NavTab; label: string; icon: typeof Box }[] = [
    { key: 'home', label: '首页', icon: House },
    { key: 'workbench', label: '装箱工作台', icon: Box },
    { key: 'orders', label: '订单管理', icon: ClipboardList },
    { key: 'solutions', label: '方案管理', icon: Layers },
    { key: 'master', label: '基础数据', icon: Database },
    { key: 'system', label: '系统设置', icon: Settings },
  ];

  const handleFieldSwitchPlan = async (planId: number) => {
    try {
      setCurrentPlan(await api.getPlan(planId));
    } catch (e) {
      console.error('现场模式切换箱体失败:', e);
    }
  };

  const handleConfirmSafeExit = async () => {
    if (exiting) return;
    setExiting(true);
    setExitError(null);
    try {
      await api.shutdown();
    } catch (e) {
      // 如果后端明确返回 503 等业务错误则保留提示；若网络在关闭瞬间断开则视为已成功触发关闭
      const msg = e instanceof Error ? e.message : '';
      if (msg.includes('不支持') || msg.includes('503')) {
        setExitError(msg);
        setExiting(false);
        return;
      }
    }
    setTaskProgress(null);
    setFieldMode(false);
    setShowExitConfirm(false);
    setExited(true);
    document.title = '已安全退出 - 集装箱智能装箱系统';
    tryCloseBrowserTab();
    window.setTimeout(tryCloseBrowserTab, 200);
  };

  if (exited) {
    return (
      <div className="h-screen h-[100dvh] flex items-center justify-center p-6 bg-[var(--color-page-bg)] text-[var(--color-text-primary)]">
        <div className="ind-panel border rounded-xl shadow-sm max-w-md w-full p-6 text-center space-y-4">
          <div className="w-12 h-12 rounded-full bg-emerald-500/15 text-[#16803d] dark:text-[#52c41a] mx-auto flex items-center justify-center">
            <CheckCircle2 className="w-6 h-6" />
          </div>
          <div className="space-y-1.5">
            <h1 className="text-lg font-semibold">系统已安全退出</h1>
            <p className="text-xs ind-text-secondary leading-relaxed">
              本地后台服务已关闭，数据库状态已完整保存。
              <br />
              如果浏览器拦截了自动关闭，请直接关闭当前标签页即可。
            </p>
          </div>
          <div className="pt-1">
            <button
              type="button"
              onClick={tryCloseBrowserTab}
              className="h-9 px-4 rounded-md border ind-border hover:border-[#1677ff] text-xs font-medium cursor-pointer transition"
            >
              关闭当前页面
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="h-screen h-[100dvh] flex flex-col bg-[var(--color-page-bg)] text-[var(--color-text-primary)] overflow-hidden">
      <header className="h-[var(--header-height)] px-4 border-b ind-border ind-panel flex items-center justify-between shrink-0 gap-4">
        <div className="flex items-center gap-3 min-w-0">
          <img src="/app-icon.ico" alt="" aria-hidden="true" className="w-9 h-9 object-contain shrink-0" />
          <span className="text-[18px] font-semibold tracking-tight truncate">集装箱智能装箱系统</span>
          <span className="text-[11px] px-1.5 py-0.5 rounded bg-blue-500/15 text-[#1677ff] dark:text-[#69b1ff] font-medium shrink-0">v2.3</span>
        </div>
        <nav className="flex items-center gap-1 overflow-x-auto">
          {navs.map((n) => {
            const Icon = n.icon;
            const active = activeTab === n.key;
            return (
              <button key={n.key} onClick={() => setActiveTab(n.key)}
                className={`h-9 px-3 rounded-md text-sm flex items-center gap-1.5 transition shrink-0 cursor-pointer ${
                  active ? 'bg-[var(--color-selected-bg)] text-[#1677ff] dark:text-[#69b1ff] font-medium' : 'ind-text-secondary hover:bg-slate-500/10'
                }`}>
                <Icon className="w-4 h-4" />{n.label}
              </button>
            );
          })}
        </nav>
        <div className="flex items-center gap-2 shrink-0">
          <button onClick={toggleTheme} className="h-8 w-8 rounded-md border ind-border flex items-center justify-center hover:border-[#1677ff] transition cursor-pointer"
            title={theme === 'light' ? '切换深色工业风' : '切换浅色工业风'} aria-label={theme === 'light' ? '切换深色主题' : '切换浅色主题'}>
            {theme === 'light' ? <Moon className="w-4 h-4" /> : <Sun className="w-4 h-4 text-amber-400" />}
          </button>
          <button
            type="button"
            onClick={() => {
              setExitError(null);
              setShowExitConfirm(true);
            }}
            className="h-8 px-2.5 rounded-md border ind-border flex items-center gap-1.5 text-xs font-medium text-[#cf1322] dark:text-[#ff7875] hover:border-red-500 hover:bg-red-500/10 transition cursor-pointer"
            title="安全关闭本地后台服务并关闭页面"
          >
            <Power className="w-3.5 h-3.5" />
            安全退出
          </button>
        </div>
      </header>
      <main className="flex-1 min-h-0 overflow-hidden relative">
        {/* 装箱工作台挂载后保持存活，切换 Tab 时仅隐藏并暂停 WebGL，返回瞬切零重建 */}
        <div className={activeTab === 'workbench' ? 'h-full w-full' : 'hidden'}>
          <WorkbenchView isActive={activeTab === 'workbench'} />
        </div>
        {activeTab !== 'workbench' && (
          <Suspense
            fallback={
              <div className="h-full flex items-center justify-center text-xs ind-text-secondary">
                正在加载页面...
              </div>
            }
          >
            {activeTab === 'home' && <HomeView />}
            {activeTab === 'orders' && <OrderManagerView />}
            {activeTab === 'solutions' && <SolutionsView />}
            {activeTab === 'master' && <MasterDataView />}
            {activeTab === 'system' && <SystemView />}
          </Suspense>
        )}
      </main>
      {fieldMode && (
        <Suspense fallback={null}>
          <FieldView onExit={() => setFieldMode(false)} onSwitchPlan={(planId) => void handleFieldSwitchPlan(planId)} />
        </Suspense>
      )}
      {showExitConfirm && (
        <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4">
          <div className="ind-panel border rounded-xl shadow-xl max-w-sm w-full p-5 space-y-4">
            <div className="flex items-center gap-2.5">
              <div className="w-9 h-9 rounded-full bg-red-500/15 text-[#cf1322] dark:text-[#ff7875] flex items-center justify-center shrink-0">
                <Power className="w-4 h-4" />
              </div>
              <div>
                <h2 className="text-sm font-semibold">确认安全退出系统？</h2>
                <p className="text-xs ind-text-secondary">将安全落盘数据库并关闭后台服务与当前页面</p>
              </div>
            </div>
            {taskProgress && (
              <div className="p-2.5 rounded-md bg-amber-500/15 border border-amber-500/30 text-xs text-amber-800 dark:text-amber-200">
                当前有求解任务正在运行，安全退出将自动终止该任务。
              </div>
            )}
            {exitError && (
              <div className="p-2.5 rounded-md bg-red-500/15 border border-red-500/30 text-xs text-[#cf1322] dark:text-[#ff7875]">
                {exitError}
              </div>
            )}
            <div className="flex items-center justify-end gap-2 pt-1">
              <button
                type="button"
                disabled={exiting}
                onClick={() => setShowExitConfirm(false)}
                className="h-8 px-3 rounded-md border ind-border hover:border-[#1677ff] text-xs cursor-pointer disabled:opacity-50"
              >
                取消
              </button>
              <button
                type="button"
                disabled={exiting}
                onClick={() => void handleConfirmSafeExit()}
                className="h-8 px-3.5 rounded-md bg-[#cf1322] hover:bg-[#a8071a] text-white text-xs font-medium cursor-pointer disabled:opacity-50"
              >
                {exiting ? '正在安全关闭...' : '确认安全退出'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
export default App;
