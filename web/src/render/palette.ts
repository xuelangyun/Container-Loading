import * as THREE from 'three';
import type { ColorMode, Placement } from '../types';

/** §12.4 色盲相对友好的基础调色板（按编码稳定分配，切箱不变） */
export const CARGO_COLORS = [
  '#0072B2',
  '#E69F00',
  '#009E73',
  '#CC79A7',
  '#56B4E9',
  '#D55E00',
  '#8B5CF6',
  '#64748B',
  '#14B8A6',
  '#B45309',
] as const;

export function hashString(str: string): number {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return Math.abs(h);
}

/** 获取货物编码对应的稳定 CSS 颜色（供左侧货物卡片与 3D 实例共用） */
export function getItemColorHex(itemCode: string): string {
  return CARGO_COLORS[hashString(itemCode) % CARGO_COLORS.length];
}

/** §12.4 支持 6 种着色模式：TYPE / LEVEL / WEIGHT / STEP / GROUP / STATUS */
export function colorForPlacement(
  p: Placement,
  mode: ColorMode,
  maxWeightKg: number,
  maxStep: number,
  statusMap?: Map<string, 'ERROR' | 'WARNING'>,
): THREE.Color {
  switch (mode) {
    case 'LEVEL':
      if (p.levelTag === 'BOTTOM') return new THREE.Color('#334E80');
      if (p.levelTag === 'TOP') return new THREE.Color('#F59E0B');
      return new THREE.Color('#0D9488');
    case 'WEIGHT': {
      if (p.weightKg == null) return new THREE.Color('#94A3B8');
      const ratio = maxWeightKg > 0 ? Math.min(1, p.weightKg / maxWeightKg) : 0;
      const col = new THREE.Color();
      col.setHSL((1 - ratio) * 0.58, 0.72, 0.46);
      return col;
    }
    case 'STEP': {
      const ratio = maxStep > 1 ? (p.step - 1) / (maxStep - 1) : 0;
      const col = new THREE.Color();
      col.setHSL(0.62 - ratio * 0.55, 0.72, 0.5);
      return col;
    }
    case 'GROUP': {
      const key = p.groupCode || 'DEFAULT';
      return new THREE.Color(CARGO_COLORS[hashString(key) % CARGO_COLORS.length]);
    }
    case 'STATUS': {
      const st = statusMap?.get(p.id);
      if (st === 'ERROR') return new THREE.Color('#CF1322');
      if (st === 'WARNING') return new THREE.Color('#FAAD14');
      return new THREE.Color('#16A34A');
    }
    case 'TYPE':
    default:
      return new THREE.Color(getItemColorHex(p.itemCode));
  }
}
