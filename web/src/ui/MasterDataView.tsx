import { useEffect, useState } from 'react';
import { Plus, Save, Trash2 } from 'lucide-react';
import { api } from '../api/client';
import { useAppStore } from '../store/useAppStore';
import type { CargoTemplate, LevelTag, RuleConfig } from '../types';
import { ALL_ORIENTATIONS } from '../types';

export function MasterDataView() {
  const { containers, setContainers, ruleSet, setRuleSet } = useAppStore();
  const [templates, setTemplates] = useState<CargoTemplate[]>([]);
  const [rulesForm, setRulesForm] = useState<RuleConfig | null>(ruleSet?.config ?? null);
  const [msg, setMsg] = useState('');

  const [newC, setNewC] = useState({
    name: '',
    lengthMm: 5898,
    widthMm: 2352,
    heightMm: 2393,
    doorWidthMm: 2340,
    doorHeightMm: 2280,
    maxWeightKg: 28000,
    loadingMode: 'DOOR',
  });

  const [newT, setNewT] = useState({
    code: '',
    name: '',
    lengthMm: 600,
    widthMm: 400,
    heightMm: 400,
    weightKg: 15,
    maxLoadKg: 100,
    value: 500,
    levelTag: 'ANY' as LevelTag,
    priority: 'NORMAL' as 'MUST' | 'NORMAL',
    groupCode: '',
  });

  useEffect(() => {
    void api.listTemplates().then(setTemplates);
    if (!rulesForm) {
      void api.getRules().then((rs) => {
        setRuleSet(rs);
        setRulesForm(rs.config);
      });
    }
  }, []);

  const flash = (s: string) => {
    setMsg(s);
    setTimeout(() => setMsg(''), 3000);
  };

  const handleAddContainer = async () => {
    try {
      await api.createContainer(newC);
      setContainers(await api.listContainers());
      setNewC({ ...newC, name: '' });
      flash('已添加箱型');
    } catch (e) {
      flash((e as Error).message);
    }
  };

  const handleDeleteContainer = async (id: number) => {
    try {
      await api.deleteContainer(id);
      setContainers(await api.listContainers());
      flash('已删除箱型');
    } catch (e) {
      flash((e as Error).message);
    }
  };

  const handleAddTemplate = async () => {
    try {
      await api.createTemplate({
        ...newT,
        orientations: ALL_ORIENTATIONS,
        remark: '',
      });
      setTemplates(await api.listTemplates());
      setNewT({ ...newT, code: '', name: '' });
      flash('已添加货物模板');
    } catch (e) {
      flash((e as Error).message);
    }
  };

  const handleSaveRules = async () => {
    if (!rulesForm) return;
    try {
      const updated = await api.updateRules(rulesForm);
      setRuleSet(updated);
      setRulesForm(updated.config);
      flash(`规则已更新至版本 v${updated.version}`);
    } catch (e) {
      flash((e as Error).message);
    }
  };

  return (
    <div className="h-full overflow-y-auto p-6 space-y-6 max-w-6xl mx-auto">
      {msg && (
        <div className="p-3 rounded bg-blue-50 border border-blue-200 text-blue-800 text-sm">{msg}</div>
      )}

      {/* 箱型管理 */}
      <section className="bg-white rounded-lg border border-slate-200 p-4 space-y-3">
        <h2 className="font-semibold text-base">集装箱类型（系统内置箱型受保护不可删除）</h2>
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="bg-slate-50 text-slate-600">
              <tr>
                <th className="p-2 text-left">名称</th>
                <th className="p-2 text-right">内尺寸 (mm)</th>
                <th className="p-2 text-right">门口尺寸 (mm)</th>
                <th className="p-2 text-right">最大载重 (kg)</th>
                <th className="p-2 text-center">类型</th>
                <th className="p-2 text-center">操作</th>
              </tr>
            </thead>
            <tbody>
              {containers.map((c) => (
                <tr key={c.id} className="border-t border-slate-100">
                  <td className="p-2 font-medium">{c.name}</td>
                  <td className="p-2 text-right">{c.lengthMm} × {c.widthMm} × {c.heightMm}</td>
                  <td className="p-2 text-right">{c.doorWidthMm} × {c.doorHeightMm}</td>
                  <td className="p-2 text-right">{c.maxWeightKg.toLocaleString()}</td>
                  <td className="p-2 text-center">
                    {c.builtin ? (
                      <span className="px-2 py-0.5 text-xs rounded bg-slate-100 text-slate-600">内置</span>
                    ) : (
                      <span className="px-2 py-0.5 text-xs rounded bg-blue-50 text-blue-700">自定义</span>
                    )}
                  </td>
                  <td className="p-2 text-center">
                    {!c.builtin && (
                      <button
                        onClick={() => void handleDeleteContainer(c.id)}
                        className="text-red-500 hover:text-red-700 cursor-pointer"
                      >
                        <Trash2 className="w-4 h-4 inline" />
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <div className="grid grid-cols-8 gap-2 pt-2 border-t border-slate-100 text-xs">
          <input className="border rounded px-2 py-1" placeholder="箱型名称" value={newC.name} onChange={(e) => setNewC({ ...newC, name: e.target.value })} />
          <input className="border rounded px-2 py-1" type="number" placeholder="长mm" value={newC.lengthMm} onChange={(e) => setNewC({ ...newC, lengthMm: +e.target.value })} />
          <input className="border rounded px-2 py-1" type="number" placeholder="宽mm" value={newC.widthMm} onChange={(e) => setNewC({ ...newC, widthMm: +e.target.value })} />
          <input className="border rounded px-2 py-1" type="number" placeholder="高mm" value={newC.heightMm} onChange={(e) => setNewC({ ...newC, heightMm: +e.target.value })} />
          <input className="border rounded px-2 py-1" type="number" placeholder="门宽mm" value={newC.doorWidthMm} onChange={(e) => setNewC({ ...newC, doorWidthMm: +e.target.value })} />
          <input className="border rounded px-2 py-1" type="number" placeholder="门高mm" value={newC.doorHeightMm} onChange={(e) => setNewC({ ...newC, doorHeightMm: +e.target.value })} />
          <input className="border rounded px-2 py-1" type="number" placeholder="载重kg" value={newC.maxWeightKg} onChange={(e) => setNewC({ ...newC, maxWeightKg: +e.target.value })} />
          <button onClick={() => void handleAddContainer()} className="bg-blue-600 text-white rounded px-2 py-1 flex items-center justify-center gap-1 cursor-pointer">
            <Plus className="w-3.5 h-3.5" /> 新增
          </button>
        </div>
      </section>

      {/* 规则配置 */}
      {rulesForm && (
        <section className="bg-white rounded-lg border border-slate-200 p-4 space-y-3">
          <div className="flex items-center justify-between">
            <h2 className="font-semibold text-base">全局装箱约束规则（v2.0）</h2>
            <button onClick={() => void handleSaveRules()} className="bg-blue-600 text-white text-sm px-3 py-1.5 rounded flex items-center gap-1.5 cursor-pointer">
              <Save className="w-4 h-4" /> 保存规则
            </button>
          </div>
          <div className="grid grid-cols-4 gap-3 text-sm">
            <label className="space-y-1">
              <span className="text-xs text-slate-500">最小支撑率 (0.1~1.0)</span>
              <input type="number" step="0.05" className="w-full border rounded px-2 py-1" value={rulesForm.minSupportRatio} onChange={(e) => setRulesForm({ ...rulesForm, minSupportRatio: +e.target.value })} />
            </label>
            <label className="space-y-1">
              <span className="text-xs text-slate-500">单步最大件数</span>
              <input type="number" className="w-full border rounded px-2 py-1" value={rulesForm.maxItemsPerStep} onChange={(e) => setRulesForm({ ...rulesForm, maxItemsPerStep: +e.target.value })} />
            </label>
            <label className="space-y-1">
              <span className="text-xs text-slate-500">重心 X 偏移阈值</span>
              <input type="number" step="0.01" className="w-full border rounded px-2 py-1" value={rulesForm.cogLimit.x} onChange={(e) => setRulesForm({ ...rulesForm, cogLimit: { ...rulesForm.cogLimit, x: +e.target.value } })} />
            </label>
            <label className="space-y-1">
              <span className="text-xs text-slate-500">重心 Y 偏移阈值</span>
              <input type="number" step="0.01" className="w-full border rounded px-2 py-1" value={rulesForm.cogLimit.y} onChange={(e) => setRulesForm({ ...rulesForm, cogLimit: { ...rulesForm.cogLimit, y: +e.target.value } })} />
            </label>
          </div>
          <div className="flex flex-wrap gap-6 text-sm pt-1">
            <label className="flex items-center gap-2">
              <input type="checkbox" checked={rulesForm.requireCogInSupport} onChange={(e) => setRulesForm({ ...rulesForm, requireCogInSupport: e.target.checked })} />
              启用重心凸包稳定性校验 (E10)
            </label>
            <label className="flex items-center gap-2">
              <input type="checkbox" checked={rulesForm.strictWeightRequired} onChange={(e) => setRulesForm({ ...rulesForm, strictWeightRequired: e.target.checked })} />
              严格重量模式（禁止未知重量货物）
            </label>
            <label className="flex items-center gap-2">
              <input type="checkbox" checked={rulesForm.topMustBeRaised} onChange={(e) => setRulesForm({ ...rulesForm, topMustBeRaised: e.target.checked })} />
              TOP 禁止置于地面
            </label>
            <label className="flex items-center gap-2" title="开启后单件横截面过门即可，箱内可举升堆叠至箱体内高（如 40HQ 2698mm）">
              <input
                type="checkbox"
                checked={Boolean(rulesForm.allowLiftInsideDoor)}
                onChange={(e) => setRulesForm({ ...rulesForm, allowLiftInsideDoor: e.target.checked })}
              />
              允许箱内举升（单件过门，按箱体内高/内宽堆叠）
            </label>
          </div>
        </section>
      )}

      {/* 货物模板 */}
      <section className="bg-white rounded-lg border border-slate-200 p-4 space-y-3">
        <h2 className="font-semibold text-base">常用货物模板库</h2>
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="bg-slate-50 text-slate-600">
              <tr>
                <th className="p-2 text-left">编码</th>
                <th className="p-2 text-left">名称</th>
                <th className="p-2 text-right">尺寸 (mm)</th>
                <th className="p-2 text-right">重量 (kg)</th>
                <th className="p-2 text-right">承压 (kg)</th>
                <th className="p-2 text-center">层级</th>
                <th className="p-2 text-center">优先级</th>
                <th className="p-2 text-center">操作</th>
              </tr>
            </thead>
            <tbody>
              {templates.map((t) => (
                <tr key={t.id} className="border-t border-slate-100">
                  <td className="p-2 font-mono">{t.code}</td>
                  <td className="p-2">{t.name}</td>
                  <td className="p-2 text-right">{t.lengthMm}×{t.widthMm}×{t.heightMm}</td>
                  <td className="p-2 text-right">{t.weightKg ?? '未知'}</td>
                  <td className="p-2 text-right">{t.maxLoadKg ?? '不限'}</td>
                  <td className="p-2 text-center">{t.levelTag}</td>
                  <td className="p-2 text-center">{t.priority}</td>
                  <td className="p-2 text-center">
                    <button
                      onClick={async () => {
                        await api.deleteTemplate(t.id);
                        setTemplates(await api.listTemplates());
                      }}
                      className="text-red-500 hover:text-red-700 cursor-pointer"
                    >
                      <Trash2 className="w-4 h-4 inline" />
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <div className="grid grid-cols-8 gap-2 pt-2 border-t border-slate-100 text-xs">
          <input className="border rounded px-2 py-1" placeholder="编码" value={newT.code} onChange={(e) => setNewT({ ...newT, code: e.target.value })} />
          <input className="border rounded px-2 py-1" placeholder="名称" value={newT.name} onChange={(e) => setNewT({ ...newT, name: e.target.value })} />
          <input className="border rounded px-2 py-1" type="number" placeholder="长" value={newT.lengthMm} onChange={(e) => setNewT({ ...newT, lengthMm: +e.target.value })} />
          <input className="border rounded px-2 py-1" type="number" placeholder="宽" value={newT.widthMm} onChange={(e) => setNewT({ ...newT, widthMm: +e.target.value })} />
          <input className="border rounded px-2 py-1" type="number" placeholder="高" value={newT.heightMm} onChange={(e) => setNewT({ ...newT, heightMm: +e.target.value })} />
          <input className="border rounded px-2 py-1" type="number" placeholder="重kg" value={newT.weightKg} onChange={(e) => setNewT({ ...newT, weightKg: +e.target.value })} />
          <select className="border rounded px-2 py-1" value={newT.levelTag} onChange={(e) => setNewT({ ...newT, levelTag: e.target.value as LevelTag })}>
            <option value="ANY">ANY</option>
            <option value="BOTTOM">BOTTOM</option>
            <option value="TOP">TOP</option>
          </select>
          <button onClick={() => void handleAddTemplate()} className="bg-blue-600 text-white rounded px-2 py-1 flex items-center justify-center gap-1 cursor-pointer">
            <Plus className="w-3.5 h-3.5" /> 新增
          </button>
        </div>
      </section>
    </div>
  );
}
