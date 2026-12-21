import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { TransformControls } from 'three/examples/jsm/controls/TransformControls.js';
import type {
  CameraPreset,
  ColorMode,
  ContainerDisplayMode,
  ContainerType,
  HoverInfo,
  Issue,
  PathDisplayMode,
  Plan,
  Placement,
  RuleConfig,
  ThemeMode,
} from '../types';
import type { ActiveMotionItem, InstanceOverride } from '../anim/AnimationController';
import { CargoRenderer, type LayerFilterMode, type SupportAnalysis } from './CargoRenderer';
import { buildContainerVisual, type ContainerVisualHandles } from './ContainerMesh';
import { MM_TO_M, toThreePosition } from './coords';
import { CogRenderer, PathRenderer } from './SceneOverlays';

export interface SceneCallbacks {
  onPick?: (p: Placement | null, additive: boolean) => void;
  onHover?: (info: HoverInfo | null) => void;
  onUserOrbit?: () => void;
  onDragStart?: (p: Placement) => void;
  onDragChange?: (p: Placement) => void;
  onDragEnd?: (p: Placement) => void;
}

interface CameraTween {
  startPos: THREE.Vector3;
  endPos: THREE.Vector3;
  startTarget: THREE.Vector3;
  endTarget: THREE.Vector3;
  startUp: THREE.Vector3;
  endUp: THREE.Vector3;
  startTime: number;
  durationMs: number;
}

/**
 * v2.3 three.js 渲染层统一入口（第 10–16 章、第 21 章）：
 * - FOV 42° + 动态包围球适应算法 (padding 1.15) + 6 预设视角 300ms 平滑过渡
 * - 步骤级相机平滑跟随 (350ms) + 用户操作即时接管 (FOLLOW -> FREE)
 * - 5 种集装箱显示模式、1:1 真实尺寸货物 + 批量边线、重心 3D 球与投影、装入路径与目标虚线框
 * - 悬停节流拾取、4px 点击/拖动区分、Ctrl/Shift 多选、双击货物聚焦/空白复位、3D 单件拖拽微调
 */
export class SceneManager {
  private containerEl: HTMLElement;
  private renderer: THREE.WebGLRenderer;
  private scene: THREE.Scene;
  private camera: THREE.PerspectiveCamera;
  private controls: OrbitControls;
  private transformControls: TransformControls;
  private dragAnchor = new THREE.Object3D();

  private containerVisual: ContainerVisualHandles | null = null;
  private cargoRenderer = new CargoRenderer();
  private cogRenderer = new CogRenderer();
  private pathRenderer = new PathRenderer();

  private currentContainer: ContainerType | null = null;
  private currentRules: RuleConfig | null = null;
  private containerMode: ContainerDisplayMode = 'TRANSPARENT';
  private showGrid = true;
  private showAxes = true;
  private showDimensions = true;

  private editMode = false;
  private snapMm = 10;
  private isDragging = false;
  private justFinishedDrag = false;
  private editingPlacement: Placement | null = null;
  private syncingAnchor = false;

  private clipPlaneX = new THREE.Plane(new THREE.Vector3(-1, 0, 0), 100);
  private clipPlaneY = new THREE.Plane(new THREE.Vector3(0, 0, 1), 100);
  private clipPlaneZ = new THREE.Plane(new THREE.Vector3(0, -1, 0), 100);

  private raycaster = new THREE.Raycaster();
  private pointer = new THREE.Vector2();
  private pointerDownPos = { x: 0, y: 0 };
  private lastHoverTs = 0;
  private lastHoveredId: string | null = null;

  private cameraTween: CameraTween | null = null;
  private programmaticMove = false;
  private rafId: number | null = null;
  private needsRender = true;
  private paused = false;
  private hidden = typeof document !== 'undefined' && document.hidden;
  private resizeObs: ResizeObserver;
  private callbacks: SceneCallbacks;

