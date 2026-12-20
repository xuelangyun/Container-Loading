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
    <div className="h-full overflow-y-auto p-5 bg-slate-50 space-y-5">
      <div className="flex items-center justify-between">
        <div>
          <h2 className="text-lg font-semibold text-slate-900">系统状态、在线热备份与审计日志</h2>
          <p className="text-xs text-slate-500">
            SQLite WAL 读写分离架构 · VACUUM INTO 在线热备 + PRAGMA integrity_check 完整性校验
          </p>
        </div>
        <button
          onClick={() => void loadAll()}
          className="px-3 py-1.5 rounded border border-slate-300 bg-white hover:bg-slate-50 text-xs font-medium flex items-center gap-1.5 cursor-pointer"
        >
          <RefreshCw className="w-3.5 h-3.5" /> 刷新
        </button>
      </div>

      {msg && (
        <div
          className={`p-3 rounded-lg border text-xs flex items-center gap-2 ${
            msg.type === 'ok'
              ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
              : 'bg-red-50 border-red-200 text-red-800'
          }`}
        >
          {msg.type === 'ok' ? <CheckCircle2 className="w-4 h-4" /> : <ShieldAlert className="w-4 h-4" />}
          {msg.text}
        </div>
      )}

      {/* 状态与版本卡片 */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        <div className="bg-white rounded-lg border border-slate-200 p-4 shadow-xs space-y-2">
          <div className="flex items-center gap-2 text-sm font-semibold text-slate-800">
            <Activity className="w-4 h-4 text-emerald-600" /> 服务健康状态
          </div>
          {health ? (
            <div className="grid grid-cols-2 gap-2 text-xs text-slate-600">
              <div>
                服务状态：
                <span className="font-semibold text-emerald-700">{health.status}</span>
              </div>
              <div>
                数据库连通：
                <span className={health.dbOk ? 'font-semibold text-emerald-700' : 'font-semibold text-red-600'}>
                  {health.dbOk ? '正常 (WAL)' : '异常'}
                </span>
              </div>
              <div className="col-span-2 text-slate-500">服务器时间：{health.time}</div>
            </div>
          ) : (
            <div className="text-xs text-slate-400">加载中...</div>
          )}
        </div>

        <div className="bg-white rounded-lg border border-slate-200 p-4 shadow-xs space-y-2">
          <div className="flex items-center gap-2 text-sm font-semibold text-slate-800">
            <Server className="w-4 h-4 text-blue-600" /> 版本与协议信息
          </div>
          {version ? (
            <div className="grid grid-cols-3 gap-2 text-xs text-slate-600">
              <div>
                应用版本：<span className="font-mono font-semibold text-slate-900">{version.appVersion}</span>
              </div>
              <div>
                算法版本：<span className="font-mono font-semibold text-slate-900">{version.algorithmVersion}</span>
              </div>
              <div>
                Schema：<span className="font-mono font-semibold text-slate-900">{version.schemaVersion}</span>
              </div>
            </div>
          ) : (
            <div className="text-xs text-slate-400">加载中...</div>
          )}
        </div>
      </div>

      {/* 在线热备份 */}
      <div className="bg-white rounded-lg border border-slate-200 shadow-xs">
        <div className="p-4 border-b border-slate-100 flex items-center justify-between">
          <div className="flex items-center gap-2 text-sm font-semibold text-slate-800">
            <DatabaseBackup className="w-4 h-4 text-indigo-600" /> 数据库在线热备份 ({backups.length})
          </div>
          <button
            onClick={() => void handleBackup()}
            disabled={backingUp}
            className="px-3 py-1.5 rounded bg-indigo-600 hover:bg-indigo-700 disabled:opacity-50 text-white text-xs font-medium flex items-center gap-1.5 cursor-pointer"
          >
            <DatabaseBackup className="w-3.5 h-3.5" /> {backingUp ? '备份中...' : '立即执行热备份'}
          </button>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-xs text-left border-collapse">
            <thead className="bg-slate-50 text-slate-600 border-b border-slate-200">
              <tr>
                <th className="px-3 py-2">ID</th>
                <th className="px-3 py-2">备份文件路径</th>
                <th className="px-3 py-2">文件大小</th>
                <th className="px-3 py-2">完整性校验</th>
                <th className="px-3 py-2">触发方式</th>
                <th className="px-3 py-2">创建时间</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {backups.map((b) => (
                <tr key={b.id} className="hover:bg-slate-50">
                  <td className="px-3 py-2 font-mono">{b.id}</td>
                  <td className="px-3 py-2 font-mono text-slate-700">{b.filePath}</td>
                  <td className="px-3 py-2">{formatBytes(b.sizeBytes)}</td>
                  <td className="px-3 py-2">
                    <span
                      className={`px-1.5 py-0.5 rounded text-[11px] font-medium ${
                        b.integrityOk ? 'bg-emerald-100 text-emerald-800' : 'bg-red-100 text-red-800'
                      }`}
                    >
                      {b.integrityOk ? 'PASS' : 'FAIL'}
                    </span>
                  </td>
                  <td className="px-3 py-2">{b.triggerType}</td>
                  <td className="px-3 py-2 text-slate-500">{b.createdAt}</td>
                </tr>
              ))}
              {backups.length === 0 && (
                <tr>
                  <td colSpan={6} className="px-3 py-6 text-center text-slate-400">
                    暂无备份记录，点击右上角「立即执行热备份」创建快照
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* 审计日志 */}
      <div className="bg-white rounded-lg border border-slate-200 shadow-xs">
        <div className="p-4 border-b border-slate-100 flex items-center gap-2 text-sm font-semibold text-slate-800">
          <History className="w-4 h-4 text-slate-600" /> 审计日志（最近 {logs.length} 条）
        </div>
        <div className="overflow-x-auto max-h-96 overflow-y-auto">
          <table className="w-full text-xs text-left border-collapse">
            <thead className="bg-slate-50 text-slate-600 border-b border-slate-200 sticky top-0">
              <tr>
                <th className="px-3 py-2">时间</th>
                <th className="px-3 py-2">操作</th>
                <th className="px-3 py-2">实体类型</th>
                <th className="px-3 py-2">实体 ID</th>
                <th className="px-3 py-2">详情</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {logs.map((l) => (
                <tr key={l.id} className="hover:bg-slate-50">
                  <td className="px-3 py-2 text-slate-500 whitespace-nowrap">{l.createdAt}</td>
                  <td className="px-3 py-2 font-mono font-medium text-slate-800">{l.action}</td>
                  <td className="px-3 py-2">{l.entityType}</td>
                  <td className="px-3 py-2 font-mono">{l.entityId}</td>
                  <td className="px-3 py-2 font-mono text-[11px] text-slate-500 max-w-md truncate">
                    {l.detail ? JSON.stringify(l.detail) : '-'}
                  </td>
                </tr>
              ))}
              {logs.length === 0 && (
                <tr>
                  <td colSpan={5} className="px-3 py-6 text-center text-slate-400">
                    暂无审计记录
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
