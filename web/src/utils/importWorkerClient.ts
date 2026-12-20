import type { ImportParseResult } from '../types';
import type { ImportWorkerRequest, ImportWorkerResponse } from '../workers/importWorker';
import { parseImportBuffer } from './importParser';

/**
 * 封装真正的 Web Worker 解析客户端：
 * - 浏览器环境通过 Vite module Worker 异步解析 Excel / RFC 4180 CSV（不阻塞 UI 主线程）
 * - 使用 Transferable ArrayBuffer 零拷贝传递文件数据
 * - 支持销毁释放与无 Worker 环境降级
 */
export class ImportWorkerClient {
  private worker: Worker | null = null;
  private reqSeq = 0;
  private pending = new Map<
    number,
    { resolve: (res: ImportParseResult) => void; reject: (err: Error) => void }
  >();

  private ensureWorker(): Worker | null {
    if (typeof Worker === 'undefined') return null;
    if (this.worker) return this.worker;
    const w = new Worker(new URL('../workers/importWorker.ts', import.meta.url), { type: 'module' });
    w.addEventListener('message', (ev: MessageEvent<ImportWorkerResponse>) => {
      const entry = this.pending.get(ev.data.requestId);
      if (!entry) return;
      this.pending.delete(ev.data.requestId);
      entry.resolve(ev.data.result);
    });
    w.addEventListener('error', (ev) => {
      const err = new Error(ev.message || '导入解析 Worker 执行异常');
      for (const entry of this.pending.values()) {
        entry.reject(err);
      }
      this.pending.clear();
      this.worker?.terminate();
      this.worker = null;
    });
    this.worker = w;
    return w;
  }

  public async parseFile(file: File): Promise<ImportParseResult> {
    const buffer = await file.arrayBuffer();
    const w = this.ensureWorker();
    if (!w) {
      return parseImportBuffer(file.name, buffer);
    }
    const requestId = ++this.reqSeq;
    return new Promise<ImportParseResult>((resolve, reject) => {
      this.pending.set(requestId, { resolve, reject });
      const msg: ImportWorkerRequest = { requestId, fileName: file.name, buffer };
      w.postMessage(msg, [buffer]);
    });
  }

  public dispose(): void {
    for (const entry of this.pending.values()) {
      entry.reject(new Error('导入任务已取消'));
    }
    this.pending.clear();
    if (this.worker) {
      this.worker.terminate();
      this.worker = null;
    }
  }
}
