import * as THREE from 'three';
import type { ColorMode, Issue, Placement } from '../types';
import type { InstanceOverride } from '../anim/AnimationController';
import { toThreePoint, toThreePosition, toThreeSize } from './coords';
import { colorForPlacement } from './palette';

export type LayerFilterMode = 'ALL' | 'EXACT' | 'UP_TO';

export interface SupportContributor {
  placement: Placement;
  overlapAreaMm2: number;
  areaShare: number;
  loadShareKg: number | null;
}

export interface SupportAnalysis {
  supportRatio: number;
  isOnFloor: boolean;
  supporters: SupportContributor[];
  supported: { placement: Placement; overlapAreaMm2: number }[];
}

/**
 * v2.3 高性能实例化货物渲染器（第 12 章、第 15 章）：
 * - 严格按真实几何尺寸 (sx, sy, sz) 渲染，禁止任何人为缩小尺寸（§0.5 / §12.1）
 * - 使用批量边线 (LineSegments) 勾勒清晰箱体轮廓，支持开关控制
 * - 支持 6 种着色模式、货物类型筛选隐藏/高亮、多选描边、悬停描边、到位 80ms 高亮、支撑关系高亮、X/Y/Z 剖切与 3D 拖拽原地更新
 */
export class CargoRenderer {
  private group = new THREE.Group();
  private solidMesh: THREE.InstancedMesh | null = null;
  private ghostMesh: THREE.InstancedMesh | null = null;
  private edgeLines: THREE.LineSegments | null = null;
  private edgePositions: Float32Array | null = null;

  private selectionGroup = new THREE.Group();
  private hoverMesh: THREE.LineSegments | null = null;
  private supportGroup = new THREE.Group();

  private placements: Placement[] = [];
  private idToIndex = new Map<string, number>();
  private statusMap = new Map<string, 'ERROR' | 'WARNING'>();

  private colorMode: ColorMode = 'TYPE';
  private completedStep = 0;
  private prevCompletedStep = -1;
  private prevActiveIndices = new Set<number>();
  private ghostMode = false;
  private showEdges = true;

  private selectedIds = new Set<string>();
  private hoveredId: string | null = null;
  private highlightColor = 0xfacc15;
  private highlightedItemCode: string | null = null;
  private hiddenItemCodes = new Set<string>();
  private isolatedIds: Set<string> | null = null;
  private layerFilterZ: number | null = null;
  private layerFilterMode: LayerFilterMode = 'ALL';
  private confirmingIds = new Set<string>();
  private clippingPlanes: THREE.Plane[] = [];
  private lastOverrides: Map<string, InstanceOverride> | null = null;

  private dummy = new THREE.Object3D();
  private zeroMatrix = new THREE.Matrix4().makeScale(0, 0, 0);

