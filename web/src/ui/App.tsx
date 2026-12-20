import { useEffect } from 'react';
import { Box, ClipboardList, Database, Settings } from 'lucide-react';
import { api } from '../api/client';
import { useAppStore, type NavTab } from '../store/useAppStore';
import { WorkbenchView } from './WorkbenchView';
import { OrderManagerView } from './OrderManagerView';
import { MasterDataView } from './MasterDataView';
import { SystemView } from './SystemView';

export function App() {
  const { activeTab, setActiveTab, setContainers, setOrders, setRuleSet, currentOrderId, setCurrentOrderId } =
    useAppStore();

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
    { key: 'workbench', label: '三维工作台', icon: Box },
    { key: 'orders', label: '订单管理', icon: ClipboardList },
    { key: 'master', label: '基础数据与规则', icon: Database },
    { key: 'system', label: '系统与备份', icon: Settings },
  ];

  return (
    <div className="h-screen flex flex-col bg-slate-50 text-slate-900">
      <header className="h-12 px-4 bg-slate-900 text-white flex items-center justify-between shrink-0 shadow">
        <div className="flex items-center gap-3">
          <Box className="w-5 h-5 text-blue-400" />
          <span className="font-semibold tracking-wide">集装箱智能装箱系统</span>
          <span className="text-xs px-2 py-0.5 rounded bg-blue-600/30 text-blue-200 border border-blue-500/40">
            v2.0
          </span>
        </div>
        <nav className="flex items-center gap-1">
          {navs.map((n) => {
            const Icon = n.icon;
            const active = activeTab === n.key;
            return (
              <button
                key={n.key}
                onClick={() => setActiveTab(n.key)}
                className={`px-3 py-1.5 rounded text-sm flex items-center gap-1.5 transition cursor-pointer ${
                  active ? 'bg-blue-600 text-white font-medium' : 'text-slate-300 hover:bg-slate-800'
                }`}
              >
                <Icon className="w-4 h-4" />
                {n.label}
              </button>
            );
          })}
        </nav>
      </header>

      <main className="flex-1 min-h-0 overflow-hidden">
        {activeTab === 'workbench' && <WorkbenchView />}
        {activeTab === 'orders' && <OrderManagerView />}
        {activeTab === 'master' && <MasterDataView />}
        {activeTab === 'system' && <SystemView />}
      </main>
    </div>
  );
}
export default App;