  constructor(containerEl: HTMLElement, callbacks: SceneCallbacks = {}) {
    this.containerEl = containerEl;
    this.callbacks = callbacks;

    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color('#EEF2F6');

    const w = Math.max(1, containerEl.clientWidth);
    const h = Math.max(1, containerEl.clientHeight);
    // §14.1 默认 FOV = 42°
    this.camera = new THREE.PerspectiveCamera(42, w / h, 0.05, 300);
    this.camera.position.set(12, 8, 8);

    this.renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: false });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.renderer.setSize(w, h);
    this.renderer.localClippingEnabled = true;
    containerEl.appendChild(this.renderer.domElement);

    // 柔和工业风三点照明
    const hemi = new THREE.HemisphereLight(0xffffff, 0xcbd5e1, 0.95);
    hemi.position.set(0, 20, 0);
    this.scene.add(hemi);

    const dir = new THREE.DirectionalLight(0xffffff, 0.85);
    dir.position.set(16, 24, 14);
    this.scene.add(dir);

    const dir2 = new THREE.DirectionalLight(0xe2e8f0, 0.42);
    dir2.position.set(-14, 10, -16);
    this.scene.add(dir2);

    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.08;
    // §14.7 防止相机钻入地面
    this.controls.maxPolarAngle = Math.PI * 0.495;
    this.controls.addEventListener('start', () => {
      if (!this.programmaticMove) {
        this.cameraTween = null;
        this.callbacks.onUserOrbit?.();
      }
      this.requestRender();
    });
    this.controls.addEventListener('change', this.handleControlsChange);

    // 3D 单件拖拽控制器（Three.js r176）
    this.scene.add(this.dragAnchor);
    this.transformControls = new TransformControls(this.camera, this.renderer.domElement);
    this.transformControls.setMode('translate');
    this.transformControls.setSpace('world');
    this.transformControls.setSize(0.85);
    this.transformControls.enabled = false;
    const tcHelper = this.transformControls.getHelper();
    tcHelper.visible = false;
    this.scene.add(tcHelper);

    this.transformControls.addEventListener('change', this.handleControlsChange);

    this.transformControls.addEventListener('dragging-changed', (ev) => {
      const dragging = Boolean((ev as { value?: boolean }).value);
      this.controls.enabled = !dragging;
      this.isDragging = dragging;
      if (dragging && this.editingPlacement) {
        this.callbacks.onDragStart?.({ ...this.editingPlacement });
      } else if (!dragging) {
        this.justFinishedDrag = true;
        window.setTimeout(() => {
          this.justFinishedDrag = false;
        }, 80);
        if (this.editingPlacement) {
          this.callbacks.onDragEnd?.({ ...this.editingPlacement });
        }
      }
      this.requestRender();
    });

    this.transformControls.addEventListener('objectChange', () => {
      if (this.syncingAnchor || !this.editMode || !this.isDragging || !this.editingPlacement || !this.currentContainer) {
        return;
      }
      const p = this.editingPlacement;
      const { lengthMm: L, widthMm: W, heightMm: H } = this.currentContainer;

      const rawX = this.dragAnchor.position.x / MM_TO_M - p.l / 2;
      const rawZ = this.dragAnchor.position.y / MM_TO_M - p.h / 2;
      const rawY = -this.dragAnchor.position.z / MM_TO_M - p.w / 2;

      const snap = (v: number) => Math.round(v / this.snapMm) * this.snapMm;
      const nx = Math.max(-500, Math.min(L + 500, snap(rawX)));
      const ny = Math.max(-500, Math.min(W + 500, snap(rawY)));
      const nz = Math.max(0, Math.min(H + 500, snap(rawZ)));

      const [sx, sy, sz] = toThreePosition(nx, ny, nz, p.l, p.w, p.h);
      this.syncingAnchor = true;
      this.dragAnchor.position.set(sx, sy, sz);
      this.syncingAnchor = false;

      if (nx === p.x && ny === p.y && nz === p.z) return;
      this.editingPlacement = { ...p, x: nx, y: ny, z: nz };
      this.cargoRenderer.updatePlacement(this.editingPlacement);
      this.callbacks.onDragChange?.({ ...this.editingPlacement });
      this.requestRender();
    });

    this.scene.add(this.cargoRenderer.getGroup());
    this.scene.add(this.cogRenderer.getGroup());
    this.scene.add(this.pathRenderer.getGroup());

    const dom = this.renderer.domElement;
    dom.addEventListener('pointerdown', this.handlePointerDown);
    dom.addEventListener('pointerup', this.handlePointerUp);
    dom.addEventListener('pointermove', this.handlePointerMove);
    dom.addEventListener('pointerleave', this.handlePointerLeave);
    dom.addEventListener('dblclick', this.handleDoubleClick);
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', this.handleVisibilityChange);
    }

    this.resizeObs = new ResizeObserver(() => this.handleResize());
    this.resizeObs.observe(containerEl);

    this.requestRender();
  }

  public requestRender(): void {
    this.needsRender = true;
    if (!this.paused && !this.hidden && this.rafId === null) {
      this.rafId = requestAnimationFrame(this.renderFrame);
    }
  }

  public renderNow(): void {
    this.controls.update();
    this.renderer.render(this.scene, this.camera);
    this.needsRender = false;
  }

  public setPaused(paused: boolean): void {
    if (this.paused === paused) return;
    this.paused = paused;
    if (paused) {
      if (this.rafId !== null) {
        cancelAnimationFrame(this.rafId);
        this.rafId = null;
      }
    } else {
      this.requestRender();
    }
  }

  public setTheme(theme: ThemeMode): void {
    this.scene.background = new THREE.Color(theme === 'dark' ? '#111827' : '#EEF2F6');
    this.requestRender();
  }

  public loadPlan(plan: Plan, restoreCamera?: { position: [number, number, number]; target: [number, number, number] }): void {
    this.currentContainer = plan.container;
    this.currentRules = plan.rules;
    this.detachGizmo();
    this.pathRenderer.clear();

    if (this.containerVisual) {
      this.scene.remove(this.containerVisual.root);
      this.disposeGroup(this.containerVisual.root);
      this.containerVisual = null;
    }

    this.containerVisual = buildContainerVisual(plan.container);
    this.containerVisual.applyOptions({
      mode: this.containerMode,
      showGrid: this.showGrid,
      showAxes: this.showAxes,
      showDimensions: this.showDimensions,
    });
    this.scene.add(this.containerVisual.root);

    // 动态相机最小/最大距离限制（§14.1）
    const diag = Math.hypot(plan.container.lengthMm, plan.container.widthMm, plan.container.heightMm) * MM_TO_M;
    this.controls.minDistance = Math.max(0.5, diag * 0.12);
    this.controls.maxDistance = Math.max(15, diag * 8);

    this.setClipping(1, 1, 1);
    this.cargoRenderer.loadPlacements(plan.placements, plan.issues || []);
    this.cogRenderer.update(plan.container, plan.rules, plan.summary?.cog ?? null);

    if (restoreCamera) {
      this.camera.up.set(0, 1, 0);
      this.camera.position.set(...restoreCamera.position);
      this.controls.target.set(...restoreCamera.target);
      this.controls.update();
      this.requestRender();
    } else {
      this.setCameraPreset('ISO', false);
    }
  }

  public setContainerDisplayOptions(opts: {
    mode?: ContainerDisplayMode;
    showGrid?: boolean;
    showAxes?: boolean;
    showDimensions?: boolean;
    dimArrow?: boolean;
  }): void {
    if (opts.mode !== undefined) this.containerMode = opts.mode;
    if (opts.showGrid !== undefined) this.showGrid = opts.showGrid;
    if (opts.showAxes !== undefined) this.showAxes = opts.showAxes;
    if (opts.showDimensions !== undefined) this.showDimensions = opts.showDimensions;
    this.containerVisual?.applyOptions({
      mode: this.containerMode,
      showGrid: this.showGrid,
      showAxes: this.showAxes,
      showDimensions: this.showDimensions,
      dimArrow: opts.dimArrow,
    });
    this.requestRender();
  }

  public setShowEdges(show: boolean): void {
    this.cargoRenderer.setShowEdges(show);
    this.requestRender();
  }

  public setShowCog(show: boolean): void {
    this.cogRenderer.setVisible(show);
    this.requestRender();
  }

  public updateCog(cog: { x: number; y: number; z: number } | null): void {
    if (this.currentContainer && this.currentRules) {
      this.cogRenderer.update(this.currentContainer, this.currentRules, cog);
      this.requestRender();
    }
  }

  public setPathOptions(pathMode: PathDisplayMode, showTargetOutline: boolean): void {
    this.pathRenderer.setOptions(pathMode, showTargetOutline);
    this.requestRender();
  }

  public updateActiveMotion(activeItems: ActiveMotionItem[]): void {
    this.pathRenderer.updateActiveMotion(activeItems);
    this.containerVisual?.applyOptions({
      mode: this.containerMode,
      showGrid: this.showGrid,
      showAxes: this.showAxes,
      showDimensions: this.showDimensions,
      dimArrow: activeItems.length > 0,
    });
    this.requestRender();
  }

  public previewPlacementPath(placement: Placement | null): void {
    if (!this.currentContainer) return;
    this.pathRenderer.previewSinglePlacement(this.currentContainer.lengthMm, placement);
    this.requestRender();
  }

  public highlightSupportRelations(itemId: string | null): SupportAnalysis {
    const res = this.cargoRenderer.highlightSupportRelations(itemId);
    this.requestRender();
    return res;
  }

  public setFilterState(highlightedItemCode: string | null, hiddenItemCodes: string[]): void {
    this.cargoRenderer.setFilterState(highlightedItemCode, hiddenItemCodes);
    this.requestRender();
  }

  public setIsolatedIds(ids: string[] | null): void {
    this.cargoRenderer.setIsolatedIds(ids);
    this.requestRender();
  }

  public setLayerFilter(z: number | null, mode: LayerFilterMode): void {
    this.cargoRenderer.setLayerFilter(z, mode);
    this.requestRender();
  }

  public getCanvas(): HTMLCanvasElement {
    return this.renderer.domElement;
  }

  public setEditMode(enabled: boolean): void {
    this.editMode = enabled;
    if (!enabled) {
      this.detachGizmo();
      this.cargoRenderer.setHighlightColor(0xfacc15);
    } else if (this.editingPlacement) {
      this.attachGizmo(this.editingPlacement);
    }
    this.requestRender();
  }

  public setSnapMm(snapMm: number): void {
    this.snapMm = Math.max(1, Math.round(snapMm));
  }

  public setCompletedStep(step: number, overrides?: Map<string, InstanceOverride> | null): void {
    this.cargoRenderer.setCompletedStep(step, overrides ?? null);
    this.requestRender();
  }

  public setColorMode(mode: ColorMode): void {
    this.cargoRenderer.setColorMode(mode);
    this.requestRender();
  }

  public setGhostMode(enabled: boolean): void {
    this.cargoRenderer.setGhostMode(enabled);
    this.requestRender();
  }

  public setSelectedIds(ids: string[], highlightColor?: number): void {
    this.cargoRenderer.setSelectedIds(ids, highlightColor);
    const primaryId = ids.length === 1 ? ids[0] : null;
    if (!primaryId) {
      this.editingPlacement = null;
      this.detachGizmo();
      this.requestRender();
      return;
    }
    const p = this.cargoRenderer.getPlacementById(primaryId);
    this.editingPlacement = p ? { ...p } : null;
    if (this.editMode && this.editingPlacement) {
      this.attachGizmo(this.editingPlacement);
    } else {
      this.detachGizmo();
    }
    this.requestRender();
  }

  public setSelected(itemId: string | null, highlightColor?: number): void {
    this.setSelectedIds(itemId ? [itemId] : [], highlightColor);
  }

  public syncEditedPlacement(p: Placement, issues?: Issue[], highlightColor?: number): void {
    this.cargoRenderer.updatePlacement(p, issues, highlightColor);
    if (this.editingPlacement?.id === p.id) {
      this.editingPlacement = { ...p };
      if (this.editMode) {
        const [px, py, pz] = toThreePosition(p.x, p.y, p.z, p.l, p.w, p.h);
        this.syncingAnchor = true;
        this.dragAnchor.position.set(px, py, pz);
        this.syncingAnchor = false;
      }
    }
    this.requestRender();
  }

  public syncAllPlacements(
    placements: Placement[],
    issues: Issue[] = [],
    selectedId?: string | null,
    highlightColor?: number,
  ): void {
    this.cargoRenderer.replacePlacements(placements, issues, highlightColor);
    this.setSelected(selectedId ?? null, highlightColor);
  }

  public setIssues(issues: Issue[]): void {
    this.cargoRenderer.setIssues(issues);
    this.requestRender();
  }

  public setHighlightColor(hex: number): void {
    this.cargoRenderer.setHighlightColor(hex);
    this.requestRender();
  }

  public setClipping(rx: number, ry: number, rz: number): void {
    const c = this.currentContainer;
    if (!c) return;
    const L = c.lengthMm * MM_TO_M;
    const W = c.widthMm * MM_TO_M;
    const H = c.heightMm * MM_TO_M;

    const activePlanes: THREE.Plane[] = [];
    if (rx < 0.999) {
      this.clipPlaneX.set(new THREE.Vector3(-1, 0, 0), L * rx + 0.005);
      activePlanes.push(this.clipPlaneX);
    }
    if (ry < 0.999) {
      this.clipPlaneY.set(new THREE.Vector3(0, 0, 1), W * ry + 0.005);
      activePlanes.push(this.clipPlaneY);
    }
    if (rz < 0.999) {
      this.clipPlaneZ.set(new THREE.Vector3(0, -1, 0), H * rz + 0.005);
      activePlanes.push(this.clipPlaneZ);
    }
    this.cargoRenderer.setClippingPlanes(activePlanes);
    this.requestRender();
  }

  /** §14.8 保守球体适配公式计算最佳观察距离 */
  private computeFitDistance(radius: number, padding = 1.15): number {
    const vFov = THREE.MathUtils.degToRad(this.camera.fov);
    const hFov = 2 * Math.atan(Math.tan(vFov / 2) * this.camera.aspect);
    const minFov = Math.min(vFov, hFov);
    return (radius / Math.max(0.1, Math.sin(minFov / 2))) * padding;
  }

  /** §14.3 6 大预设视角 + 300ms 平滑过渡 */
  public setCameraPreset(preset: CameraPreset, animate = true): void {
    const c = this.currentContainer;
    if (!c) return;
    const L = c.lengthMm * MM_TO_M;
    const W = c.widthMm * MM_TO_M;
    const H = c.heightMm * MM_TO_M;

    const center = new THREE.Vector3(L / 2, H / 2, -W / 2);
    const radius = Math.hypot(L, W, H) / 2;
    const D = this.computeFitDistance(radius, 1.15);

    let dir = new THREE.Vector3(1, 0.85, 1);
    let endUp = new THREE.Vector3(0, 1, 0);

    switch (preset) {
      case 'ISO':
        dir.set(1, 0.85, 1);
        break;
      case 'DOOR':
        // §14.4 从箱门外沿 -X 看向箱内（左侧小 Y，右侧大 Y，无镜像）
        dir.set(1, 0.14, 0);
        break;
      case 'INSIDE':
        dir.set(-1, 0.16, 0);
        break;
      case 'LEFT':
        dir.set(0, 0.12, 1);
        break;
      case 'RIGHT':
        dir.set(0, 0.12, -1);
        break;
      case 'TOP':
        // §14.5 俯视，轻微偏移避免 OrbitControls 极点锁死
        dir.set(0.01, 1, 0);
        endUp.set(-1, 0, 0);
        break;
    }

    dir.normalize();
    const endPos = center.clone().addScaledVector(dir, D);
    if (endPos.y < 0.2 && preset !== 'TOP') endPos.y = Math.max(0.4, H * 0.55);

    if (!animate) {
      this.cameraTween = null;
      this.programmaticMove = true;
      this.camera.up.copy(endUp);
      this.camera.position.copy(endPos);
      this.controls.target.copy(center);
      this.controls.update();
      this.programmaticMove = false;
      this.requestRender();
      return;
    }

    this.startCameraTween(endPos, center, endUp, 300);
  }

  /** §21.2 步骤级相机平滑跟随（350ms），聚焦当前步骤货物包围盒 + 箱门入口区域 */
  public focusOnStep(placements: Placement[]): void {
    const c = this.currentContainer;
    if (!c || placements.length === 0) return;

    let minX = Infinity, minY = Infinity, minZ = Infinity;
    let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
    for (const p of placements) {
      minX = Math.min(minX, p.x);
      minY = Math.min(minY, p.y);
      minZ = Math.min(minZ, p.z);
      maxX = Math.max(maxX, p.x + p.l);
      maxY = Math.max(maxY, p.y + p.w);
      maxZ = Math.max(maxZ, p.z + p.h);
    }

    const cx = ((minX + maxX) / 2) * MM_TO_M;
    const cy = ((minZ + maxZ) / 2) * MM_TO_M;
    const cz = -((minY + maxY) / 2) * MM_TO_M;
    const target = new THREE.Vector3(cx, cy, cz);

    const spanL = (Math.max(maxX, c.lengthMm + 600) - minX) * MM_TO_M;
    const spanW = Math.max(c.widthMm * MM_TO_M, (maxY - minY) * MM_TO_M);
    const spanH = Math.max(c.heightMm * MM_TO_M, (maxZ - minZ) * MM_TO_M);
    const radius = Math.hypot(spanL, spanW, spanH) * 0.42;
    const dist = this.computeFitDistance(Math.max(1.2, radius), 1.15);

    // 上层货物提高观察俯角（§21.3）
    const elev = minZ > 0 ? 0.72 : 0.48;
    const dir = new THREE.Vector3(0.95, elev, 0.65).normalize();
    const endPos = target.clone().addScaledVector(dir, dist);
    this.startCameraTween(endPos, target, new THREE.Vector3(0, 1, 0), 350);
  }

  /** 双击货物聚焦 */
  public focusOnPlacement(p: Placement): void {
    const [tx, ty, tz] = toThreePosition(p.x, p.y, p.z, p.l, p.w, p.h);
    const target = new THREE.Vector3(tx, ty, tz);
    const radius = Math.hypot(p.l, p.w, p.h) * MM_TO_M * 0.65;
    const dist = Math.max(1.4, this.computeFitDistance(radius, 1.45));
    const dir = this.camera.position.clone().sub(this.controls.target);
    if (dir.lengthSq() < 0.001) dir.set(1, 0.7, 1);
    dir.normalize();
    const endPos = target.clone().addScaledVector(dir, dist);
    if (endPos.y < 0.25) endPos.y = 0.45;
    this.startCameraTween(endPos, target, new THREE.Vector3(0, 1, 0), 300);
  }

  public zoomBy(factor: number): void {
    const offset = this.camera.position.clone().sub(this.controls.target);
    const nextLen = THREE.MathUtils.clamp(offset.length() * factor, this.controls.minDistance, this.controls.maxDistance);
    offset.setLength(nextLen);
    this.startCameraTween(
      this.controls.target.clone().add(offset),
      this.controls.target.clone(),
      this.camera.up.clone(),
      180,
    );
  }

  public getCameraPose(): { position: [number, number, number]; target: [number, number, number] } {
    return {
      position: [this.camera.position.x, this.camera.position.y, this.camera.position.z],
      target: [this.controls.target.x, this.controls.target.y, this.controls.target.z],
    };
  }

  public captureDataURL(): string {
    this.renderer.render(this.scene, this.camera);
    return this.renderer.domElement.toDataURL('image/png');
  }

  /** §25.2 四视角合页截图导出（等轴测 / 俯视 / 左侧 / 箱门），导出后无损恢复用户原视角 */
  public captureFourViewDataURL(): string {
    const prevPos = this.camera.position.clone();
    const prevTarget = this.controls.target.clone();
    const prevUp = this.camera.up.clone();
    const prevTween = this.cameraTween;
    this.cameraTween = null;

    const views: { preset: CameraPreset; label: string }[] = [
      { preset: 'ISO', label: '等轴测视图 (ISO)' },
      { preset: 'TOP', label: '俯视图 (TOP)' },
      { preset: 'LEFT', label: '左侧视图 (LEFT)' },
      { preset: 'DOOR', label: '箱门视图 (DOOR)' },
    ];

    const cellW = 960;
    const cellH = 540;
    const comp = document.createElement('canvas');
    comp.width = cellW * 2;
    comp.height = cellH * 2;
    const ctx = comp.getContext('2d')!;
    ctx.fillStyle = '#eef2f6';
    ctx.fillRect(0, 0, comp.width, comp.height);

    views.forEach((v, idx) => {
      this.setCameraPreset(v.preset, false);
      this.renderer.render(this.scene, this.camera);

      const col = idx % 2;
      const row = Math.floor(idx / 2);
      const x = col * cellW;
      const y = row * cellH;

      const src = this.renderer.domElement;
      const scale = Math.min(cellW / Math.max(1, src.width), cellH / Math.max(1, src.height));
      const dw = src.width * scale;
      const dh = src.height * scale;
      ctx.drawImage(src, x + (cellW - dw) / 2, y + (cellH - dh) / 2, dw, dh);

      // 分隔边框与角标
      ctx.strokeStyle = '#94a3b8';
      ctx.lineWidth = 2;
      ctx.strokeRect(x, y, cellW, cellH);

      ctx.fillStyle = 'rgba(15, 23, 42, 0.78)';
      ctx.fillRect(x + 12, y + 12, 210, 34);
      ctx.fillStyle = '#ffffff';
      ctx.font = '600 18px "Microsoft YaHei", "PingFang SC", sans-serif';
      ctx.textBaseline = 'middle';
      ctx.fillText(v.label, x + 22, y + 29);
    });

    // 恢复用户原始相机位姿
    this.programmaticMove = true;
    this.camera.position.copy(prevPos);
    this.controls.target.copy(prevTarget);
    this.camera.up.copy(prevUp);
    this.controls.update();
    this.programmaticMove = false;
    this.cameraTween = prevTween;
    this.renderer.render(this.scene, this.camera);

    return comp.toDataURL('image/png');
  }

  public dispose(): void {
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    this.resizeObs.disconnect();
    this.controls.removeEventListener('change', this.handleControlsChange);
    this.transformControls.removeEventListener('change', this.handleControlsChange);
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', this.handleVisibilityChange);
    }
    const dom = this.renderer.domElement;
    dom.removeEventListener('pointerdown', this.handlePointerDown);
    dom.removeEventListener('pointerup', this.handlePointerUp);
    dom.removeEventListener('pointermove', this.handlePointerMove);
    dom.removeEventListener('pointerleave', this.handlePointerLeave);
    dom.removeEventListener('dblclick', this.handleDoubleClick);
    this.detachGizmo();
    this.transformControls.dispose();
    this.controls.dispose();
    this.cargoRenderer.dispose();
    this.cogRenderer.dispose();
    this.pathRenderer.clear();
    if (this.containerVisual) this.disposeGroup(this.containerVisual.root);
    this.renderer.dispose();
    if (dom.parentNode === this.containerEl) {
      this.containerEl.removeChild(dom);
    }
  }

  private startCameraTween(endPos: THREE.Vector3, endTarget: THREE.Vector3, endUp: THREE.Vector3, durationMs: number): void {
    this.cameraTween = {
      startPos: this.camera.position.clone(),
      endPos,
      startTarget: this.controls.target.clone(),
      endTarget,
      startUp: this.camera.up.clone(),
      endUp,
      startTime: performance.now(),
      durationMs,
    };
    this.requestRender();
  }

  private attachGizmo(p: Placement): void {
    const [px, py, pz] = toThreePosition(p.x, p.y, p.z, p.l, p.w, p.h);
    this.syncingAnchor = true;
    this.dragAnchor.position.set(px, py, pz);
    this.syncingAnchor = false;
    this.transformControls.attach(this.dragAnchor);
    this.transformControls.enabled = true;
    this.transformControls.getHelper().visible = true;
  }

  private detachGizmo(): void {
    this.transformControls.detach();
    this.transformControls.enabled = false;
    this.transformControls.getHelper().visible = false;
  }

  private pickAtEvent(ev: PointerEvent | MouseEvent): Placement | null {
    const solid = this.cargoRenderer.getSolidMesh();
    if (!solid) return null;
    const rect = this.renderer.domElement.getBoundingClientRect();
    this.pointer.x = ((ev.clientX - rect.left) / rect.width) * 2 - 1;
    this.pointer.y = -((ev.clientY - rect.top) / rect.height) * 2 + 1;
    this.raycaster.setFromCamera(this.pointer, this.camera);
    const hits = this.raycaster.intersectObject(solid, false);
    if (hits.length > 0 && hits[0].instanceId !== undefined) {
      return this.cargoRenderer.getPlacementByInstanceId(hits[0].instanceId);
    }
    return null;
  }

  private handlePointerDown = (ev: PointerEvent): void => {
    this.pointerDownPos = { x: ev.clientX, y: ev.clientY };
  };

  private handlePointerUp = (ev: PointerEvent): void => {
    if (this.isDragging || this.justFinishedDrag || ev.button !== 0) return;
    // §14.6 区分点击与拖动（阈值 4px）
    const dist = Math.hypot(ev.clientX - this.pointerDownPos.x, ev.clientY - this.pointerDownPos.y);
    if (dist > 4) return;
    const hit = this.pickAtEvent(ev);
    const additive = ev.ctrlKey || ev.metaKey || ev.shiftKey;
    this.callbacks.onPick?.(hit, additive);
  };

  private handleControlsChange = (): void => {
    this.requestRender();
  };

  private handleVisibilityChange = (): void => {
    this.hidden = document.hidden;
    if (this.hidden) {
      if (this.rafId !== null) {
        cancelAnimationFrame(this.rafId);
        this.rafId = null;
      }
    } else if (!this.paused && (this.needsRender || this.cameraTween !== null)) {
      this.requestRender();
    }
  };

  private handlePointerMove = (ev: PointerEvent): void => {
    if (this.isDragging || this.paused) return;
    const now = performance.now();
    // §15.1 悬停节流拾取（约 30Hz）
    if (now - this.lastHoverTs < 32) return;
    this.lastHoverTs = now;

    const hit = this.pickAtEvent(ev);
    const nextHoverId = hit?.id ?? null;
    if (nextHoverId !== this.lastHoveredId) {
      this.lastHoveredId = nextHoverId;
      this.cargoRenderer.setHovered(nextHoverId);
      this.renderer.domElement.style.cursor = hit ? 'pointer' : 'grab';
      this.requestRender();
    }
    if (hit) {
      const rect = this.containerEl.getBoundingClientRect();
      this.callbacks.onHover?.({
        placement: hit,
        screenX: ev.clientX - rect.left,
        screenY: ev.clientY - rect.top,
      });
    } else {
      this.callbacks.onHover?.(null);
    }
  };

  private handlePointerLeave = (): void => {
    if (this.lastHoveredId !== null) {
      this.lastHoveredId = null;
      this.cargoRenderer.setHovered(null);
      this.requestRender();
    }
    this.callbacks.onHover?.(null);
  };

  private handleDoubleClick = (ev: MouseEvent): void => {
    if (this.isDragging) return;
    const hit = this.pickAtEvent(ev);
    if (hit) {
      this.focusOnPlacement(hit);
    } else {
      this.setCameraPreset('ISO', true);
    }
  };

  private handleResize(): void {
    const w = Math.max(1, this.containerEl.clientWidth);
    const h = Math.max(1, this.containerEl.clientHeight);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(w, h);
    this.requestRender();
  }

  /** 按需渲染循环：仅在相机阻尼/缓动、动画播放或场景脏标记变化时执行 WebGL 绘制，静止与 2D 模式下零空转 */
  private renderFrame = (): void => {
    this.rafId = null;
    if (this.paused || this.hidden) return;

    let keepRunning = false;
    if (this.cameraTween) {
      const t = Math.min(1, (performance.now() - this.cameraTween.startTime) / this.cameraTween.durationMs);
      const u = 1 - Math.pow(1 - t, 3);
      this.programmaticMove = true;
      this.camera.position.lerpVectors(this.cameraTween.startPos, this.cameraTween.endPos, u);
      this.controls.target.lerpVectors(this.cameraTween.startTarget, this.cameraTween.endTarget, u);
      this.camera.up.lerpVectors(this.cameraTween.startUp, this.cameraTween.endUp, u).normalize();
      if (t >= 1) {
        this.cameraTween = null;
      } else {
        keepRunning = true;
      }
      this.controls.update();
      this.programmaticMove = false;
    } else {
      const dampingMoved = this.controls.update();
      if (dampingMoved) {
        keepRunning = true;
      }
    }

    this.needsRender = false;
    this.renderer.render(this.scene, this.camera);

    if (keepRunning || this.needsRender) {
      this.rafId = requestAnimationFrame(this.renderFrame);
    }
  };

  private disposeGroup(g: THREE.Group): void {
    g.traverse((obj) => {
      if ((obj as THREE.Mesh).geometry) (obj as THREE.Mesh).geometry.dispose();
      const mat = (obj as THREE.Mesh).material;
      if (Array.isArray(mat)) {
        mat.forEach((m) => {
          (m as THREE.SpriteMaterial).map?.dispose();
          m.dispose();
        });
      } else if (mat) {
        (mat as THREE.SpriteMaterial).map?.dispose();
        mat.dispose();
      }
    });
  }
}