  constructor() {
    this.group.add(this.selectionGroup);
    this.group.add(this.supportGroup);
  }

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
    if (this.edgeLines) {
      const mat = this.edgeLines.material as THREE.LineBasicMaterial;
      mat.clippingPlanes = planes;
      mat.needsUpdate = true;
    }
  }

  public loadPlacements(placements: Placement[], issues: Issue[] = []): void {
    this.disposeMeshes();
    this.placements = placements.map((p) => ({ ...p }));
    this.idToIndex.clear();
    this.rebuildStatusMap(issues);
    this.lastOverrides = null;
    this.confirmingIds.clear();

    const n = this.placements.length;
    if (n === 0) return;

    // 共享单位立方体，真实尺寸由实例矩阵控制（§12.2）
    const unitBox = new THREE.BoxGeometry(1, 1, 1);
    const solidMat = new THREE.MeshStandardMaterial({
      roughness: 0.78,
      metalness: 0.03,
      clippingPlanes: this.clippingPlanes,
      clipShadows: true,
      polygonOffset: true,
      polygonOffsetFactor: 1,
      polygonOffsetUnits: 1,
    });
    const ghostMat = new THREE.MeshBasicMaterial({
      color: 0x94a3b8,
      transparent: true,
      opacity: 0.1,
      depthWrite: false,
    });

    this.solidMesh = new THREE.InstancedMesh(unitBox, solidMat, n);
    this.solidMesh.name = 'cargo-solid';
    this.solidMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);

    this.ghostMesh = new THREE.InstancedMesh(unitBox, ghostMat, n);
    this.ghostMesh.name = 'cargo-ghost';

    // 批量边线（每件长方体 12 条边 = 24 个顶点 = 72 个 float）
    this.edgePositions = new Float32Array(n * 72);
    const edgeGeo = new THREE.BufferGeometry();
    const edgeAttr = new THREE.BufferAttribute(this.edgePositions, 3);
    edgeAttr.setUsage(THREE.DynamicDrawUsage);
    edgeGeo.setAttribute('position', edgeAttr);
    const edgeMat = new THREE.LineBasicMaterial({
      color: 0x1e293b,
      transparent: true,
      opacity: 0.35,
      clippingPlanes: this.clippingPlanes,
    });
    this.edgeLines = new THREE.LineSegments(edgeGeo, edgeMat);
    this.edgeLines.name = 'cargo-edges';
    this.edgeLines.visible = this.showEdges;
    this.edgeLines.frustumCulled = false;

    let maxStep = 1;
    for (let i = 0; i < n; i++) {
      const p = this.placements[i];
      this.idToIndex.set(p.id, i);
      if (p.step > maxStep) maxStep = p.step;
    }

    this.completedStep = maxStep;
    this.prevCompletedStep = -1;
    this.prevActiveIndices.clear();
    this.refreshColors();
    this.applyVisibility(null);

    this.group.add(this.solidMesh);
    this.group.add(this.ghostMesh);
    this.group.add(this.edgeLines);
  }

  public updatePlacement(updated: Placement, issues?: Issue[], highlightColor?: number): void {
    const idx = this.idToIndex.get(updated.id);
    if (idx === undefined || !this.solidMesh || !this.ghostMesh) return;
    this.placements[idx] = { ...updated };

    const hidden = this.hiddenItemCodes.has(updated.itemCode);
    if (!hidden && updated.step <= this.completedStep) {
      this.writeSolidInstance(idx, updated.x, updated.y, updated.z, updated.l, updated.w, updated.h);
      this.ghostMesh.setMatrixAt(idx, this.zeroMatrix);
    } else {
      this.solidMesh.setMatrixAt(idx, this.zeroMatrix);
      this.clearEdgeBox(idx);
      if (!hidden && this.ghostMode) {
        this.writeGhostInstance(idx, updated.x, updated.y, updated.z, updated.l, updated.w, updated.h);
      } else {
        this.ghostMesh.setMatrixAt(idx, this.zeroMatrix);
      }
    }
    this.solidMesh.instanceMatrix.needsUpdate = true;
    this.ghostMesh.instanceMatrix.needsUpdate = true;
    this.markEdgesDirty();

    if (issues) {
      this.rebuildStatusMap(issues);
      this.refreshColors();
    }
    if (highlightColor !== undefined) {
      this.highlightColor = highlightColor;
    }
    if (this.selectedIds.has(updated.id)) {
      this.rebuildSelectionMeshes();
    }
  }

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
    this.rebuildSelectionMeshes();
  }

  public setIssues(issues: Issue[]): void {
    this.rebuildStatusMap(issues);
    this.refreshColors();
  }

  public setShowEdges(show: boolean): void {
    this.showEdges = show;
    if (this.edgeLines) {
      this.edgeLines.visible = show;
    }
  }

  public setHighlightColor(hex: number): void {
    this.highlightColor = hex;
    this.rebuildSelectionMeshes();
  }

  public setColorMode(mode: ColorMode): void {
    this.colorMode = mode;
    this.refreshColors();
  }

  public setGhostMode(enabled: boolean): void {
    this.ghostMode = enabled;
    this.applyVisibility(this.lastOverrides);
  }

  public setFilterState(highlightedItemCode: string | null, hiddenItemCodes: string[]): void {
    this.highlightedItemCode = highlightedItemCode;
    this.hiddenItemCodes = new Set(hiddenItemCodes);
    this.refreshColors();
    this.applyVisibility(this.lastOverrides);
  }

  /** §15.7 孤立查看选中货物 */
  public setIsolatedIds(ids: string[] | null): void {
    this.isolatedIds = ids && ids.length > 0 ? new Set(ids) : null;
    this.applyVisibility(this.lastOverrides);
  }

  /** §16.3 按真实底面 Z 坐标分层查看 */
  public setLayerFilter(z: number | null, mode: LayerFilterMode): void {
    this.layerFilterZ = z;
    this.layerFilterMode = mode;
    this.applyVisibility(this.lastOverrides);
  }

  public setCompletedStep(step: number, animOverrides?: Map<string, InstanceOverride> | null): void {
    const prevStep = this.completedStep;
    this.completedStep = step;
    this.lastOverrides = animOverrides ?? null;

    // 检测是否有处于 CONFIRMING 阶段的货物需要短暂高亮
    const nextConfirm = new Set<string>();
    if (animOverrides) {
      for (const [id, ov] of animOverrides.entries()) {
        if (ov.phase === 'CONFIRMING') nextConfirm.add(id);
      }
    }
    let confirmChanged = nextConfirm.size !== this.confirmingIds.size;
    if (!confirmChanged) {
      for (const id of nextConfirm) {
        if (!this.confirmingIds.has(id)) {
          confirmChanged = true;
          break;
        }
      }
    }
    this.confirmingIds = nextConfirm;
    if (confirmChanged) {
      this.refreshColors();
    }

    // 增量更新路径：动画帧仅刷新发生移动或跨越步骤边界的实例，避免每帧全量重写 O(N) 矩阵与边线
    if (this.prevCompletedStep >= 0 && this.solidMesh && this.ghostMesh) {
      this.applyVisibilityIncremental(prevStep, step, this.lastOverrides);
    } else {
      this.applyVisibility(this.lastOverrides);
    }
  }

  private updateInstanceVisibilityAt(i: number, animOverrides: Map<string, InstanceOverride> | null): void {
    if (!this.solidMesh || !this.ghostMesh) return;
    const p = this.placements[i];
    const hiddenByType = this.hiddenItemCodes.has(p.itemCode);
    const hiddenByIsolate = this.isolatedIds !== null && !this.isolatedIds.has(p.id);
    const hiddenByLayer =
      this.layerFilterZ !== null &&
      ((this.layerFilterMode === 'EXACT' && p.z !== this.layerFilterZ) ||
        (this.layerFilterMode === 'UP_TO' && p.z > this.layerFilterZ));

    if (hiddenByType || hiddenByIsolate || hiddenByLayer) {
      this.solidMesh.setMatrixAt(i, this.zeroMatrix);
      if (hiddenByIsolate && this.ghostMode && !hiddenByType && !hiddenByLayer) {
        this.writeGhostInstance(i, p.x, p.y, p.z, p.l, p.w, p.h);
      } else {
        this.ghostMesh.setMatrixAt(i, this.zeroMatrix);
      }
      this.clearEdgeBox(i);
      return;
    }

    const ov = animOverrides?.get(p.id);
    if (ov) {
      this.writeSolidInstance(i, ov.x, ov.y, ov.z, p.l, p.w, p.h);
      this.ghostMesh.setMatrixAt(i, this.zeroMatrix);
    } else if (p.step <= this.completedStep) {
      this.writeSolidInstance(i, p.x, p.y, p.z, p.l, p.w, p.h);
      this.ghostMesh.setMatrixAt(i, this.zeroMatrix);
    } else {
      this.solidMesh.setMatrixAt(i, this.zeroMatrix);
      this.clearEdgeBox(i);
      if (this.ghostMode) {
        this.writeGhostInstance(i, p.x, p.y, p.z, p.l, p.w, p.h);
      } else {
        this.ghostMesh.setMatrixAt(i, this.zeroMatrix);
      }
    }
  }

  private applyVisibilityIncremental(
    prevStep: number,
    nextStep: number,
    animOverrides: Map<string, InstanceOverride> | null,
  ): void {
    if (!this.solidMesh || !this.ghostMesh) return;
    const dirty = new Set<number>(this.prevActiveIndices);
    const nextActive = new Set<number>();

    if (animOverrides) {
      for (const id of animOverrides.keys()) {
        const idx = this.idToIndex.get(id);
        if (idx !== undefined) {
          dirty.add(idx);
          nextActive.add(idx);
        }
      }
    }

    if (prevStep !== nextStep) {
      const lo = Math.min(prevStep, nextStep);
      const hi = Math.max(prevStep, nextStep);
      for (let i = 0; i < this.placements.length; i++) {
        const st = this.placements[i].step;
        if (st > lo && st <= hi) {
          dirty.add(i);
        }
      }
    }

    this.prevActiveIndices = nextActive;
    this.prevCompletedStep = nextStep;
    if (dirty.size === 0) return;

    for (const i of dirty) {
      this.updateInstanceVisibilityAt(i, animOverrides);
    }
    this.solidMesh.instanceMatrix.needsUpdate = true;
    this.ghostMesh.instanceMatrix.needsUpdate = true;
    this.markEdgesDirty();
  }

  public applyVisibility(animOverrides: Map<string, InstanceOverride> | null): void {
    if (!this.solidMesh || !this.ghostMesh) return;
    this.prevActiveIndices.clear();
    if (animOverrides) {
      for (const id of animOverrides.keys()) {
        const idx = this.idToIndex.get(id);
        if (idx !== undefined) this.prevActiveIndices.add(idx);
      }
    }
    this.prevCompletedStep = this.completedStep;
    for (let i = 0; i < this.placements.length; i++) {
      this.updateInstanceVisibilityAt(i, animOverrides);
    }
    this.solidMesh.instanceMatrix.needsUpdate = true;
    this.ghostMesh.instanceMatrix.needsUpdate = true;
    this.markEdgesDirty();
  }

  public setSelectedIds(ids: string[], highlightColor?: number): void {
    this.selectedIds = new Set(ids);
    if (highlightColor !== undefined) {
      this.highlightColor = highlightColor;
    }
    this.rebuildSelectionMeshes();
  }

  public setSelected(itemId: string | null, highlightColor?: number): void {
    this.setSelectedIds(itemId ? [itemId] : [], highlightColor);
  }

  public setHovered(itemId: string | null): void {
    if (this.hoveredId === itemId) return;
    this.hoveredId = itemId;
    this.clearHoverMesh();
    if (!itemId || this.selectedIds.has(itemId)) return;
    const p = this.getPlacementById(itemId);
    if (!p) return;
    this.hoverMesh = this.createOutlineBox(p, 0x38bdf8, 1.006);
    this.group.add(this.hoverMesh);
  }

  /** §16.4 高亮某件货物的支撑关系（下方支撑物绿色、绿色半透明接触面、上方承压物橙色 + 支撑率/载荷计算） */
  public highlightSupportRelations(itemId: string | null): SupportAnalysis {
    this.clearSupportGroup();
    const empty: SupportAnalysis = { supportRatio: 0, isOnFloor: false, supporters: [], supported: [] };
    if (!itemId) return empty;
    const target = this.getPlacementById(itemId);
    if (!target) return empty;

    const targetArea = Math.max(1, target.l * target.w);
    const tol = 2;

    const rawSupporters: { placement: Placement; overlapAreaMm2: number; ox1: number; ox2: number; oy1: number; oy2: number }[] = [];
    const supported: { placement: Placement; overlapAreaMm2: number }[] = [];

    for (const other of this.placements) {
      if (other.id === target.id) continue;
      const ox1 = Math.max(target.x, other.x);
      const ox2 = Math.min(target.x + target.l, other.x + other.l);
      const oy1 = Math.max(target.y, other.y);
      const oy2 = Math.min(target.y + target.w, other.y + other.w);
      if (ox2 <= ox1 || oy2 <= oy1) continue;
      const overlapAreaMm2 = (ox2 - ox1) * (oy2 - oy1);

      if (Math.abs(other.z + other.h - target.z) <= tol) {
        rawSupporters.push({ placement: other, overlapAreaMm2, ox1, ox2, oy1, oy2 });
        this.supportGroup.add(this.createOutlineBox(other, 0x16a34a, 1.012));

        // 绘制绿色半透明接触面矩形
        const cw = (ox2 - ox1) / 1000;
        const cd = (oy2 - oy1) / 1000;
        const [cx, cy, cz] = toThreePoint((ox1 + ox2) / 2, (oy1 + oy2) / 2, target.z + 1);
        const planeGeo = new THREE.PlaneGeometry(cw, cd);
        const planeMat = new THREE.MeshBasicMaterial({
          color: 0x22c55e,
          transparent: true,
          opacity: 0.45,
          side: THREE.DoubleSide,
          depthTest: false,
        });
        const contactMesh = new THREE.Mesh(planeGeo, planeMat);
        contactMesh.rotation.x = -Math.PI / 2;
        contactMesh.position.set(cx, cy, cz);
        contactMesh.renderOrder = 16;
        this.supportGroup.add(contactMesh);
      } else if (Math.abs(target.z + target.h - other.z) <= tol) {
        supported.push({ placement: other, overlapAreaMm2 });
        this.supportGroup.add(this.createOutlineBox(other, 0xf97316, 1.012));
      }
    }

    const totalSupportArea = rawSupporters.reduce((s, r) => s + r.overlapAreaMm2, 0);
    const isOnFloor = target.z <= tol;
    const supportRatio = isOnFloor ? 1 : Math.min(1, totalSupportArea / targetArea);

    const supporters: SupportContributor[] = rawSupporters.map((r) => {
      const areaShare = totalSupportArea > 0 ? r.overlapAreaMm2 / totalSupportArea : 0;
      const loadShareKg =
        target.weightKg == null ? null : Math.round(target.weightKg * areaShare * 100) / 100;
      return {
        placement: r.placement,
        overlapAreaMm2: r.overlapAreaMm2,
        areaShare,
        loadShareKg,
      };
    });

    return { supportRatio, isOnFloor, supporters, supported };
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

  public getAllPlacements(): Placement[] {
    return this.placements;
  }

  public dispose(): void {
    this.disposeMeshes();
  }

  private writeSolidInstance(idx: number, x: number, y: number, z: number, l: number, w: number, h: number): void {
    if (!this.solidMesh) return;
    const [px, py, pz] = toThreePosition(x, y, z, l, w, h);
    const [sx, sy, sz] = toThreeSize(l, w, h);
    this.dummy.position.set(px, py, pz);
    // 严格 1:1 真实尺寸，禁止缩小！
    this.dummy.scale.set(Math.max(0.001, sx), Math.max(0.001, sy), Math.max(0.001, sz));
    this.dummy.updateMatrix();
    this.solidMesh.setMatrixAt(idx, this.dummy.matrix);
    this.writeEdgeBox(idx, px, py, pz, sx, sy, sz);
  }

  private writeGhostInstance(idx: number, x: number, y: number, z: number, l: number, w: number, h: number): void {
    if (!this.ghostMesh) return;
    const [px, py, pz] = toThreePosition(x, y, z, l, w, h);
    const [sx, sy, sz] = toThreeSize(l, w, h);
    this.dummy.position.set(px, py, pz);
    this.dummy.scale.set(Math.max(0.001, sx), Math.max(0.001, sy), Math.max(0.001, sz));
    this.dummy.updateMatrix();
    this.ghostMesh.setMatrixAt(idx, this.dummy.matrix);
  }

  private writeEdgeBox(idx: number, cx: number, cy: number, cz: number, sx: number, sy: number, sz: number): void {
    if (!this.edgePositions) return;
    const hx = sx / 2;
    const hy = sy / 2;
    const hz = sz / 2;
    const x0 = cx - hx, x1 = cx + hx;
    const y0 = cy - hy, y1 = cy + hy;
    const z0 = cz - hz, z1 = cz + hz;

    const base = idx * 72;
    const arr = this.edgePositions;
    let o = base;
    const seg = (ax: number, ay: number, az: number, bx: number, by: number, bz: number) => {
      arr[o++] = ax; arr[o++] = ay; arr[o++] = az;
      arr[o++] = bx; arr[o++] = by; arr[o++] = bz;
    };
    // 底面 4 条
    seg(x0, y0, z0, x1, y0, z0);
    seg(x1, y0, z0, x1, y0, z1);
    seg(x1, y0, z1, x0, y0, z1);
    seg(x0, y0, z1, x0, y0, z0);
    // 顶面 4 条
    seg(x0, y1, z0, x1, y1, z0);
    seg(x1, y1, z0, x1, y1, z1);
    seg(x1, y1, z1, x0, y1, z1);
    seg(x0, y1, z1, x0, y1, z0);
    // 竖边 4 条
    seg(x0, y0, z0, x0, y1, z0);
    seg(x1, y0, z0, x1, y1, z0);
    seg(x1, y0, z1, x1, y1, z1);
    seg(x0, y0, z1, x0, y1, z1);
  }

  private clearEdgeBox(idx: number): void {
    if (!this.edgePositions) return;
    this.edgePositions.fill(0, idx * 72, idx * 72 + 72);
  }

  private markEdgesDirty(): void {
    if (!this.edgeLines) return;
    const attr = this.edgeLines.geometry.getAttribute('position') as THREE.BufferAttribute;
    attr.needsUpdate = true;
  }

  private createOutlineBox(p: Placement, hex: number, scaleMult = 1.008): THREE.LineSegments {
    const [px, py, pz] = toThreePosition(p.x, p.y, p.z, p.l, p.w, p.h);
    const [sx, sy, sz] = toThreeSize(p.l, p.w, p.h);
    const box = new THREE.BoxGeometry(sx * scaleMult, sy * scaleMult, sz * scaleMult);
    const edges = new THREE.EdgesGeometry(box);
    box.dispose();
    const lines = new THREE.LineSegments(
      edges,
      new THREE.LineBasicMaterial({ color: hex, depthTest: false }),
    );
    lines.position.set(px, py, pz);
    lines.renderOrder = 15;
    return lines;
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

    const dimColor = new THREE.Color('#cbd5e1');
    const confirmColor = new THREE.Color('#22c55e');

    for (let i = 0; i < this.placements.length; i++) {
      const p = this.placements[i];
      if (this.confirmingIds.has(p.id)) {
        this.solidMesh.setColorAt(i, confirmColor);
      } else if (this.highlightedItemCode && p.itemCode !== this.highlightedItemCode) {
        this.solidMesh.setColorAt(i, dimColor);
      } else {
        this.solidMesh.setColorAt(i, colorForPlacement(p, this.colorMode, maxW, maxStep, this.statusMap));
      }
    }
    if (this.solidMesh.instanceColor) {
      this.solidMesh.instanceColor.needsUpdate = true;
    }
  }

  private rebuildSelectionMeshes(): void {
    this.clearSelectionGroup();
    for (const id of this.selectedIds) {
      const p = this.getPlacementById(id);
      if (p) {
        this.selectionGroup.add(this.createOutlineBox(p, this.highlightColor, 1.01));
      }
    }
  }

  private clearSelectionGroup(): void {
    while (this.selectionGroup.children.length > 0) {
      const child = this.selectionGroup.children[0] as THREE.LineSegments;
      this.selectionGroup.remove(child);
      child.geometry.dispose();
      (child.material as THREE.Material).dispose();
    }
  }

  private clearSupportGroup(): void {
    while (this.supportGroup.children.length > 0) {
      const child = this.supportGroup.children[0] as THREE.LineSegments;
      this.supportGroup.remove(child);
      child.geometry.dispose();
      (child.material as THREE.Material).dispose();
    }
  }

  private clearHoverMesh(): void {
    if (this.hoverMesh) {
      this.group.remove(this.hoverMesh);
      this.hoverMesh.geometry.dispose();
      (this.hoverMesh.material as THREE.Material).dispose();
      this.hoverMesh = null;
    }
  }

  private disposeMeshes(): void {
    this.clearSelectionGroup();
    this.clearSupportGroup();
    this.clearHoverMesh();
    if (this.solidMesh) {
      this.group.remove(this.solidMesh);
      this.solidMesh.geometry.dispose();
      (this.solidMesh.material as THREE.Material).dispose();
      this.solidMesh = null;
    }
    if (this.ghostMesh) {
      this.group.remove(this.ghostMesh);
      (this.ghostMesh.material as THREE.Material).dispose();
      this.ghostMesh = null;
    }
    if (this.edgeLines) {
      this.group.remove(this.edgeLines);
      this.edgeLines.geometry.dispose();
      (this.edgeLines.material as THREE.Material).dispose();
      this.edgeLines = null;
      this.edgePositions = null;
    }
  }
}
