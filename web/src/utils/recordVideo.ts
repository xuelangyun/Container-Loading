import type { ThemeMode } from '../types';

/**
 * §25.6 装载动画视频录制工具（captureStream + MediaRecorder）：
 * - 自动检测浏览器录制能力与支持的 WebM MIME 类型
 * - 通过专用合成 Canvas 将 WebGL 3D 画面与底部中文步骤说明文字合成为 30fps 视频
 * - 适配浅色/深色工业风背景，确保正常停止与异常中断时均释放媒体流轨道
 */

export interface VideoRecorderHandle {
  stop: () => void;
}

export function resolveVideoBgColor(theme?: ThemeMode, backgroundColor?: string): string {
  if (backgroundColor) return backgroundColor;
  return theme === 'dark' ? '#111827' : '#eef2f6';
}

export function detectSupportedVideoMime(): string | null {
  if (typeof window === 'undefined' || typeof MediaRecorder === 'undefined') return null;
  const candidates = [
    'video/webm;codecs=vp9',
    'video/webm;codecs=vp8',
    'video/webm',
  ];
  for (const mime of candidates) {
    if (typeof MediaRecorder.isTypeSupported === 'function' && MediaRecorder.isTypeSupported(mime)) {
      return mime;
    }
  }
  return null;
}

export function startCanvasVideoRecording(options: {
  sourceCanvas: HTMLCanvasElement;
  beforeFrame?: () => void;
  getOverlayText: () => string;
  filename: string;
  theme?: ThemeMode;
  backgroundColor?: string;
  width?: number;
  height?: number;
  onStop?: (error?: string) => void;
}): VideoRecorderHandle | { error: string } {
  const mimeType = detectSupportedVideoMime();
  if (!mimeType) {
    return { error: '当前浏览器不支持 WebM 视频录制，请使用最新版 Chrome 或 Edge 浏览器。' };
  }

  const width = options.width ?? 1280;
  const height = options.height ?? 720;
  const bgColor = resolveVideoBgColor(options.theme, options.backgroundColor);
  const compCanvas = document.createElement('canvas');
  compCanvas.width = width;
  compCanvas.height = height;
  const ctx = compCanvas.getContext('2d');
  if (!ctx || typeof compCanvas.captureStream !== 'function') {
    return { error: '当前浏览器不支持 Canvas 视频流捕获。' };
  }

  const stream = compCanvas.captureStream(30);
  let recorder: MediaRecorder;
  try {
    recorder = new MediaRecorder(stream, { mimeType, videoBitsPerSecond: 4_000_000 });
  } catch {
    stream.getTracks().forEach((t) => t.stop());
    return { error: '无法初始化 MediaRecorder 录制器。' };
  }

  const chunks: BlobPart[] = [];
  let running = true;
  let rafId: number | null = null;
  let cleaned = false;
  let notified = false;

  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    running = false;
    if (rafId !== null) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
    stream.getTracks().forEach((t) => t.stop());
  };

  const notifyStop = (err?: string) => {
    if (notified) return;
    notified = true;
    options.onStop?.(err);
  };

  const drawFrame = () => {
    if (!running) return;
    options.beforeFrame?.();
    ctx.fillStyle = bgColor;
    ctx.fillRect(0, 0, width, height);

    // 保持宽高比绘制 WebGL 源画布
    const sw = Math.max(1, options.sourceCanvas.width);
    const sh = Math.max(1, options.sourceCanvas.height);
    const scale = Math.min(width / sw, (height - 56) / sh);
    const dw = sw * scale;
    const dh = sh * scale;
    const dx = (width - dw) / 2;
    const dy = (height - 56 - dh) / 2;
    ctx.drawImage(options.sourceCanvas, dx, dy, dw, dh);

    // 底部步骤说明合成条（§25.6 防止 HTML 文字丢失与长文本溢出）
    ctx.fillStyle = 'rgba(15, 23, 42, 0.92)';
    ctx.fillRect(0, height - 56, width, 56);
    ctx.fillStyle = '#f8fafc';
    ctx.font = '600 20px "Microsoft YaHei", "PingFang SC", sans-serif';
    ctx.textBaseline = 'middle';
    ctx.fillText(options.getOverlayText(), 24, height - 28, width - 48);

    rafId = requestAnimationFrame(drawFrame);
  };

  recorder.ondataavailable = (ev) => {
    if (ev.data && ev.data.size > 0) chunks.push(ev.data);
  };

  recorder.onstop = () => {
    cleanup();
    if (!notified && chunks.length > 0) {
      const blob = new Blob(chunks, { type: mimeType });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = options.filename;
      a.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 1500);
    }
    notifyStop();
  };

  recorder.onerror = () => {
    cleanup();
    notifyStop('视频录制过程中发生异常');
  };

  try {
    recorder.start(250);
  } catch {
    cleanup();
    return { error: '无法启动 MediaRecorder 视频录制。' };
  }
  drawFrame();

  return {
    stop: () => {
      if (recorder.state !== 'inactive') {
        recorder.stop();
      } else {
        cleanup();
      }
    },
  };
}
