import { useEffect, useState } from 'react';
import {
  Activity,
  CheckCircle2,
  DatabaseBackup,
  History,
  RefreshCw,
  Server,
  ShieldAlert,
} from 'lucide-react';
import { api } from '../api/client';
import type { AuditLog, BackupRecord } from '../types';

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function SystemView() {
  const [health, setHealth] = useState<{ status: string; dbOk: boolean; time: string } | null>(null);
  const [version, setVersion] = useState<{
    appVersion: string;
    algorithmVersion: string;
    schemaVersion: string;
  } | null>(null);
  const [backups, setBackups] = useState<BackupRecord[]>([]);
  const [logs, setLogs] = useState<AuditLog[]>([]);
  const [backingUp, setBackingUp] = useState(false);
  const [msg, setMsg] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  const loadAll = async () => {
    try {
      const [h, v, b, l] = await Promise.all([
        api.health(),
        api.version(),
        api.listBackups(),
        api.listAuditLogs(),
      ]);
      setHealth(h);
      setVersion(v);
      setBackups(b);
      setLogs(l);
    } catch (e: unknown) {
      setMsg({ type: 'err', text: e instanceof Error ? e.message : '加载系统信息失败' });
    }
  };

  useEffect(() => {
    void loadAll();
  }, []);

  const handleBackup = async () => {
    setBackingUp(true);
    setMsg(null);
    try {
      const rec = await api.createBackup();
      setMsg({
        type: 'ok',
        text: `在线热备份成功：${rec.filePath}（${formatBytes(rec.sizeBytes)}，完整性校验 ${
          rec.integrityOk ? '通过' : '异常'
        }）`,
      });
      await loadAll();
    } catch (e: unknown) {
      setMsg({ type: 'err', text: e instanceof Error ? e.message : '热备份失败' });
    } finally {
      setBackingUp(false);
    }
  };

  return (
    <div className="h-full overflow-y-auto p-5 bg-[var(--color-page-bg)] text-[var(--color-text-primary)] space-y-5">
      <div className="max-w-6xl mx-auto space-y-5">
        <div className="flex items-center justify-between">
          <div>
            <h2 className="text-lg font-semibold">系统状态、在线热备份与审计日志</h2>
            <p className="text-xs ind-text-secondary">
              SQLite WAL 读写分离架构 · VACUUM INTO 在线热备 + PRAGMA integrity_check 完整性校验
            </p>
          </div>
          <button
            onClick={() => void loadAll()}
            className="px-3 py-1.5 rounded border ind-border ind-panel hover:border-[#1677ff] text-xs font-medium flex items-center gap-1.5 cursor-pointer transition"
          >
            <RefreshCw className="w-3.5 h-3.5" /> 刷新
          </button>
        </div>

        {msg && (
          <div
            className={`p-3 rounded-lg border text-xs flex items-center gap-2 ${
              msg.type === 'ok'
                ? 'bg-emerald-500/15 border-emerald-500/30 text-[#16803d] dark:text-[#52c41a]'
                : 'bg-red-500/15 border-red-500/30 text-[#cf1322] dark:text-[#ff7875]'
            }`}
          >
            {msg.type === 'ok' ? <CheckCircle2 className="w-4 h-4 shrink-0" /> : <ShieldAlert className="w-4 h-4 shrink-0" />}
            {msg.text}
          </div>
        )}

        {/* 状态与版本卡片 */}
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <div className="ind-panel rounded-lg border p-4 shadow-xs space-y-2">
            <div className="flex items-center gap-2 text-sm font-semibold">
              <Activity className="w-4 h-4 text-[#16803d] dark:text-[#52c41a]" /> 服务健康状态
            </div>
            {health ? (
              <div className="grid grid-cols-2 gap-2 text-xs ind-text-secondary">
                <div>
                  服务状态：
                  <span className="font-semibold text-[#16803d] dark:text-[#52c41a]">{health.status}</span>
                </div>
                <div>
                  数据库连通：
                  <span
                    className={
                      health.dbOk
                        ? 'font-semibold text-[#16803d] dark:text-[#52c41a]'
                        : 'font-semibold text-[#cf1322] dark:text-[#ff7875]'
                    }
                  >
                    {health.dbOk ? '正常 (WAL)' : '异常'}
                  </span>
                </div>
                <div className="col-span-2">服务器时间：{health.time}</div>
              </div>
            ) : (
              <div className="text-xs ind-text-secondary">加载中...</div>
            )}
          </div>

          <div className="ind-panel rounded-lg border p-4 shadow-xs space-y-2">
            <div className="flex items-center gap-2 text-sm font-semibold">
              <Server className="w-4 h-4 text-[#1677ff] dark:text-[#69b1ff]" /> 版本与协议信息
            </div>
            {version ? (
              <div className="grid grid-cols-3 gap-2 text-xs ind-text-secondary">
                <div>
                  应用版本：
                  <span className="font-mono font-semibold text-[var(--color-text-primary)]">{version.appVersion}</span>
                </div>
                <div>
                  算法版本：
                  <span className="font-mono font-semibold text-[var(--color-text-primary)]">
                    {version.algorithmVersion}
                  </span>
                </div>
                <div>
                  Schema：
                  <span className="font-mono font-semibold text-[var(--color-text-primary)]">
                    {version.schemaVersion}
                  </span>
                </div>
              </div>
            ) : (
              <div className="text-xs ind-text-secondary">加载中...</div>
            )}
          </div>
        </div>

        {/* 在线热备份 */}
        <div className="ind-panel rounded-lg border shadow-xs overflow-hidden">
          <div className="p-4 border-b ind-border flex items-center justify-between">
            <div className="flex items-center gap-2 text-sm font-semibold">
              <DatabaseBackup className="w-4 h-4 text-[#1677ff] dark:text-[#69b1ff]" /> 数据库在线热备份 ({backups.length})
            </div>
            <button
              onClick={() => void handleBackup()}
              disabled={backingUp}
              className="px-3 py-1.5 rounded bg-[#1677ff] hover:bg-[#4096ff] disabled:opacity-50 text-white text-xs font-medium flex items-center gap-1.5 cursor-pointer transition"
            >
              <DatabaseBackup className="w-3.5 h-3.5" /> {backingUp ? '备份中...' : '立即执行热备份'}
            </button>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-xs text-left border-collapse tabular-nums">
              <thead className="ind-subtle ind-text-secondary border-b ind-border">
                <tr>
                  <th className="px-3 py-2 font-medium">ID</th>
                  <th className="px-3 py-2 font-medium">备份文件路径</th>
                  <th className="px-3 py-2 font-medium">文件大小</th>
                  <th className="px-3 py-2 font-medium">完整性校验</th>
                  <th className="px-3 py-2 font-medium">触发方式</th>
                  <th className="px-3 py-2 font-medium">创建时间</th>
                </tr>
              </thead>
              <tbody className="divide-y ind-border">
                {backups.map((b) => (
                  <tr key={b.id} className="hover:bg-blue-500/5 transition">
                    <td className="px-3 py-2 font-mono">{b.id}</td>
                    <td className="px-3 py-2 font-mono">{b.filePath}</td>
                    <td className="px-3 py-2">{formatBytes(b.sizeBytes)}</td>
                    <td className="px-3 py-2">
                      <span
                        className={`px-1.5 py-0.5 rounded text-[11px] font-medium ${
                          b.integrityOk
                            ? 'bg-emerald-500/15 text-[#16803d] dark:text-[#52c41a]'
                            : 'bg-red-500/15 text-[#cf1322] dark:text-[#ff7875]'
                        }`}
                      >
                        {b.integrityOk ? 'PASS' : 'FAIL'}
                      </span>
                    </td>
                    <td className="px-3 py-2">{b.triggerType}</td>
                    <td className="px-3 py-2 ind-text-secondary">{b.createdAt}</td>
                  </tr>
                ))}
                {backups.length === 0 && (
                  <tr>
                    <td colSpan={6} className="px-3 py-6 text-center ind-text-secondary">
                      暂无备份记录，点击右上角「立即执行热备份」创建快照
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>

        {/* 审计日志 */}
        <div className="ind-panel rounded-lg border shadow-xs overflow-hidden">
          <div className="p-4 border-b ind-border flex items-center gap-2 text-sm font-semibold">
            <History className="w-4 h-4 ind-text-secondary" /> 审计日志（最近 {logs.length} 条）
          </div>
          <div className="overflow-x-auto max-h-96 overflow-y-auto">
            <table className="w-full text-xs text-left border-collapse tabular-nums">
              <thead className="ind-subtle ind-text-secondary border-b ind-border sticky top-0">
                <tr>
                  <th className="px-3 py-2 font-medium">时间</th>
                  <th className="px-3 py-2 font-medium">操作</th>
                  <th className="px-3 py-2 font-medium">实体类型</th>
                  <th className="px-3 py-2 font-medium">实体 ID</th>
                  <th className="px-3 py-2 font-medium">详情</th>
                </tr>
              </thead>
              <tbody className="divide-y ind-border">
                {logs.map((l) => (
                  <tr key={l.id} className="hover:bg-blue-500/5 transition">
                    <td className="px-3 py-2 ind-text-secondary whitespace-nowrap">{l.createdAt}</td>
                    <td className="px-3 py-2 font-mono font-medium">{l.action}</td>
                    <td className="px-3 py-2">{l.entityType}</td>
                    <td className="px-3 py-2 font-mono">{l.entityId}</td>
                    <td className="px-3 py-2 font-mono text-[11px] ind-text-secondary max-w-md truncate">
                      {l.detail ? JSON.stringify(l.detail) : '-'}
                    </td>
                  </tr>
                ))}
                {logs.length === 0 && (
                  <tr>
                    <td colSpan={5} className="px-3 py-6 text-center ind-text-secondary">
                      暂无审计记录
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
      </div>
    </div>
  );
}
