import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  CheckCircle2,
  Download,
  FileSpreadsheet,
  GitMerge,
  Loader2,
  RefreshCw,
  Search,
  Upload,
  X,
} from 'lucide-react';
import type { ImportMode, ImportParseResult, OrderItem } from '../types';
import { downloadCargoCsvTemplate } from '../utils/csvTemplate';
import { reconcileImportWithExisting } from '../utils/importParser';
import { ImportWorkerClient } from '../utils/importWorkerClient';

type WizardStep = 1 | 2 | 3;
type RowFilter = 'ALL' | 'ERROR' | 'WARNING' | 'CLEAN';

export interface CargoImportDialogProps {
  open: boolean;
  existingItems: OrderItem[];
  onClose: () => void;
  onConfirm: (finalItems: OrderItem[], meta: { mode: ImportMode; importedRows: number; mergedCount: number }) => void;
}

const STEP_LABELS: { step: WizardStep; title: string }[] = [
  { step: 1, title: '1. 选择文件' },
  { step: 2, title: '2. 解析与检查' },
  { step: 3, title: '3. 确认导入' },
];

/**
 * §7.5 三步式 Excel / RFC 4180 CSV 批量导入向导弹窗：
 * - 第 1 步：拖拽/点击选择文件 + 下载标准模板 + Web Worker 异步解析
 * - 第 2 步：总行/有效行/警告行/错误行统计、筛选、原始行号定位、列级错误展示、同码合并检测与追加/替换模式切换
 * - 第 3 步：导入汇总与「替换现有货物」强制二次确认
 */
