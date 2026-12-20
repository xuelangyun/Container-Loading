import * as THREE from 'three';
import type { ColorMode, Issue, Placement } from '../types';
import { toThreePosition, toThreeSize } from './coords';
import { colorForPlacement } from './palette';

export interface InstanceOverride {
  x: number;
  y: number;
  z: number;
  opacity?: number;
}

/**
 * 基于 THREE.InstancedMesh 的高性能货物渲染器：
 * - 单次实例化绘制数千至上万件货物；
 * - 支持 6 种着色模式（含 STATUS 异常高亮）、幽灵预览、X/Y/Z 剖切平面、逐帧动画位置覆写及 3D 拖拽微调实时更新。
 */
export class CargoRenderer {
  private group = new THREE.Group();
  private solidMesh: THREE.InstancedMesh | null = null;
  private ghostMesh: THREE.InstancedMesh | null = null;
  private highlightMesh: THREE.LineSegments | null = null;

  private placements: Placement[] = [];
  private idToIndex = new Map<string, number>();
  private statusMap = new Map<string, 'ERROR' | 'WARNING'>();
  private colorMode: ColorMode = 'TYPE';
  private completedStep = 0;
  private ghostMode = false;
  private selectedId: string | null = null;
  private highlightColor = 0xfacc15;
  private clippingPlanes: THREE.Plane[] = [];

  private dummy = new THREE.Object3D();
  private zeroMatrix = new THREE.Matrix4().makeScale(0, 0, 0);

  public getGroup(): THREE.Group {
    return this.group;
  }

  public setClippingPlanes(planes: THREE.Plane[]): void {
    this.clippingPlanes = planes;
    if (this.solidMesh) {
      const mat = this.solidMesh.material as THREE.MeshStandardMaterial;
      mat.clippingPlanes = planes;
      mat.needsUpdate = true;
    }
  }

  public loadPlacements(placements: Placement[], issues: Issue[] = []): void {
    this.disposeMeshes();
    this.placements = placements.map((p) => ({ ...p }));
    this.idToIndex.clear();
    this.rebuildStatusMap(issues);

    const n = this.placements.length;
    if (n === 0) return;

    const unitBox = new THREE.BoxGeometry(1, 1, 1);
    const solidMat = new THREE.MeshStandardMaterial({
      roughness: 0.55,
      metalness: 0.08,
      clippingPlanes: this.clippingPlanes,
      clipShadows: true,
    });
    const ghostMat = new THREE.MeshBasicMaterial({
      color: 0x94a3b8,
      transparent: true,
      opacity: 0.12,
      depthWrite: false,
      wireframe: false,
    });

    this.solidMesh = new THREE.InstancedMesh(unitBox, solidMat, n);
    this.solidMesh.name = 'cargo-solid';
    this.solidMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);

    this.ghostMesh = new THREE.InstancedMesh(unitBox, ghostMat, n);
    this.ghostMesh.name = 'cargo-ghost';

    let maxStep = 1;
    for (let i = 0; i < n; i++) {
      const p = this.placements[i];
      this.idToIndex.set(p.id, i);
      if (p.step > maxStep) maxStep = p.step;
    }

    this.refreshColors();
    this.completedStep = maxStep;
    this.applyVisibility(null);

