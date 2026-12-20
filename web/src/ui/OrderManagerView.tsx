import { useEffect, useState } from 'react';
import * as XLSX from 'xlsx';
import {
  AlertTriangle,
  CheckCircle2,
  Copy,
  Download,
  Play,
  Plus,
  Save,
  ShieldCheck,
  Trash2,
  Upload,
} from 'lucide-react';
import { api } from '../api/client';
import { useAppStore } from '../store/useAppStore';
import {
  ALL_ORIENTATIONS,
  type CargoTemplate,
  type LevelTag,
  type Order,
  type OrderItem,
  type Orientation,
  type PrecheckResult,
  type Priority,
  type SolveMode,
  type SolveObjective,
} from '../types';
import { downloadCargoCsvTemplate } from '../utils/csvTemplate';

function emptyItem(index: number): OrderItem {
  return {
    code: `SKU-${String(index + 1).padStart(2, '0')}`,
    name: `新货物 ${index + 1}`,
    lengthMm: 600,
    widthMm: 400,
    heightMm: 400,
    quantity: 10,
    weightKg: 15,
    maxLoadKg: 100,
    value: 500,
    levelTag: 'ANY',
    orientations: ['xyz', 'yxz'],
    priority: 'NORMAL',
    groupCode: '',
    unloadSeq: 0,
  };
}

function parseOrientations(raw: string): Orientation[] {
  const valid = new Set<string>(ALL_ORIENTATIONS);
  const parts = raw
    .split(/[|,;\s]+/)
    .map((s) => s.trim().toLowerCase())
    .filter((s) => valid.has(s)) as Orientation[];
  return parts.length > 0 ? Array.from(new Set(parts)) : ['xyz', 'yxz'];
}

function parseOptionalNumber(raw: string | undefined): number | null {
  if (!raw || raw.trim() === '') return null;
  const n = Number(raw.trim());
  return Number.isFinite(n) ? n : null;
}