export function CargoImportDialog({ open, existingItems, onClose, onConfirm }: CargoImportDialogProps) {
  const workerRef = useRef<ImportWorkerClient | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const rowElRefs = useRef<Map<number, HTMLTableRowElement>>(new Map());

  const [step, setStep] = useState<WizardStep>(1);
  const [dragging, setDragging] = useState(false);
  const [parsing, setParsing] = useState(false);
  const [parseError, setParseError] = useState<string | null>(null);
  const [baseResult, setBaseResult] = useState<ImportParseResult | null>(null);
  const [importMode, setImportMode] = useState<ImportMode>('APPEND');
  const [rowFilter, setRowFilter] = useState<RowFilter>('ALL');
  const [jumpRowInput, setJumpRowInput] = useState('');
  const [highlightedRow, setHighlightedRow] = useState<number | null>(null);
  const [replaceConfirmed, setReplaceConfirmed] = useState(false);

  // 初始化与释放专用 Web Worker
  useEffect(() => {
    if (!open) return;
    workerRef.current = new ImportWorkerClient();
    return () => {
      workerRef.current?.dispose();
      workerRef.current = null;
    };
  }, [open]);

  // 关闭时重置状态
  useEffect(() => {
    if (!open) {
      setStep(1);
      setDragging(false);
      setParsing(false);
      setParseError(null);
      setBaseResult(null);
      setImportMode('APPEND');
      setRowFilter('ALL');
      setJumpRowInput('');
      setHighlightedRow(null);
      setReplaceConfirmed(false);
    }
  }, [open]);

  useEffect(() => {
    setReplaceConfirmed(false);
  }, [importMode, baseResult]);

  const reconciled = useMemo(() => {
    if (!baseResult) return null;
    return reconcileImportWithExisting(baseResult, existingItems, importMode);
  }, [baseResult, existingItems, importMode]);

  const preview = reconciled?.preview ?? null;
  const finalItems = reconciled?.finalItems ?? [];

  const cleanRowsCount = useMemo(() => {
    if (!preview) return 0;
    return preview.rows.filter((r) => r.status === 'VALID').length;
  }, [preview]);

  const filteredRows = useMemo(() => {
    if (!preview) return [];
    if (rowFilter === 'ERROR') return preview.rows.filter((r) => r.status === 'ERROR');
    if (rowFilter === 'WARNING') return preview.rows.filter((r) => r.status === 'WARNING');
    if (rowFilter === 'CLEAN') return preview.rows.filter((r) => r.status === 'VALID');
    return preview.rows;
  }, [preview, rowFilter]);

  const handleSelectFile = async (file: File) => {
    setParseError(null);
    setParsing(true);
    try {
      const client = workerRef.current ?? new ImportWorkerClient();
      workerRef.current = client;
      const res = await client.parseFile(file);
      setBaseResult(res);
      setRowFilter(res.errorRows > 0 ? 'ERROR' : 'ALL');
      setJumpRowInput('');
      setHighlightedRow(null);
      setStep(2);
    } catch (e) {
      setParseError(e instanceof Error ? e.message : '文件解析失败');
    } finally {
      setParsing(false);
    }
  };

  const handleJumpToRow = () => {
    if (!preview) return;
    const target = Number(jumpRowInput.trim());
    if (!Number.isInteger(target) || target <= 0) return;
    const exists = preview.rows.some((r) => r.rowNumber === target);
    if (!exists) {
      setParseError(`未找到原始第 ${target} 行数据`);
      window.setTimeout(() => setParseError(null), 2500);
      return;
    }
    setRowFilter('ALL');
    setHighlightedRow(target);
    window.setTimeout(() => {
      const el = rowElRefs.current.get(target);
      el?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }, 40);
  };

  const handleResetToStep1 = () => {
    setBaseResult(null);
    setParseError(null);
    setStep(1);
    setRowFilter('ALL');
    setHighlightedRow(null);
    setReplaceConfirmed(false);
  };

  if (!open) return null;

  const canProceedToConfirm = Boolean(
    preview && !preview.fatalError && preview.errorRows === 0 && preview.totalRows > 0 && finalItems.length > 0,
  );
  const needsReplaceConfirm = importMode === 'REPLACE' && existingItems.length > 0;
  const canFinalSubmit = canProceedToConfirm && (!needsReplaceConfirm || replaceConfirmed);
  const existingTotalQty = existingItems.reduce((acc, it) => acc + (it.quantity || 0), 0);
  const finalTotalQty = finalItems.reduce((acc, it) => acc + (it.quantity || 0), 0);

  return (
    <div className="fixed inset-0 z-50 bg-black/55 flex items-center justify-center p-4">
      <div className="ind-panel border rounded-lg shadow-2xl w-full max-w-5xl max-h-[90vh] flex flex-col overflow-hidden">
        {/* 顶栏与三步指示器 */}
        <div className="px-5 py-3.5 border-b ind-border flex items-center justify-between gap-4 shrink-0">
          <div className="flex items-center gap-2.5">
            <FileSpreadsheet className="w-5 h-5 text-[#1677ff]" />
            <div>
              <h3 className="text-base font-semibold">批量导入订单货物（Excel / CSV）</h3>
              <p className="text-[11px] ind-text-secondary">
                后台 Web Worker 异步解析 · 支持 RFC 4180 引号/逗号转义、原始行号定位与同码规格校验
              </p>
            </div>
          </div>
          <button
            onClick={onClose}
            className="p-1.5 rounded hover:bg-slate-500/15 ind-text-secondary cursor-pointer"
            aria-label="关闭导入弹窗"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* 步骤条 */}
        <div className="px-5 py-2.5 ind-subtle border-b ind-border flex items-center gap-3 text-xs shrink-0">
          {STEP_LABELS.map((s, idx) => {
            const active = step === s.step;
            const done = step > s.step;
            return (
              <div key={s.step} className="flex items-center gap-2">
                <span
                  className={`px-2.5 py-1 rounded-full font-medium ${
                    active
                      ? 'bg-[#1677ff] text-white'
                      : done
                        ? 'bg-emerald-500/15 text-[#16803d] dark:text-[#52c41a]'
                        : 'bg-slate-500/10 ind-text-secondary'
                  }`}
                >
                  {s.title}
                </span>
                {idx < STEP_LABELS.length - 1 && <span className="ind-text-secondary">→</span>}
              </div>
            );
          })}
          {preview && (
            <span className="ml-auto text-[11px] ind-text-secondary font-mono truncate max-w-xs">
              {preview.fileName}
              {preview.sheetName ? ` · Sheet: ${preview.sheetName}` : ''}
            </span>
          )}
        </div>

        {/* 主体内容区 */}
        <div className="flex-1 min-h-0 overflow-y-auto p-5 space-y-4">
          {parseError && (
            <div className="p-3 rounded-md border border-red-500/40 bg-red-500/10 text-[#cf1322] dark:text-[#ff7875] text-xs flex items-center gap-2">
              <AlertCircle className="w-4 h-4 shrink-0" />
              <span>{parseError}</span>
            </div>
          )}

          {/* ==================== 第 1 步：选择文件 ==================== */}
          {step === 1 && (
            <div className="space-y-4">
              <div
                onDragOver={(e) => {
                  e.preventDefault();
                  setDragging(true);
                }}
                onDragLeave={() => setDragging(false)}
                onDrop={(e) => {
                  e.preventDefault();
                  setDragging(false);
                  const f = e.dataTransfer.files?.[0];
                  if (f) void handleSelectFile(f);
                }}
                onClick={() => !parsing && fileInputRef.current?.click()}
                className={`rounded-lg border-2 border-dashed p-10 text-center transition cursor-pointer ${
                  dragging
                    ? 'border-[#1677ff] bg-blue-500/10'
                    : 'ind-border ind-subtle hover:border-[#1677ff]'
                }`}
              >
                <input
                  ref={fileInputRef}
                  type="file"
                  accept=".csv,.xlsx,.xls,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
                  className="hidden"
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    if (f) void handleSelectFile(f);
                    e.target.value = '';
                  }}
                />
                {parsing ? (
                  <div className="flex flex-col items-center gap-2.5">
                    <Loader2 className="w-9 h-9 text-[#1677ff] animate-spin" />
                    <div className="text-sm font-medium">正在后台 Web Worker 中解析并校验表格数据...</div>
                    <div className="text-xs ind-text-secondary">大文件解析不会阻塞界面交互</div>
                  </div>
                ) : (
                  <div className="flex flex-col items-center gap-2.5">
                    <div className="w-12 h-12 rounded-full bg-blue-500/10 text-[#1677ff] flex items-center justify-center">
                      <Upload className="w-6 h-6" />
                    </div>
                    <div className="text-sm font-semibold">点击选择文件或拖动文件到此区域</div>
                    <div className="text-xs ind-text-secondary">
                      支持 `.xlsx`、`.xls`、`.csv`（单文件最大 10 MB，最多 10,000 行）
                    </div>
                  </div>
                )}
              </div>

              <div className="flex flex-wrap items-center justify-between gap-3 p-3.5 rounded-md border ind-border ind-subtle text-xs">
                <div className="space-y-1">
                  <div className="font-medium">标准导入模板与列名说明</div>
                  <div className="ind-text-secondary">
                    必填列：`code / 货物编码`、`lengthMm / 长度(mm)`、`widthMm / 宽度(mm)`、`heightMm / 高度(mm)`、`quantity / 数量`。
                    可选列：名称、单重(kg)、最大承压(kg)、单件价值、允许朝向（`|` 分隔）、层级（ANY/BOTTOM/TOP）、优先级（MUST/NORMAL）、分组编码、卸货顺序。
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => downloadCargoCsvTemplate()}
                  className="h-8 px-3 rounded border ind-border ind-panel hover:border-[#1677ff] text-xs font-medium flex items-center gap-1.5 shrink-0 cursor-pointer"
                >
                  <Download className="w-3.5 h-3.5" /> 下载标准 CSV 模板
                </button>
              </div>
            </div>
          )}

          {/* ==================== 第 2 步：解析与检查 ==================== */}
          {step === 2 && preview && (
            <div className="space-y-4">
              {/* 统计 4 卡片（§7.5） */}
              <div className="grid grid-cols-2 md:grid-cols-4 gap-3 tabular-nums">
                <div className="p-3 rounded-md border ind-border ind-subtle">
                  <div className="text-xs ind-text-secondary">总行数</div>
                  <div className="text-xl font-semibold mt-0.5">{preview.totalRows}</div>
                </div>
                <div className="p-3 rounded-md border border-emerald-500/30 bg-emerald-500/10">
                  <div className="text-xs text-[#16803d] dark:text-[#52c41a]">有效行（可导入）</div>
                  <div className="text-xl font-semibold mt-0.5 text-[#16803d] dark:text-[#52c41a]">
                    {preview.validRows}
                  </div>
                </div>
                <div className="p-3 rounded-md border border-amber-500/30 bg-amber-500/10">
                  <div className="text-xs text-[#ad6800] dark:text-[#faad14]">警告行</div>
                  <div className="text-xl font-semibold mt-0.5 text-[#ad6800] dark:text-[#faad14]">
                    {preview.warningRows}
                  </div>
                </div>
                <div className="p-3 rounded-md border border-red-500/30 bg-red-500/10">
                  <div className="text-xs text-[#cf1322] dark:text-[#ff7875]">错误行（阻断导入）</div>
                  <div className="text-xl font-semibold mt-0.5 text-[#cf1322] dark:text-[#ff7875]">
                    {preview.errorRows}
                  </div>
                </div>
              </div>

              {/* 致命文件级错误提示 */}
              {preview.fatalError && (
                <div className="p-3.5 rounded-md border border-red-500/40 bg-red-500/10 text-[#cf1322] dark:text-[#ff7875] text-xs flex items-start gap-2">
                  <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                  <div>
                    <div className="font-semibold">文件结构校验失败（{preview.issues[0]?.code}）</div>
                    <div className="mt-0.5">{preview.fatalError}</div>
                  </div>
                </div>
              )}

              {/* 导入方式选择 + 同码合并汇总 */}
              {!preview.fatalError && (
                <div className="flex flex-wrap items-center justify-between gap-3 p-3 rounded-md border ind-border ind-subtle text-xs">
                  <div className="flex flex-wrap items-center gap-4">
                    <span className="font-semibold">导入方式：</span>
                    <label className="flex items-center gap-1.5 cursor-pointer">
                      <input
                        type="radio"
                        name="importMode"
                        checked={importMode === 'APPEND'}
                        onChange={() => setImportMode('APPEND')}
                      />
                      <span>追加到现有货物（同编码规格一致自动合并数量，规格不同报错）</span>
                    </label>
                    <label className="flex items-center gap-1.5 cursor-pointer">
                      <input
                        type="radio"
                        name="importMode"
                        checked={importMode === 'REPLACE'}
                        onChange={() => setImportMode('REPLACE')}
                      />
                      <span className="text-[#cf1322] dark:text-[#ff7875] font-medium">
                        替换现有货物（需下一步二次确认）
                      </span>
                    </label>
                  </div>
                </div>
              )}

              {/* 同码合并提示条 */}
              {preview.merges.length > 0 && (
                <div className="p-3 rounded-md border border-amber-500/35 bg-amber-500/10 text-xs space-y-1">
                  <div className="font-semibold text-[#ad6800] dark:text-[#faad14] flex items-center gap-1.5">
                    <GitMerge className="w-4 h-4" />
                    检测到 {preview.merges.length} 组同编码完全同规格货物，导入后将自动合并数量：
                  </div>
                  <div className="flex flex-wrap gap-2 pt-0.5">
                    {preview.merges.map((m) => (
                      <span
                        key={m.code}
                        className="px-2 py-0.5 rounded bg-amber-500/15 text-[#ad6800] dark:text-[#faad14] font-mono"
                      >
                        {m.code}：行 [{m.sourceRows.join(', ')}]
                        {m.includesExisting ? ' + 订单已有' : ''} → 共 {m.mergedQuantity} 件
                      </span>
                    ))}
                  </div>
                </div>
              )}

              {/* 筛选栏 + 原始行号定位 */}
              {!preview.fatalError && (
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                  <div className="flex flex-wrap items-center gap-1.5">
                    {(
                      [
                        ['ALL', `全部 (${preview.totalRows})`],
                        ['ERROR', `仅看错误行 (${preview.errorRows})`],
                        ['WARNING', `仅看警告行 (${preview.warningRows})`],
                        ['CLEAN', `仅看无告警行 (${cleanRowsCount})`],
                      ] as [RowFilter, string][]
                    ).map(([k, label]) => (
                      <button
                        key={k}
                        type="button"
                        onClick={() => setRowFilter(k)}
                        className={`h-7 px-2.5 rounded border cursor-pointer transition ${
                          rowFilter === k
                            ? 'border-[#1677ff] bg-[var(--color-selected-bg)] text-[#1677ff] font-medium'
                            : 'ind-border ind-subtle hover:border-[#1677ff]/60'
                        }`}
                      >
                        {label}
                      </button>
                    ))}
                  </div>

                  <div className="flex items-center gap-1.5">
                    <div className="relative">
                      <Search className="w-3.5 h-3.5 absolute left-2 top-1/2 -translate-y-1/2 ind-text-secondary" />
                      <input
                        type="number"
                        min={2}
                        placeholder="定位原始行号..."
                        value={jumpRowInput}
                        onChange={(e) => setJumpRowInput(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') handleJumpToRow();
                        }}
                        className="h-7 w-36 pl-7 pr-2 rounded border ind-border ind-panel text-xs tabular-nums"
                      />
                    </div>
                    <button
                      type="button"
                      onClick={handleJumpToRow}
                      className="h-7 px-2.5 rounded border ind-border ind-panel hover:border-[#1677ff] cursor-pointer"
                    >
                      定位
                    </button>
                  </div>
                </div>
              )}

              {/* 逐行预览与列级错误表格 */}
              {!preview.fatalError && (
                <div className="border ind-border rounded-md overflow-hidden">
                  <div className="max-h-[340px] overflow-auto">
                    <table className="w-full text-xs text-left border-collapse tabular-nums">
                      <thead className="ind-subtle ind-text-secondary border-b ind-border sticky top-0 z-10">
                        <tr>
                          <th className="px-2.5 py-2 font-medium whitespace-nowrap">原始行号</th>
                          <th className="px-2.5 py-2 font-medium whitespace-nowrap">状态</th>
                          <th className="px-2.5 py-2 font-medium">编码 / 名称</th>
                          <th className="px-2.5 py-2 font-medium whitespace-nowrap">尺寸 (mm)</th>
                          <th className="px-2.5 py-2 font-medium text-right whitespace-nowrap">数量</th>
                          <th className="px-2.5 py-2 font-medium text-right whitespace-nowrap">重 / 承压 (kg)</th>
                          <th className="px-2.5 py-2 font-medium whitespace-nowrap">层级 / 优先级 / 朝向</th>
                          <th className="px-2.5 py-2 font-medium">列级检查明细</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y ind-border">
                        {filteredRows.length === 0 ? (
                          <tr>
                            <td colSpan={8} className="px-4 py-8 text-center ind-text-secondary">
                              当前筛选条件下没有数据行
                            </td>
                          </tr>
                        ) : (
                          filteredRows.map((row) => {
                            const isErr = row.status === 'ERROR';
                            const isWarn = row.status === 'WARNING';
                            const isHl = highlightedRow === row.rowNumber;
                            return (
                              <tr
                                key={row.rowNumber}
                                ref={(el) => {
                                  if (el) rowElRefs.current.set(row.rowNumber, el);
                                  else rowElRefs.current.delete(row.rowNumber);
                                }}
                                className={`${
                                  isErr
                                    ? 'bg-red-500/10'
                                    : isWarn
                                      ? 'bg-amber-500/5'
                                      : 'hover:bg-blue-500/5'
                                } ${isHl ? 'ring-2 ring-inset ring-[#1677ff]' : ''}`}
                              >
                                <td className="px-2.5 py-2 font-mono font-semibold whitespace-nowrap">
                                  第 {row.rowNumber} 行
                                </td>
                                <td className="px-2.5 py-2 whitespace-nowrap">
                                  {isErr ? (
                                    <span className="inline-flex items-center gap-1 text-[#cf1322] dark:text-[#ff7875] font-medium">
                                      <AlertCircle className="w-3.5 h-3.5" /> 错误
                                    </span>
                                  ) : isWarn ? (
                                    <span className="inline-flex items-center gap-1 text-[#ad6800] dark:text-[#faad14] font-medium">
                                      <AlertTriangle className="w-3.5 h-3.5" /> 警告
                                    </span>
                                  ) : (
                                    <span className="inline-flex items-center gap-1 text-[#16803d] dark:text-[#52c41a] font-medium">
                                      <CheckCircle2 className="w-3.5 h-3.5" /> 有效
                                    </span>
                                  )}
                                </td>
                                <td className="px-2.5 py-2">
                                  <div className="font-mono font-medium">{row.raw.code || '-'}</div>
                                  <div className="text-[11px] ind-text-secondary truncate max-w-[140px]">
                                    {row.item?.name ?? (row.raw.name || '-')}
                                  </div>
                                </td>
                                <td className="px-2.5 py-2 whitespace-nowrap">
                                  {row.raw.lengthMm || '-'} × {row.raw.widthMm || '-'} × {row.raw.heightMm || '-'}
                                </td>
                                <td className="px-2.5 py-2 text-right font-medium">{row.raw.quantity || '-'}</td>
                                <td className="px-2.5 py-2 text-right whitespace-nowrap">
                                  {row.raw.weightKg === '' ? '未知' : row.raw.weightKg} /{' '}
                                  {row.raw.maxLoadKg === '' ? '不限' : row.raw.maxLoadKg}
                                </td>
                                <td className="px-2.5 py-2 whitespace-nowrap">
                                  <span>{row.item?.levelTag ?? (row.raw.levelTag || 'ANY')}</span>
                                  <span className="mx-1 ind-text-secondary">·</span>
                                  <span>{row.item?.priority ?? (row.raw.priority || 'NORMAL')}</span>
                                  <div className="text-[11px] ind-text-secondary font-mono">
                                    {row.item ? row.item.orientations.join('|') : row.raw.orientations || '-'}
                                  </div>
                                </td>
                                <td className="px-2.5 py-2">
                                  {row.issues.length === 0 ? (
                                    <span className="text-[#16803d] dark:text-[#52c41a]">校验通过</span>
                                  ) : (
                                    <ul className="space-y-1">
                                      {row.issues.map((iss, i) => (
                                        <li
                                          key={i}
                                          className={
                                            iss.severity === 'ERROR'
                                              ? 'text-[#cf1322] dark:text-[#ff7875]'
                                              : 'text-[#ad6800] dark:text-[#faad14]'
                                          }
                                        >
                                          <span className="font-mono font-semibold">
                                            [{iss.column}列 · {iss.code}]
                                          </span>{' '}
                                          {iss.message}
                                        </li>
                                      ))}
                                    </ul>
                                  )}
                                </td>
                              </tr>
                            );
                          })
                        )}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}
            </div>
          )}

          {/* ==================== 第 3 步：确认导入（含替换二次确认） ==================== */}
          {step === 3 && preview && (
            <div className="space-y-4 text-sm">
              <div className="grid grid-cols-1 md:grid-cols-3 gap-3 tabular-nums">
                <div className="p-3.5 rounded-md border ind-border ind-subtle">
                  <div className="text-xs ind-text-secondary">导入方式</div>
                  <div className="text-base font-semibold mt-1">
                    {importMode === 'APPEND' ? '追加到现有货物' : '替换现有货物'}
                  </div>
                  <div className="text-xs ind-text-secondary mt-0.5">
                    本次文件有效行 {preview.validRows} 行（合并后 {preview.items.length} 种 SKU）
                  </div>
                </div>
                <div className="p-3.5 rounded-md border ind-border ind-subtle">
                  <div className="text-xs ind-text-secondary">导入后订单货物总数</div>
                  <div className="text-base font-semibold mt-1 text-[#1677ff]">
                    {finalItems.length} 种 / {finalTotalQty} 件
                  </div>
                  <div className="text-xs ind-text-secondary mt-0.5">
                    当前订单原有：{existingItems.length} 种 / {existingTotalQty} 件
                  </div>
                </div>
                <div className="p-3.5 rounded-md border ind-border ind-subtle">
                  <div className="text-xs ind-text-secondary">合并与告警汇总</div>
                  <div className="text-base font-semibold mt-1">
                    自动合并 {preview.merges.length} 组 · 警告 {preview.warningRows} 行
                  </div>
                  <div className="text-xs ind-text-secondary mt-0.5">错误行 0 行（满足提交门禁）</div>
                </div>
              </div>

              {preview.merges.length > 0 && (
                <div className="p-3.5 rounded-md border ind-border ind-subtle space-y-2 text-xs">
                  <div className="font-semibold flex items-center gap-1.5">
                    <GitMerge className="w-4 h-4 text-[#1677ff]" /> 同编码数量合并清单
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5 tabular-nums">
                    {preview.merges.map((m) => (
                      <div key={m.code} className="px-2.5 py-1.5 rounded border ind-border ind-panel flex justify-between">
                        <span className="font-mono font-medium">{m.code}</span>
                        <span className="ind-text-secondary">
                          行 [{m.sourceRows.join(', ')}]
                          {m.includesExisting ? ' + 原订单' : ''} →{' '}
                          <strong className="text-[var(--color-text-primary)]">{m.mergedQuantity} 件</strong>
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {preview.warningRows > 0 && (
                <div className="p-3 rounded-md border border-amber-500/35 bg-amber-500/10 text-amber-800 dark:text-amber-200 text-xs flex items-start gap-2">
                  <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                  <span>
                    本次导入包含 {preview.warningRows} 行非阻塞警告（如未填写重量或自动合并同规格项），导入后请点击「保存订单」落库。
                  </span>
                </div>
              )}

              {/* §7.5 替换现有货物必须二次确认 */}
              {needsReplaceConfirm && (
                <div className="p-4 rounded-md border-2 border-red-500/50 bg-red-500/10 space-y-2.5">
                  <div className="text-sm font-semibold text-[#cf1322] dark:text-[#ff7875] flex items-center gap-2">
                    <AlertTriangle className="w-4 h-4 shrink-0" />
                    高风险操作二次确认：替换现有货物
                  </div>
                  <div className="text-xs text-[#cf1322] dark:text-[#ff7875]">
                    选择「替换现有货物」将清空当前订单编辑区中已有的 {existingItems.length} 种（共 {existingTotalQty}{' '}
                    件）货物，并替换为本次导入的 {finalItems.length} 种（共 {finalTotalQty} 件）货物。
                  </div>
                  <label className="flex items-center gap-2 text-xs font-medium cursor-pointer pt-1">
                    <input
                      type="checkbox"
                      checked={replaceConfirmed}
                      onChange={(e) => setReplaceConfirmed(e.target.checked)}
                      className="cursor-pointer"
                    />
                    <span>
                      我已确认：使用本次导入的 {finalItems.length} 种货物覆盖替换现有 {existingItems.length} 种货物
                    </span>
                  </label>
                </div>
              )}
            </div>
          )}
        </div>

        {/* 底部操作栏 */}
        <div className="px-5 py-3 border-t ind-border ind-subtle flex items-center justify-between gap-2 shrink-0">
          <div className="flex items-center gap-2">
            {step === 2 && (
              <button
                type="button"
                onClick={handleResetToStep1}
                className="h-9 px-3.5 rounded-md border ind-border ind-panel hover:border-[#1677ff] text-xs font-medium flex items-center gap-1.5 cursor-pointer"
              >
                <RefreshCw className="w-3.5 h-3.5" /> 重新选择文件
              </button>
            )}
            {step === 3 && (
              <button
                type="button"
                onClick={() => setStep(2)}
                className="h-9 px-3.5 rounded-md border ind-border ind-panel hover:border-[#1677ff] text-xs font-medium flex items-center gap-1.5 cursor-pointer"
              >
                <ArrowLeft className="w-3.5 h-3.5" /> 返回检查
              </button>
            )}
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              className="h-9 px-4 rounded-md border ind-border ind-panel text-xs font-medium cursor-pointer"
            >
              取消
            </button>

            {step === 2 && (
              <button
                type="button"
                disabled={!canProceedToConfirm}
                onClick={() => setStep(3)}
                title={
                  canProceedToConfirm
                    ? '进入最终确认'
                    : preview && preview.errorRows > 0
                      ? `存在 ${preview.errorRows} 行错误，请修正文件或调整导入模式后再继续`
                      : '没有可导入的有效数据'
                }
                className="h-9 px-4 rounded-md bg-[#1677ff] hover:bg-[#4096ff] disabled:opacity-40 text-white text-xs font-medium flex items-center gap-1.5 cursor-pointer"
              >
                下一步：确认导入 <ArrowRight className="w-3.5 h-3.5" />
              </button>
            )}

            {step === 3 && (
              <button
                type="button"
                disabled={!canFinalSubmit}
                onClick={() => {
                  if (!preview || !canFinalSubmit) return;
                  onConfirm(finalItems, {
                    mode: importMode,
                    importedRows: preview.validRows,
                    mergedCount: preview.merges.length,
                  });
                  onClose();
                }}
                className={`h-9 px-4 rounded-md text-white text-xs font-medium flex items-center gap-1.5 disabled:opacity-40 cursor-pointer ${
                  needsReplaceConfirm ? 'bg-[#cf1322] hover:bg-red-700' : 'bg-[#1677ff] hover:bg-[#4096ff]'
                }`}
              >
                <CheckCircle2 className="w-3.5 h-3.5" />
                {needsReplaceConfirm ? '确认替换并导入' : '确认导入'}
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