    this.group.add(this.solidMesh);
    this.group.add(this.ghostMesh);
  }

  /** 原地更新单件货物位置/姿态与校验状态（3D 拖拽微调时零重建、60fps 流畅更新） */
  public updatePlacement(updated: Placement, issues?: Issue[], highlightColor?: number): void {
    const idx = this.idToIndex.get(updated.id);
    if (idx === undefined || !this.solidMesh || !this.ghostMesh) return;
    this.placements[idx] = { ...updated };

    const [px, py, pz] = toThreePosition(updated.x, updated.y, updated.z, updated.l, updated.w, updated.h);
    const [sx, sy, sz] = toThreeSize(updated.l, updated.w, updated.h);
    this.dummy.position.set(px, py, pz);
    this.dummy.scale.set(
      Math.max(0.001, sx - 0.002),
      Math.max(0.001, sy - 0.002),
      Math.max(0.001, sz - 0.002),
    );
    this.dummy.updateMatrix();
    if (updated.step <= this.completedStep) {
      this.solidMesh.setMatrixAt(idx, this.dummy.matrix);
      this.ghostMesh.setMatrixAt(idx, this.zeroMatrix);
    } else {
      this.solidMesh.setMatrixAt(idx, this.zeroMatrix);
      this.ghostMesh.setMatrixAt(idx, this.ghostMode ? this.dummy.matrix : this.zeroMatrix);
    }
    this.solidMesh.instanceMatrix.needsUpdate = true;
    this.ghostMesh.instanceMatrix.needsUpdate = true;

    if (issues) {
      this.rebuildStatusMap(issues);
      this.refreshColors();
    }
    if (highlightColor !== undefined) {
      this.highlightColor = highlightColor;
    }
    if (this.selectedId === updated.id) {
      this.rebuildHighlightMesh(updated);
    }
  }

  /** 原地替换全部货物坐标与校验状态（用于撤销/重置） */
  public replacePlacements(placements: Placement[], issues: Issue[] = [], highlightColor?: number): void {
    if (!this.solidMesh || placements.length !== this.placements.length) {
      this.loadPlacements(placements, issues);
      return;
    }
    for (let i = 0; i < placements.length; i++) {
      this.placements[i] = { ...placements[i] };
      this.idToIndex.set(placements[i].id, i);
    }
    this.rebuildStatusMap(issues);
    this.refreshColors();
    this.applyVisibility(null);
    if (highlightColor !== undefined) {
      this.highlightColor = highlightColor;
    }
    if (this.selectedId) {
      const p = this.getPlacementById(this.selectedId);
      if (p) this.rebuildHighlightMesh(p);
    }
  }

  public setIssues(issues: Issue[]): void {
    this.rebuildStatusMap(issues);
    this.refreshColors();
  }

  public setHighlightColor(hex: number): void {
    this.highlightColor = hex;
    if (this.highlightMesh) {
      (this.highlightMesh.material as THREE.LineBasicMaterial).color.setHex(hex);
    }
  }

  public setColorMode(mode: ColorMode): void {
    this.colorMode = mode;
    this.refreshColors();
  }

  public setGhostMode(enabled: boolean): void {
    this.ghostMode = enabled;
    this.applyVisibility(null);
  }

  public setCompletedStep(step: number, animOverrides?: Map<string, InstanceOverride> | null): void {
    this.completedStep = step;
    this.applyVisibility(animOverrides ?? null);
  }

  /** 仅更新实例矩阵，绝不重建场景或 Mesh（§15.3 & 附录 F 禁止事项） */
  public applyVisibility(animOverrides: Map<string, InstanceOverride> | null): void {
    if (!this.solidMesh || !this.ghostMesh) return;
    for (let i = 0; i < this.placements.length; i++) {
      const p = this.placements[i];
      const ov = animOverrides?.get(p.id);
      if (ov) {
        const [px, py, pz] = toThreePosition(ov.x, ov.y, ov.z, p.l, p.w, p.h);
        const [sx, sy, sz] = toThreeSize(p.l, p.w, p.h);
        this.dummy.position.set(px, py, pz);
        this.dummy.scale.set(Math.max(0.001, sx - 0.002), Math.max(0.001, sy - 0.002), Math.max(0.001, sz - 0.002));
        this.dummy.updateMatrix();
        this.solidMesh.setMatrixAt(i, this.dummy.matrix);
        this.ghostMesh.setMatrixAt(i, this.zeroMatrix);
      } else if (p.step <= this.completedStep) {
        const [px, py, pz] = toThreePosition(p.x, p.y, p.z, p.l, p.w, p.h);
        const [sx, sy, sz] = toThreeSize(p.l, p.w, p.h);
        this.dummy.position.set(px, py, pz);
        this.dummy.scale.set(Math.max(0.001, sx - 0.002), Math.max(0.001, sy - 0.002), Math.max(0.001, sz - 0.002));
        this.dummy.updateMatrix();
        this.solidMesh.setMatrixAt(i, this.dummy.matrix);
        this.ghostMesh.setMatrixAt(i, this.zeroMatrix);
      } else {
        this.solidMesh.setMatrixAt(i, this.zeroMatrix);
        if (this.ghostMode) {
          const [px, py, pz] = toThreePosition(p.x, p.y, p.z, p.l, p.w, p.h);
          const [sx, sy, sz] = toThreeSize(p.l, p.w, p.h);
          this.dummy.position.set(px, py, pz);
          this.dummy.scale.set(Math.max(0.001, sx - 0.002), Math.max(0.001, sy - 0.002), Math.max(0.001, sz - 0.002));
          this.dummy.updateMatrix();
          this.ghostMesh.setMatrixAt(i, this.dummy.matrix);
        } else {
          this.ghostMesh.setMatrixAt(i, this.zeroMatrix);
        }
      }
    }
    this.solidMesh.instanceMatrix.needsUpdate = true;
    this.ghostMesh.instanceMatrix.needsUpdate = true;
  }

  public setSelected(itemId: string | null, highlightColor?: number): void {
    this.selectedId = itemId;
    if (highlightColor !== undefined) {
      this.highlightColor = highlightColor;
    }
    this.clearHighlightMesh();
    if (!itemId) return;
    const p = this.getPlacementById(itemId);
    if (p) this.rebuildHighlightMesh(p);
  }

  public getSolidMesh(): THREE.InstancedMesh | null {
    return this.solidMesh;
  }

  public getPlacementByInstanceId(instanceId: number): Placement | null {
    return this.placements[instanceId] ?? null;
  }

  public getPlacementById(itemId: string): Placement | null {
    const idx = this.idToIndex.get(itemId);
    return idx === undefined ? null : this.placements[idx] ?? null;
  }

  public dispose(): void {
    this.disposeMeshes();
  }

  private rebuildStatusMap(issues: Issue[]): void {
    this.statusMap.clear();
    for (const iss of issues) {
      for (const id of iss.itemIds || []) {
        const cur = this.statusMap.get(id);
        if (iss.level === 'ERROR' || !cur) {
          this.statusMap.set(id, iss.level);
        }
      }
    }
  }

  private refreshColors(): void {
    if (!this.solidMesh) return;
    let maxW = 0;
    let maxStep = 1;
    for (const p of this.placements) {
      if (p.weightKg != null && p.weightKg > maxW) maxW = p.weightKg;
      if (p.step > maxStep) maxStep = p.step;
    }
    for (let i = 0; i < this.placements.length; i++) {
      const p = this.placements[i];
      // 当该件存在 ERROR 时，即使不在 STATUS 模式下，在 STATUS 模式或显式异常时突出显示
      this.solidMesh.setColorAt(i, colorForPlacement(p, this.colorMode, maxW, maxStep, this.statusMap));
    }
    if (this.solidMesh.instanceColor) this.solidMesh.instanceColor.needsUpdate = true;
  }

  private clearHighlightMesh(): void {
    if (this.highlightMesh) {
      this.group.remove(this.highlightMesh);
      this.highlightMesh.geometry.dispose();
      (this.highlightMesh.material as THREE.Material).dispose();
      this.highlightMesh = null;
    }
  }

  private rebuildHighlightMesh(p: Placement): void {
    this.clearHighlightMesh();
    const [px, py, pz] = toThreePosition(p.x, p.y, p.z, p.l, p.w, p.h);
    const [sx, sy, sz] = toThreeSize(p.l, p.w, p.h);
    const box = new THREE.BoxGeometry(sx + 0.014, sy + 0.014, sz + 0.014);
    const edges = new THREE.EdgesGeometry(box);
    box.dispose();
    this.highlightMesh = new THREE.LineSegments(
      edges,
      new THREE.LineBasicMaterial({ color: this.highlightColor }),
    );
    this.highlightMesh.position.set(px, py, pz);
    this.group.add(this.highlightMesh);
  }

  private disposeMeshes(): void {
    this.clearHighlightMesh();
    if (this.solidMesh) {
      this.group.remove(this.solidMesh);
      this.solidMesh.geometry.dispose();
      (this.solidMesh.material as THREE.Material).dispose();
      this.solidMesh = null;
    }
    if (this.ghostMesh) {
      this.group.remove(this.ghostMesh);
      this.ghostMesh.geometry.dispose();
      (this.ghostMesh.material as THREE.Material).dispose();
      this.ghostMesh = null;
    }
  }
}