export function OrderManagerView() {
  const {
    containers,
    orders,
    setOrders,
    currentOrderId,
    setCurrentOrderId,
    setActiveTab,
  } = useAppStore();

  const [templates, setTemplates] = useState<CargoTemplate[]>([]);
  const [selectedId, setSelectedId] = useState<number | null>(currentOrderId);
  const [editing, setEditing] = useState<Order | null>(null);
  const [isNew, setIsNew] = useState(false);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [precheck, setPrecheck] = useState<PrecheckResult | null>(null);
  const [notice, setNotice] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  useEffect(() => {
    void api.listTemplates().then(setTemplates).catch(() => {});
  }, []);

  useEffect(() => {
    if (selectedId == null && orders.length > 0 && !isNew) {
      setSelectedId(orders[0].id);
    }
  }, [orders, selectedId, isNew]);

  useEffect(() => {
    if (isNew || selectedId == null) return;
    setLoading(true);
    setPrecheck(null);
    api
      .getOrder(selectedId)
      .then((ord) => {
        setEditing({ ...ord, items: ord.items ?? [] });
      })
      .catch((e) => setNotice({ type: 'err', text: String(e.message || e) }))
      .finally(() => setLoading(false));
  }, [selectedId, isNew]);

  const showMsg = (type: 'ok' | 'err', text: string) => {
    setNotice({ type, text });
    window.setTimeout(() => setNotice(null), 4000);
  };

  const refreshOrders = async (selectOrderId?: number) => {
    const list = await api.listOrders();
    setOrders(list);
    if (selectOrderId != null) {
      setSelectedId(selectOrderId);
      setCurrentOrderId(selectOrderId);
    }
  };

  const startNewOrder = () => {
    const defaultCt = containers[0]?.id ?? 1;
    setIsNew(true);
    setSelectedId(null);
    setPrecheck(null);
    setEditing({
      id: 0,
      name: `新装箱订单 ${new Date().toLocaleDateString('zh-CN')}`,
      containerTypeId: defaultCt,
      mode: 'SINGLE',
      objective: 'VOLUME',
      maxContainers: 1,
      revision: 1,
      status: 'DRAFT',
      remark: '',
      items: [emptyItem(0)],
      createdAt: '',
      updatedAt: '',
    });
  };

  const handleSave = async () => {
    if (!editing) return;
    if (!editing.name.trim()) {
      showMsg('err', '请输入订单名称');
      return;
    }
    if (!editing.items || editing.items.length === 0) {
      showMsg('err', '请至少添加一条货物明细');
      return;
    }
    setSaving(true);
    try {
      const payload: Partial<Order> = {
        name: editing.name.trim(),
        containerTypeId: editing.containerTypeId,
        mode: editing.mode,
        objective: editing.objective,
        maxContainers: editing.mode === 'SINGLE' ? 1 : Math.max(1, editing.maxContainers || 1),
        remark: editing.remark,
        items: editing.items,
      };
      const saved = isNew
        ? await api.createOrder(payload)
        : await api.updateOrder(editing.id, payload);
      setIsNew(false);
      setEditing({ ...saved, items: saved.items ?? [] });
      await refreshOrders(saved.id);
      showMsg('ok', isNew ? '订单已创建' : `订单已保存（修订号 rev.${saved.revision}）`);
    } catch (e: unknown) {
      showMsg('err', e instanceof Error ? e.message : '保存失败');
    } finally {
      setSaving(false);
    }
  };

  const handleDuplicate = async (id: number) => {
    try {
      const dup = await api.duplicateOrder(id);
      setIsNew(false);
      await refreshOrders(dup.id);
      showMsg('ok', `已复制订单：${dup.name}`);
    } catch (e: unknown) {
      showMsg('err', e instanceof Error ? e.message : '复制失败');
    }
  };

  const handleDelete = async (id: number) => {
    if (!window.confirm('确定删除该订单及其关联的历史方案吗？')) return;
    try {
      await api.deleteOrder(id);
      const list = await api.listOrders();
      setOrders(list);
      const next = list[0]?.id ?? null;
      setSelectedId(next);
      setCurrentOrderId(next);
      if (next == null) setEditing(null);
      showMsg('ok', '订单已删除');
    } catch (e: unknown) {
      showMsg('err', e instanceof Error ? e.message : '删除失败');
    }
  };

  const handlePrecheck = async () => {
    if (!editing || isNew) {
      showMsg('err', '请先保存订单再执行预检');
      return;
    }
    try {
      const res = await api.precheckOrder(editing.id);
      setPrecheck(res);
    } catch (e: unknown) {
      showMsg('err', e instanceof Error ? e.message : '预检失败');
    }
  };

  const handleGoWorkbench = (orderId: number) => {
    setCurrentOrderId(orderId);
    setActiveTab('workbench');
  };

  const updateItem = (idx: number, patch: Partial<OrderItem>) => {
    if (!editing) return;
    const next = [...(editing.items ?? [])];
    next[idx] = { ...next[idx], ...patch };
    setEditing({ ...editing, items: next });
  };

  const addFromTemplate = (tplId: number) => {
    if (!editing) return;
    const tpl = templates.find((t) => t.id === tplId);
    if (!tpl) return;
    const item: OrderItem = {
      code: tpl.code,
      name: tpl.name,
      lengthMm: tpl.lengthMm,
      widthMm: tpl.widthMm,
      heightMm: tpl.heightMm,
      quantity: 10,
      weightKg: tpl.weightKg,
      maxLoadKg: tpl.maxLoadKg,
      value: tpl.value,
      levelTag: tpl.levelTag,
      orientations: tpl.orientations.length ? tpl.orientations : ['xyz', 'yxz'],
      priority: tpl.priority,
      groupCode: tpl.groupCode,
      unloadSeq: 0,
    };
    setEditing({ ...editing, items: [...(editing.items ?? []), item] });
  };

  const handleFileImport = async (file: File) => {
    if (!editing) return;
    const isExcel = /\.xlsx?$/i.test(file.name);
    const records: Record<string, string>[] = [];

    if (isExcel) {
      try {
        const buf = await file.arrayBuffer();
        const wb = XLSX.read(buf, { type: 'array' });
        const sheetName = wb.SheetNames[0];
        if (!sheetName) {
          showMsg('err', 'Excel 文件中没有工作表');
          return;
        }
        const rawRows = XLSX.utils.sheet_to_json<Record<string, unknown>>(wb.Sheets[sheetName], {
          defval: '',
        });
        for (const r of rawRows) {
          const norm: Record<string, string> = {};
          for (const [k, v] of Object.entries(r)) {
            norm[k.trim().toLowerCase()] = String(v ?? '').trim();
          }
          records.push(norm);
        }
      } catch (e: unknown) {
        showMsg('err', e instanceof Error ? `Excel 解析失败：${e.message}` : 'Excel 解析失败');
        return;
      }
    } else {
      const text = (await file.text()).replace(/^\uFEFF/, '');
      const lines = text
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
      if (lines.length < 2) {
        showMsg('err', 'CSV 文件内容为空或缺少数据行');
        return;
      }
      const headers = lines[0].split(',').map((h) => h.trim().toLowerCase());
      for (let i = 1; i < lines.length; i++) {
        const row = lines[i].split(',');
        const norm: Record<string, string> = {};
        headers.forEach((h, idx) => {
          norm[h] = (row[idx] ?? '').trim();
        });
        records.push(norm);
      }
    }

    const imported: OrderItem[] = [];
    records.forEach((rec, i) => {
      const code = rec['code'] || rec['编码'] || `IMP-${i + 1}`;
      const lengthMm = Math.max(0, Math.round(Number(rec['lengthmm'] || rec['长(mm)'] || rec['长']) || 0));
      const widthMm = Math.max(0, Math.round(Number(rec['widthmm'] || rec['宽(mm)'] || rec['宽']) || 0));
      const heightMm = Math.max(0, Math.round(Number(rec['heightmm'] || rec['高(mm)'] || rec['高']) || 0));
      const quantity = Math.max(1, Math.round(Number(rec['quantity'] || rec['数量']) || 1));
      if (!lengthMm || !widthMm || !heightMm) return;
      const lvlRaw = (rec['leveltag'] || rec['堆叠标签'] || 'ANY').toUpperCase();
      const levelTag: LevelTag = lvlRaw === 'TOP' || lvlRaw === 'BOTTOM' ? lvlRaw : 'ANY';
      const prioRaw = (rec['priority'] || rec['优先级'] || 'NORMAL').toUpperCase();
      const priority: Priority = prioRaw === 'MUST' ? 'MUST' : 'NORMAL';
      imported.push({
        code,
        name: rec['name'] || rec['名称'] || code,
        lengthMm,
        widthMm,
        heightMm,
        quantity,
        weightKg: parseOptionalNumber(rec['weightkg'] || rec['单重(kg)'] || rec['单重']),
        maxLoadKg: parseOptionalNumber(rec['maxloadkg'] || rec['承压(kg)'] || rec['承压']),
        value: parseOptionalNumber(rec['value'] || rec['货值']),
        levelTag,
        orientations: parseOrientations(rec['orientations'] || rec['允许姿态'] || 'xyz|yxz'),
        priority,
        groupCode: rec['groupcode'] || rec['分组'] || '',
        unloadSeq: Math.max(0, Math.round(Number(rec['unloadseq'] || rec['卸货序']) || 0)),
      });
    });

    if (imported.length === 0) {
      showMsg('err', '未解析到有效货物行，请对照模板检查列名（code/lengthMm/widthMm/heightMm/quantity）');
      return;
    }
    setEditing({ ...editing, items: [...(editing.items ?? []), ...imported] });
    showMsg('ok', `已从 ${isExcel ? 'Excel' : 'CSV'} 导入 ${imported.length} 条货物记录（请点击保存生效）`);
  };

  const statusBadge = (status: Order['status']) => {
    const map: Record<Order['status'], string> = {
      DRAFT: 'bg-slate-100 text-slate-700',
      SOLVING: 'bg-amber-100 text-amber-800',
      SOLVED: 'bg-blue-100 text-blue-800',
      ADOPTED: 'bg-emerald-100 text-emerald-800',
      ARCHIVED: 'bg-slate-200 text-slate-600',
    };
    const label: Record<Order['status'], string> = {
      DRAFT: '草稿',
      SOLVING: '求解中',
      SOLVED: '已求解',
      ADOPTED: '已采纳',
      ARCHIVED: '已归档',
    };
    return <span className={`text-[11px] px-1.5 py-0.5 rounded font-medium ${map[status]}`}>{label[status]}</span>;
  };

  return (
    <div className="h-full flex overflow-hidden">
      {/* 左侧订单列表 */}
      <aside className="w-80 border-r border-slate-200 bg-white flex flex-col shrink-0">
        <div className="p-3 border-b border-slate-200 flex items-center justify-between">
          <div>
            <h2 className="text-sm font-semibold text-slate-800">订单列表 ({orders.length})</h2>
            <p className="text-xs text-slate-500">支持单箱/多箱、体积/价值目标</p>
          </div>
          <button
            onClick={startNewOrder}
            className="px-2.5 py-1.5 rounded bg-blue-600 hover:bg-blue-700 text-white text-xs font-medium flex items-center gap-1 cursor-pointer"
          >
            <Plus className="w-3.5 h-3.5" /> 新建
          </button>
        </div>
        <div className="flex-1 overflow-y-auto divide-y divide-slate-100">
          {orders.map((ord) => {
            const active = !isNew && selectedId === ord.id;
            return (
              <div
                key={ord.id}
                onClick={() => {
                  setIsNew(false);
                  setSelectedId(ord.id);
                }}
                className={`p-3 cursor-pointer transition ${
                  active ? 'bg-blue-50/80 border-l-2 border-l-blue-600' : 'hover:bg-slate-50'
                }`}
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="font-medium text-sm text-slate-900 truncate">{ord.name}</div>
                  {statusBadge(ord.status)}
                </div>
                <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[11px] text-slate-500">
                  <span className="px-1.5 py-0.5 rounded bg-slate-100 text-slate-700 font-mono">
                    rev.{ord.revision}
                  </span>
                  <span>{ord.containerName || `箱型#${ord.containerTypeId}`}</span>
                  <span>·</span>
                  <span>{ord.mode === 'MULTI' ? `多箱(≤${ord.maxContainers})` : '单箱'}</span>
                  <span>·</span>
                  <span>{ord.objective === 'VALUE' ? '高价值' : '最大体积'}</span>
                </div>
                <div className="mt-2 flex items-center justify-between text-xs text-slate-500">
                  <span>
                    {ord.itemTypeCount ?? 0} 种 / {ord.totalQuantity ?? 0} 件
                  </span>
                  <div className="flex items-center gap-1" onClick={(e) => e.stopPropagation()}>
                    <button
                      onClick={() => handleGoWorkbench(ord.id)}
                      title="进入工作台求解"
                      className="px-2 py-0.5 rounded bg-blue-600 text-white hover:bg-blue-700 text-[11px] flex items-center gap-0.5 cursor-pointer"
                    >
                      <Play className="w-3 h-3" /> 工作台
                    </button>
                    <button
                      onClick={() => void handleDuplicate(ord.id)}
                      title="复制订单"
                      className="p-1 rounded hover:bg-slate-200 text-slate-600 cursor-pointer"
                    >
                      <Copy className="w-3.5 h-3.5" />
                    </button>
                    <button
                      onClick={() => void handleDelete(ord.id)}
                      title="删除订单"
                      className="p-1 rounded hover:bg-red-100 text-red-600 cursor-pointer"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>
              </div>
            );
          })}
          {orders.length === 0 && (
            <div className="p-6 text-center text-xs text-slate-400">暂无订单，点击右上角「新建」</div>
          )}
        </div>
      </aside>

      {/* 右侧订单详情与货物明细编辑器 */}
      <section className="flex-1 flex flex-col min-w-0 overflow-hidden bg-slate-50">
        {notice && (
          <div
            className={`px-4 py-2 text-xs font-medium flex items-center gap-2 shrink-0 ${
              notice.type === 'ok'
                ? 'bg-emerald-50 text-emerald-800 border-b border-emerald-200'
                : 'bg-red-50 text-red-800 border-b border-red-200'
            }`}
          >
            {notice.type === 'ok' ? <CheckCircle2 className="w-4 h-4" /> : <AlertTriangle className="w-4 h-4" />}
            {notice.text}
          </div>
        )}

        {loading && <div className="p-8 text-sm text-slate-500">加载订单详情中...</div>}

        {!loading && !editing && (
          <div className="flex-1 flex items-center justify-center text-sm text-slate-400">
            请选择左侧订单或新建订单
          </div>
        )}

        {!loading && editing && (
          <div className="flex-1 flex flex-col min-h-0 overflow-y-auto p-4 space-y-4">
            {/* 头部操作栏 */}
            <div className="bg-white rounded-lg border border-slate-200 p-4 shadow-xs">
              <div className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-slate-100">
                <div className="flex items-center gap-2">
                  <h3 className="text-base font-semibold text-slate-900">
                    {isNew ? '新建装箱订单' : `编辑订单 #${editing.id}`}
                  </h3>
                  {!isNew && (
                    <span className="text-xs px-2 py-0.5 rounded bg-slate-100 text-slate-700 font-mono">
                      rev.{editing.revision}
                    </span>
                  )}
                </div>
                <div className="flex items-center gap-2">
                  {!isNew && (
                    <>
                      <button
                        onClick={() => void handlePrecheck()}
                        className="px-3 py-1.5 rounded border border-slate-300 bg-white hover:bg-slate-50 text-xs font-medium text-slate-700 flex items-center gap-1 cursor-pointer"
                      >
                        <ShieldCheck className="w-3.5 h-3.5 text-emerald-600" /> 装载前预检
                      </button>
                      <button
                        onClick={() => handleGoWorkbench(editing.id)}
                        className="px-3 py-1.5 rounded bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-medium flex items-center gap-1 cursor-pointer"
                      >
                        <Play className="w-3.5 h-3.5" /> 进入工作台求解
                      </button>
                    </>
                  )}
                  <button
                    onClick={() => void handleSave()}
                    disabled={saving}
                    className="px-3 py-1.5 rounded bg-blue-600 hover:bg-blue-700 disabled:opacity-50 text-white text-xs font-medium flex items-center gap-1 cursor-pointer"
                  >
                    <Save className="w-3.5 h-3.5" /> {saving ? '保存中...' : '保存订单'}
                  </button>
                </div>
              </div>

              {/* 基本字段 */}
              <div className="mt-3 grid grid-cols-1 md:grid-cols-6 gap-3 text-xs">
                <label className="md:col-span-2 block">
                  <span className="text-slate-600">订单名称</span>
                  <input
                    value={editing.name}
                    onChange={(e) => setEditing({ ...editing, name: e.target.value })}
                    className="mt-1 w-full px-2.5 py-1.5 rounded border border-slate-300 bg-white"
                  />
                </label>
                <label className="block">
                  <span className="text-slate-600">集装箱箱型</span>
                  <select
                    value={editing.containerTypeId}
                    onChange={(e) => setEditing({ ...editing, containerTypeId: Number(e.target.value) })}
                    className="mt-1 w-full px-2 py-1.5 rounded border border-slate-300 bg-white"
                  >
                    {containers.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.name} ({c.lengthMm}×{c.widthMm}×{c.heightMm})
                      </option>
                    ))}
                  </select>
                </label>
                <label className="block">
                  <span className="text-slate-600">装载模式</span>
                  <select
                    value={editing.mode}
                    onChange={(e) =>
                      setEditing({
                        ...editing,
                        mode: e.target.value as SolveMode,
                        maxContainers: e.target.value === 'SINGLE' ? 1 : Math.max(2, editing.maxContainers || 2),
                      })
                    }
                    className="mt-1 w-full px-2 py-1.5 rounded border border-slate-300 bg-white"
                  >
                    <option value="SINGLE">单箱装载 (SINGLE)</option>
                    <option value="MULTI">多箱装载 (MULTI)</option>
                  </select>
                </label>
                <label className="block">
                  <span className="text-slate-600">优化目标</span>
                  <select
                    value={editing.objective}
                    onChange={(e) => setEditing({ ...editing, objective: e.target.value as SolveObjective })}
                    className="mt-1 w-full px-2 py-1.5 rounded border border-slate-300 bg-white"
                  >
                    <option value="VOLUME">体积利用率优先 (VOLUME)</option>
                    <option value="VALUE">装载价值优先 (VALUE)</option>
                  </select>
                </label>
                <label className="block">
                  <span className="text-slate-600">最大箱数</span>
                  <input
                    type="number"
                    min={1}
                    max={20}
                    disabled={editing.mode === 'SINGLE'}
                    value={editing.mode === 'SINGLE' ? 1 : editing.maxContainers}
                    onChange={(e) => setEditing({ ...editing, maxContainers: Math.max(1, Number(e.target.value) || 1) })}
                    className="mt-1 w-full px-2.5 py-1.5 rounded border border-slate-300 bg-white disabled:bg-slate-100"
                  />
                </label>
                <label className="md:col-span-6 block">
                  <span className="text-slate-600">备注</span>
                  <input
                    value={editing.remark || ''}
                    onChange={(e) => setEditing({ ...editing, remark: e.target.value })}
                    placeholder="填写客户要求、出运批次或特殊堆叠说明..."
                    className="mt-1 w-full px-2.5 py-1.5 rounded border border-slate-300 bg-white"
                  />
                </label>
              </div>
            </div>

            {/* 预检结果横幅 */}
            {precheck && (
              <div
                className={`rounded-lg border p-3 text-xs ${
                  precheck.pass
                    ? 'bg-emerald-50/70 border-emerald-200 text-emerald-900'
                    : 'bg-amber-50 border-amber-300 text-amber-900'
                }`}
              >
                <div className="flex items-center justify-between">
                  <div className="font-semibold flex items-center gap-1.5">
                    {precheck.pass ? (
                      <CheckCircle2 className="w-4 h-4 text-emerald-600" />
                    ) : (
                      <AlertTriangle className="w-4 h-4 text-amber-600" />
                    )}
                    装载前预检结果：{precheck.pass ? '通过（可提交求解）' : '存在阻断或风险提示'}
                  </div>
                  <button
                    onClick={() => setPrecheck(null)}
                    className="text-slate-500 hover:text-slate-800 cursor-pointer"
                  >
                    关闭
                  </button>
                </div>
                <div className="mt-1.5 flex flex-wrap gap-4 text-[11px]">
                  <span>总件数：{precheck.totalQuantity}</span>
                  <span>
                    货物总体积 / 单箱容积：{precheck.totalVolumeM3.toFixed(2)} / {precheck.containerVolumeM3.toFixed(2)} m³
                  </span>
                  <span>预估最少箱数：{precheck.estimatedMinContainers} 箱</span>
                  <span>
                    已知总重：{precheck.knownWeightKg.toFixed(1)} kg{precheck.hasUnknownWeight ? '（含未知重量）' : ''}
                  </span>
                </div>
                {precheck.issues.length > 0 && (
                  <ul className="mt-2 space-y-1 list-disc list-inside">
                    {precheck.issues.map((iss, idx) => (
                      <li key={idx}>
                        <span className="font-mono font-semibold">[{iss.code}]</span> {iss.message}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}

            {/* 货物明细表 */}
            <div className="bg-white rounded-lg border border-slate-200 shadow-xs flex flex-col">
              <div className="p-3 border-b border-slate-100 flex flex-wrap items-center justify-between gap-2">
                <div className="text-sm font-semibold text-slate-800">
                  货物明细 ({editing.items?.length ?? 0} 种 /{' '}
                  {(editing.items ?? []).reduce((acc, it) => acc + (it.quantity || 0), 0)} 件)
                </div>
                <div className="flex flex-wrap items-center gap-2 text-xs">
                  {templates.length > 0 && (
                    <select
                      defaultValue=""
                      onChange={(e) => {
                        const id = Number(e.target.value);
                        if (id) addFromTemplate(id);
                        e.target.value = '';
                      }}
                      className="px-2 py-1 rounded border border-slate-300 bg-white text-slate-700"
                    >
                      <option value="">+ 从货物模板添加...</option>
                      {templates.map((t) => (
                        <option key={t.id} value={t.id}>
                          {t.code} · {t.name} ({t.lengthMm}×{t.widthMm}×{t.heightMm})
                        </option>
                      ))}
                    </select>
                  )}
                  <button
                    onClick={() => downloadCargoCsvTemplate()}
                    className="px-2.5 py-1 rounded border border-slate-300 hover:bg-slate-50 text-slate-700 flex items-center gap-1 cursor-pointer"
                  >
                    <Download className="w-3.5 h-3.5" /> CSV 模板
                  </button>
                  <label className="px-2.5 py-1 rounded border border-slate-300 hover:bg-slate-50 text-slate-700 flex items-center gap-1 cursor-pointer">
                    <Upload className="w-3.5 h-3.5" /> 导入 CSV / Excel
                    <input
                      type="file"
                      accept=".csv,.xlsx,.xls,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
                      className="hidden"
                      onChange={(e) => {
                        const f = e.target.files?.[0];
                        if (f) void handleFileImport(f);
                        e.target.value = '';
                      }}
                    />
                  </label>
                  <button
                    onClick={() =>
                      setEditing({
                        ...editing,
                        items: [...(editing.items ?? []), emptyItem(editing.items?.length ?? 0)],
                      })
                    }
                    className="px-2.5 py-1 rounded bg-slate-800 hover:bg-slate-900 text-white flex items-center gap-1 cursor-pointer"
                  >
                    <Plus className="w-3.5 h-3.5" /> 新增一行
                  </button>
                </div>
              </div>

              <div className="overflow-x-auto">
                <table className="w-full text-xs text-left border-collapse">
                  <thead className="bg-slate-50 text-slate-600 border-b border-slate-200">
                    <tr>
                      <th className="px-2 py-2">编码</th>
                      <th className="px-2 py-2">名称</th>
                      <th className="px-2 py-2">长(mm)</th>
                      <th className="px-2 py-2">宽(mm)</th>
                      <th className="px-2 py-2">高(mm)</th>
                      <th className="px-2 py-2">数量</th>
                      <th className="px-2 py-2">单重(kg)</th>
                      <th className="px-2 py-2">承压(kg)</th>
                      <th className="px-2 py-2">货值</th>
                      <th className="px-2 py-2">堆叠标签</th>
                      <th className="px-2 py-2">优先级</th>
                      <th className="px-2 py-2">允许姿态</th>
                      <th className="px-2 py-2">分组</th>
                      <th className="px-2 py-2">操作</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {(editing.items ?? []).map((it, idx) => (
                      <tr key={idx} className="hover:bg-slate-50/70">
                        <td className="p-1.5">
                          <input
                            value={it.code}
                            onChange={(e) => updateItem(idx, { code: e.target.value })}
                            className="w-20 px-1.5 py-1 rounded border border-slate-300 font-mono"
                          />
                        </td>
                        <td className="p-1.5">
                          <input
                            value={it.name}
                            onChange={(e) => updateItem(idx, { name: e.target.value })}
                            className="w-28 px-1.5 py-1 rounded border border-slate-300"
                          />
                        </td>
                        <td className="p-1.5">
                          <input
                            type="number"
                            min={1}
                            value={it.lengthMm}
                            onChange={(e) => updateItem(idx, { lengthMm: Math.max(1, Number(e.target.value) || 1) })}
                            className="w-16 px-1.5 py-1 rounded border border-slate-300"
                          />
                        </td>
                        <td className="p-1.5">
                          <input
                            type="number"
                            min={1}
                            value={it.widthMm}
                            onChange={(e) => updateItem(idx, { widthMm: Math.max(1, Number(e.target.value) || 1) })}
                            className="w-16 px-1.5 py-1 rounded border border-slate-300"
                          />
                        </td>
                        <td className="p-1.5">
                          <input
                            type="number"
                            min={1}
                            value={it.heightMm}
                            onChange={(e) => updateItem(idx, { heightMm: Math.max(1, Number(e.target.value) || 1) })}
                            className="w-16 px-1.5 py-1 rounded border border-slate-300"
                          />
                        </td>
                        <td className="p-1.5">
                          <input
                            type="number"
                            min={1}
                            value={it.quantity}
                            onChange={(e) => updateItem(idx, { quantity: Math.max(1, Number(e.target.value) || 1) })}
                            className="w-14 px-1.5 py-1 rounded border border-slate-300"
                          />
                        </td>
                        <td className="p-1.5">
                          <input
                            type="number"
                            step="0.1"
                            placeholder="未知"
                            value={it.weightKg ?? ''}
                            onChange={(e) =>
                              updateItem(idx, {
                                weightKg: e.target.value === '' ? null : Number(e.target.value),
                              })
                            }
                            className="w-16 px-1.5 py-1 rounded border border-slate-300"
                          />
                        </td>
                        <td className="p-1.5">
                          <input
                            type="number"
                            step="1"
                            placeholder="不限"
                            value={it.maxLoadKg ?? ''}
                            onChange={(e) =>
                              updateItem(idx, {
                                maxLoadKg: e.target.value === '' ? null : Number(e.target.value),
                              })
                            }
                            className="w-16 px-1.5 py-1 rounded border border-slate-300"
                          />
                        </td>
                        <td className="p-1.5">
                          <input
                            type="number"
                            step="1"
                            placeholder="0"
                            value={it.value ?? ''}
                            onChange={(e) =>
                              updateItem(idx, {
                                value: e.target.value === '' ? null : Number(e.target.value),
                              })
                            }
                            className="w-16 px-1.5 py-1 rounded border border-slate-300"
                          />
                        </td>
                        <td className="p-1.5">
                          <select
                            value={it.levelTag}
                            onChange={(e) => updateItem(idx, { levelTag: e.target.value as LevelTag })}
                            className="px-1.5 py-1 rounded border border-slate-300 bg-white"
                          >
                            <option value="ANY">ANY</option>
                            <option value="BOTTOM">BOTTOM</option>
                            <option value="TOP">TOP</option>
                          </select>
                        </td>
                        <td className="p-1.5">
                          <select
                            value={it.priority}
                            onChange={(e) => updateItem(idx, { priority: e.target.value as Priority })}
                            className="px-1.5 py-1 rounded border border-slate-300 bg-white"
                          >
                            <option value="NORMAL">普通</option>
                            <option value="MUST">必装</option>
                          </select>
                        </td>
                        <td className="p-1.5">
                          <select
                            value={
                              it.orientations.length === 6
                                ? 'ALL6'
                                : it.orientations.length === 1 && it.orientations[0] === 'xyz'
                                ? 'FIXED'
                                : 'FLAT2'
                            }
                            onChange={(e) => {
                              const v = e.target.value;
                              const next: Orientation[] =
                                v === 'ALL6'
                                  ? [...ALL_ORIENTATIONS]
                                  : v === 'FIXED'
                                  ? ['xyz']
                                  : ['xyz', 'yxz'];
                              updateItem(idx, { orientations: next });
                            }}
                            className="px-1.5 py-1 rounded border border-slate-300 bg-white"
                          >
                            <option value="FLAT2">平放2向 (xyz|yxz)</option>
                            <option value="ALL6">全向6姿 (xyz..zyx)</option>
                            <option value="FIXED">固定 (xyz)</option>
                          </select>
                        </td>
                        <td className="p-1.5">
                          <input
                            value={it.groupCode || ''}
                            onChange={(e) => updateItem(idx, { groupCode: e.target.value })}
                            placeholder="组号"
                            className="w-14 px-1.5 py-1 rounded border border-slate-300"
                          />
                        </td>
                        <td className="p-1.5">
                          <button
                            onClick={() => {
                              const next = (editing.items ?? []).filter((_, i) => i !== idx);
                              setEditing({ ...editing, items: next });
                            }}
                            className="p-1 rounded hover:bg-red-100 text-red-600 cursor-pointer"
                            title="删除此行"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        )}
      </section>
    </div>
  );
}
