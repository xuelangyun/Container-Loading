import * as THREE from 'three';
import type { ColorMode, Placement } from '../types';

const TYPE_COLORS = [
  '#3b82f6', '#10b981', '#f59e0b', '#8b5cf6', '#ec4899',
  '#06b6d4', '#f97316', '#84cc16', '#6366f1', '#14b8a6',
];

function hashString(str: string): number {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return Math.abs(h);
}

/** §10.5 支持 6 种着色模式：TYPE / LEVEL / WEIGHT / STEP / GROUP / STATUS */
export function colorForPlacement(
  p: Placement,
  mode: ColorMode,
  maxWeightKg: number,
  maxStep: number,
  statusMap?: Map<string, 'ERROR' | 'WARNING'>,
): THREE.Color {
  switch (mode) {
    case 'LEVEL':
      if (p.levelTag === 'BOTTOM') return new THREE.Color('#2563eb');
      if (p.levelTag === 'TOP') return new THREE.Color('#f59e0b');
      return new THREE.Color('#10b981');
    case 'WEIGHT': {
      if (p.weightKg == null) return new THREE.Color('#94a3b8');
      const ratio = maxWeightKg > 0 ? Math.min(1, p.weightKg / maxWeightKg) : 0;
      const col = new THREE.Color();
      col.setHSL((1 - ratio) * 0.58, 0.75, 0.48);
      return col;
    }
    case 'STEP': {
      const ratio = maxStep > 1 ? (p.step - 1) / (maxStep - 1) : 0;
      const col = new THREE.Color();
      col.setHSL(0.62 - ratio * 0.55, 0.72, 0.52);
      return col;
    }
    case 'GROUP': {
      const key = p.groupCode || 'DEFAULT';
      return new THREE.Color(TYPE_COLORS[hashString(key) % TYPE_COLORS.length]);
    }
    case 'STATUS': {
      const st = statusMap?.get(p.id);
      if (st === 'ERROR') return new THREE.Color('#ef4444');
      if (st === 'WARNING') return new THREE.Color('#f59e0b');
      return new THREE.Color('#22c55e');
    }
    case 'TYPE':
    default:
      return new THREE.Color(TYPE_COLORS[hashString(p.itemCode) % TYPE_COLORS.length]);
  }
}
