import type { ImportParseResult } from '../types';
import { parseImportBuffer } from '../utils/importParser';

export interface ImportWorkerRequest {
  requestId: number;
  fileName: string;
  buffer: ArrayBuffer;
}

export interface ImportWorkerResponse {
  requestId: number;
  result: ImportParseResult;
}

interface WorkerGlobalScopeLike {
  addEventListener: (type: 'message', listener: (ev: MessageEvent<ImportWorkerRequest>) => void) => void;
  postMessage: (message: ImportWorkerResponse) => void;
}

const scope = self as unknown as WorkerGlobalScopeLike;

scope.addEventListener('message', (ev: MessageEvent<ImportWorkerRequest>) => {
  const { requestId, fileName, buffer } = ev.data;
  const result = parseImportBuffer(fileName, buffer);
  scope.postMessage({ requestId, result });
});
