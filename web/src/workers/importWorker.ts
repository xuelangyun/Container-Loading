import {
  ALL_ORIENTATIONS,
  type LevelTag,
  type OrderItem,
  type Orientation,
  type Priority,
} from '../types';

function parseOptNum(raw: string | undefined): number | null {
  if (!raw || raw.trim() === '') return null;
  const n = Number(raw.trim());
  return Number.isFinite(n) ? n : null;
}

export function parseCsvRows(text: string): OrderItem[] {
  const lines = text
    .replace(/^\uFEFF/, '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length <= 1) return [];

  const validOrients = new Set<string>(ALL_ORIENTATIONS);
  const result: OrderItem[] = [];
  for (let i = 1; i < lines.length; i++) {
    const cols = lines[i].split(',').map((c) => c.trim());
    if (cols.length < 6) continue;
    const oris = (cols[10] || 'xyz|yxz')
      .split(/[;|]/)
      .map((s) => s.trim().toLowerCase())
      .filter((s) => validOrients.has(s)) as Orientation[];
    const lvlRaw = (cols[9] || 'ANY').toUpperCase();
    const levelTag: LevelTag = lvlRaw === 'TOP' || lvlRaw === 'BOTTOM' ? lvlRaw : 'ANY';
    const prioRaw = (cols[11] || 'NORMAL').toUpperCase();
    const priority: Priority = prioRaw === 'MUST' ? 'MUST' : 'NORMAL';

    result.push({
      code: cols[0] || `SKU-${i}`,
      name: cols[1] || cols[0] || `货物${i}`,
      lengthMm: Math.max(1, Math.round(Number(cols[2]) || 800)),
      widthMm: Math.max(1, Math.round(Number(cols[3]) || 600)),
      heightMm: Math.max(1, Math.round(Number(cols[4]) || 500)),
      quantity: Math.max(1, Math.round(Number(cols[5]) || 1)),
      weightKg: parseOptNum(cols[6]),
      maxLoadKg: parseOptNum(cols[7]),
      value: parseOptNum(cols[8]),
      levelTag,
      orientations: oris.length > 0 ? oris : ['xyz', 'yxz'],
      priority,
      groupCode: cols[12] || '',
      unloadSeq: Math.max(0, Math.round(Number(cols[13]) || 0)),
    });
  }
  return result;
}
