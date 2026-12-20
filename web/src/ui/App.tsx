import { useEffect } from 'react';
import {
  Box,
  ClipboardList,
  Database,
  House,
  Layers,
  Moon,
  Settings,
  Sun,
} from 'lucide-react';
import { api } from '../api/client';
import { useAppStore, type NavTab } from '../store/useAppStore';
import { FieldView } from './FieldView';
import { HomeView } from './HomeView';
import { MasterDataView } from './MasterDataView';
import { OrderManagerView } from './OrderManagerView';
import { SolutionsView } from './SolutionsView';
import { SystemView } from './SystemView';
import { WorkbenchView } from './WorkbenchView';

export function App() {
  const {
    activeTab,
    setActiveTab,
    theme,
    toggleTheme,
    fieldMode,
    setFieldMode,
    setContainers,
    setOrders,
    setRuleSet,
    currentOrderId,
    setCurrentOrderId,
    setCurrentPlan,
  } = useAppStore();

  // 同步 CSS 主题变量（§3.3）
  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
  }, [theme]);

  useEffect(() => {
    void (async () => {
      try {
        const [cts, ords, rs] = await Promise.all([
          api.listContainers(),
          api.listOrders(),
          api.getRules(),
        ]);
        setContainers(cts);
        setOrders(ords);
        setRuleSet(rs);
        if (!currentOrderId && ords.length > 0) {
          setCurrentOrderId(ords[0].id);
        }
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
      const fullPlan = await api.getPlan(planId);
      setCurrentPlan(fullPlan);
    } catch (e) {
      console.error('现场模式切换箱体失败:', e);
    }
  };

  return (
    <div className="h-screen h-[100dvh] flex flex-col bg-[var(--color-page-bg)] text-[var(--color-text-primary)] overflow-hidden">
      {/* §4.2 顶部导航栏：56px 现代工业风 */}
      <header className="h-[var(--header-height)] px-4 border-b ind-border ind-panel flex items-center justify-between shrink-0 gap-4">
        <div className="flex items-center gap-3 min-w-0">
          <img
            src="/app-icon.ico"
            alt=""
            aria-hidden="true"
            className="w-8 h-8 rounded-md object-cover shrink-0"
          />
          <span className="text-[18px] font-semibold tracking-tight truncate">集装箱智能装箱系统</span>
          <span className="text-[11px] px-1.5 py-0.5 rounded bg-blue-500/15 text-[#1677ff] dark:text-[#69b1ff] font-medium shrink-0">
            v2.3
          </span>
        </div>

        <nav className="flex items-center gap-1 overflow-x-auto">
          {navs.map((n) => {
            const Icon = n.icon;
            const active = activeTab === n.key;
            return (
              <button
                key={n.key}
                onClick={() => setActiveTab(n.key)}
                className={`h-9 px-3 rounded-md text-sm flex items-center gap-1.5 transition shrink-0 cursor-pointer ${
                  active
                    ? 'bg-[var(--color-selected-bg)] text-[#1677ff] dark:text-[#69b1ff] font-medium'
                    : 'ind-text-secondary hover:bg-slate-500/10'
                }`}
              >
                <Icon className="w-4 h-4" />
                {n.label}
              </button>
            );
          })}
        </nav>

        <div className="flex items-center gap-2 shrink-0">
          <button
            onClick={toggleTheme}
            className="h-8 w-8 rounded-md border ind-border flex items-center justify-center hover:border-[#1677ff] transition cursor-pointer"
            title={theme === 'light' ? '切换深色工业风' : '切换浅色工业风'}
            aria-label={theme === 'light' ? '切换深色主题' : '切换浅色主题'}
          >
            {theme === 'light' ? <Moon className="w-4 h-4" /> : <Sun className="w-4 h-4 text-amber-400" />}
          </button>
        </div>
      </header>

      <main className="flex-1 min-h-0 overflow-hidden">
        {activeTab === 'home' && <HomeView />}
        {activeTab === 'workbench' && <WorkbenchView />}
        {activeTab === 'orders' && <OrderManagerView />}
        {activeTab === 'solutions' && <SolutionsView />}
        {activeTab === 'master' && <MasterDataView />}
        {activeTab === 'system' && <SystemView />}
      </main>

      {fieldMode && (
        <FieldView
          onExit={() => setFieldMode(false)}
          onSwitchPlan={(planId) => void handleFieldSwitchPlan(planId)}
        />
      )}
    </div>
  );
}
export default App;
