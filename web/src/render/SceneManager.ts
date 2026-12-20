import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { TransformControls } from 'three/examples/jsm/controls/TransformControls.js';
import type { ColorMode, ContainerType, Issue, Plan, Placement } from '../types';
import { CargoRenderer, type InstanceOverride } from './CargoRenderer';
import { buildContainerGroup } from './ContainerMesh';
import { getDoorCameraPose, MM_TO_M, toThreePosition } from './coords';

export type CameraPreset = 'DOOR' | 'ISO' | 'TOP' | 'SIDE';

export interface SceneCallbacks {
  onPick?: (p: Placement | null) => void;
  onUserOrbit?: () => void;
  onDragStart?: (p: Placement) => void;
  onDragChange?: (p: Placement) => void;
  onDragEnd?: (p: Placement) => void;
}

/**
 * 渲染层统一入口（不依赖 React，§15.3）。
 * 支持实例化货物渲染、X/Y/Z 剖切平面、射线拾取、3D 单件拖拽微调（TransformControls）、预设视角、高清截图与显存回收。
 */
export class SceneManager {
  private containerEl: HTMLElement;
  private renderer: THREE.WebGLRenderer;
  private scene: THREE.Scene;
  private camera: THREE.PerspectiveCamera;
  private controls: OrbitControls;
  private transformControls: TransformControls;
  private dragAnchor = new THREE.Object3D();

  private containerGroup: THREE.Group | null = null;
  private cargoRenderer = new CargoRenderer();
  private currentContainer: ContainerType | null = null;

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
  private rafId: number | null = null;
  private resizeObs: ResizeObserver;
  private callbacks: SceneCallbacks;

  constructor(containerEl: HTMLElement, callbacks: SceneCallbacks = {}) {
    this.containerEl = containerEl;
    this.callbacks = callbacks;

    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(0xf8fafc);

    const w = Math.max(1, containerEl.clientWidth);
    const h = Math.max(1, containerEl.clientHeight);
    this.camera = new THREE.PerspectiveCamera(45, w / h, 0.05, 200);
    this.camera.position.set(12, 6, -4);

    this.renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.renderer.setSize(w, h);
    this.renderer.localClippingEnabled = true;
    containerEl.appendChild(this.renderer.domElement);

    // 灯光
    const hemi = new THREE.HemisphereLight(0xffffff, 0xcbd5e1, 0.9);
    hemi.position.set(0, 20, 0);
    this.scene.add(hemi);

    const dir = new THREE.DirectionalLight(0xffffff, 0.85);
    dir.position.set(15, 22, 12);
    this.scene.add(dir);

    const dir2 = new THREE.DirectionalLight(0xe2e8f0, 0.4);
    dir2.position.set(-12, 10, -15);
    this.scene.add(dir2);

    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.08;
    this.controls.addEventListener('start', () => {
      this.callbacks.onUserOrbit?.();
    });

    // 3D 单件拖拽控制器（Three.js r176 API：需将 getHelper() 加入场景）
    this.scene.add(this.dragAnchor);
    this.transformControls = new TransformControls(this.camera, this.renderer.domElement);
    this.transformControls.setMode('translate');
    this.transformControls.setSpace('world');
    this.transformControls.setSize(0.85);
    this.transformControls.enabled = false;
    const tcHelper = this.transformControls.getHelper();
    tcHelper.visible = false;
    this.scene.add(tcHelper);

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
    });

    this.transformControls.addEventListener('objectChange', () => {
      if (this.syncingAnchor || !this.editMode || !this.isDragging || !this.editingPlacement || !this.currentContainer) {
        return;
      }
      const p = this.editingPlacement;
      const { lengthMm: L, widthMm: W, heightMm: H } = this.currentContainer;

      // Three.js (px, py, pz) -> 业务坐标 (x, y, z) mm，严格逆变换 coords.ts (x, z, -y)
      const rawX = this.dragAnchor.position.x / MM_TO_M - p.l / 2;
      const rawZ = this.dragAnchor.position.y / MM_TO_M - p.h / 2;
      const rawY = -this.dragAnchor.position.z / MM_TO_M - p.w / 2;

      const snap = (v: number) => Math.round(v / this.snapMm) * this.snapMm;
      const nx = Math.max(-500, Math.min(L + 500, snap(rawX)));
      const ny = Math.max(-500, Math.min(W + 500, snap(rawY)));
      const nz = Math.max(0, Math.min(H + 500, snap(rawZ)));

      // 将锚点对齐到吸附后的整数毫米坐标
      const [sx, sy, sz] = toThreePosition(nx, ny, nz, p.l, p.w, p.h);
      this.syncingAnchor = true;
      this.dragAnchor.position.set(sx, sy, sz);
      this.syncingAnchor = false;

      if (nx === p.x && ny === p.y && nz === p.z) return;
      this.editingPlacement = { ...p, x: nx, y: ny, z: nz };
      this.cargoRenderer.updatePlacement(this.editingPlacement);
      this.callbacks.onDragChange?.({ ...this.editingPlacement });
    });

    this.scene.add(this.cargoRenderer.getGroup());

    this.renderer.domElement.addEventListener('click', this.handleClick);
    this.resizeObs = new ResizeObserver(() => this.handleResize());
    this.resizeObs.observe(containerEl);

    this.animate();
  }

  public loadPlan(plan: Plan): void {
    this.currentContainer = plan.container;
    this.detachGizmo();
    if (this.containerGroup) {
      this.scene.remove(this.containerGroup);
      this.disposeGroup(this.containerGroup);
      this.containerGroup = null;
    }
    this.containerGroup = buildContainerGroup(plan.container);
    this.scene.add(this.containerGroup);

    this.setClipping(1, 1, 1);
    this.cargoRenderer.loadPlacements(plan.placements, plan.issues || []);
    this.setCameraPreset('ISO');
  }

  public setEditMode(enabled: boolean): void {
    this.editMode = enabled;
    if (!enabled) {
      this.detachGizmo();
      this.cargoRenderer.setHighlightColor(0xfacc15);
    } else if (this.editingPlacement) {
      this.attachGizmo(this.editingPlacement);
    }
  }

  public setSnapMm(snapMm: number): void {
    this.snapMm = Math.max(1, Math.round(snapMm));
  }

  public setCompletedStep(step: number, overrides?: Map<string, InstanceOverride> | null): void {
    this.cargoRenderer.setCompletedStep(step, overrides ?? null);
  }

  public setColorMode(mode: ColorMode): void {
    this.cargoRenderer.setColorMode(mode);
  }

  public setGhostMode(enabled: boolean): void {
    this.cargoRenderer.setGhostMode(enabled);
  }

  public setSelected(itemId: string | null, highlightColor?: number): void {
    this.cargoRenderer.setSelected(itemId, highlightColor);
    if (!itemId) {
      this.editingPlacement = null;
      this.detachGizmo();
      return;
    }
    const p = this.cargoRenderer.getPlacementById(itemId);
    this.editingPlacement = p ? { ...p } : null;
    if (this.editMode && this.editingPlacement) {
      this.attachGizmo(this.editingPlacement);
    } else {
      this.detachGizmo();
    }
  }

  /** 外部面板微调坐标/姿态/落地后同步 3D 实例、Gizmo 锚点与实时校验配色 */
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
  }

  /** 撤销/重置整箱摆放后同步 3D 实例与 Gizmo */
  public syncAllPlacements(
    placements: Placement[],
    issues: Issue[] = [],
    selectedId?: string | null,
    highlightColor?: number,
  ): void {
    this.cargoRenderer.replacePlacements(placements, issues, highlightColor);
    if (selectedId) {
      this.setSelected(selectedId, highlightColor);
    } else {
      this.setSelected(null);
    }
  }

  public setIssues(issues: Issue[]): void {
    this.cargoRenderer.setIssues(issues);
  }

  public setHighlightColor(hex: number): void {
    this.cargoRenderer.setHighlightColor(hex);
  }

  /** §10.8 X/Y/Z 剖切平面控制（参数范围 0..1，1 表示不剖切） */
  public setClipping(xRatio: number, yRatio: number, zRatio: number): void {
    if (!this.currentContainer) return;
    const { lengthMm: L, widthMm: W, heightMm: H } = this.currentContainer;
    const planes: THREE.Plane[] = [];
    if (xRatio < 0.999) {
      this.clipPlaneX.constant = L * MM_TO_M * xRatio;
      planes.push(this.clipPlaneX);
    }
    if (yRatio < 0.999) {
      this.clipPlaneY.constant = W * MM_TO_M * yRatio;
      planes.push(this.clipPlaneY);
    }
    if (zRatio < 0.999) {
      this.clipPlaneZ.constant = H * MM_TO_M * zRatio;
      planes.push(this.clipPlaneZ);
    }
    this.cargoRenderer.setClippingPlanes(planes);
  }

  public setCameraPreset(preset: CameraPreset): void {
    if (!this.currentContainer) return;
    const { lengthMm: L, widthMm: W, heightMm: H } = this.currentContainer;
    const cx = (L / 2) * MM_TO_M;
    const cy = (H / 2) * MM_TO_M;
    const cz = -(W / 2) * MM_TO_M;
    const span = Math.max(L, W, H) * MM_TO_M;

    if (preset === 'DOOR') {
      const pose = getDoorCameraPose(L, W, H);
      this.camera.position.set(...pose.position);
      this.controls.target.set(...pose.target);
    } else if (preset === 'TOP') {
      this.camera.position.set(cx, span * 1.45, cz + 0.01);
      this.controls.target.set(cx, 0, cz);
    } else if (preset === 'SIDE') {
      this.camera.position.set(cx, cy * 1.1, span * 1.15);
      this.controls.target.set(cx, cy, cz);
    } else {
      this.camera.position.set(L * MM_TO_M * 1.35, H * MM_TO_M * 1.85, W * MM_TO_M * 1.1);
      this.controls.target.set(cx, cy * 0.85, cz);
    }
    this.controls.update();
  }

  public captureDataURL(): string {
    const helper = this.transformControls.getHelper();
    const prevVis = helper.visible;
    helper.visible = false;
    this.renderer.render(this.scene, this.camera);
    const url = this.renderer.domElement.toDataURL('image/png');
    helper.visible = prevVis;
    return url;
  }

  public dispose(): void {
    if (this.rafId !== null) cancelAnimationFrame(this.rafId);
    this.resizeObs.disconnect();
    this.renderer.domElement.removeEventListener('click', this.handleClick);
    this.detachGizmo();
    this.transformControls.dispose();
    this.controls.dispose();
    this.cargoRenderer.dispose();
    if (this.containerGroup) this.disposeGroup(this.containerGroup);
    this.renderer.dispose();
    if (this.renderer.domElement.parentElement === this.containerEl) {
      this.containerEl.removeChild(this.renderer.domElement);
    }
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

  private handleResize(): void {
    const w = Math.max(1, this.containerEl.clientWidth);
    const h = Math.max(1, this.containerEl.clientHeight);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(w, h);
  }

  private handleClick = (ev: MouseEvent): void => {
    if (this.isDragging || this.justFinishedDrag) return;
    const mesh = this.cargoRenderer.getSolidMesh();
    if (!mesh) return;
    const rect = this.renderer.domElement.getBoundingClientRect();
    this.pointer.x = ((ev.clientX - rect.left) / rect.width) * 2 - 1;
    this.pointer.y = -((ev.clientY - rect.top) / rect.height) * 2 + 1;
    this.raycaster.setFromCamera(this.pointer, this.camera);
    const hits = this.raycaster.intersectObject(mesh, false);
    if (hits.length > 0 && hits[0].instanceId !== undefined) {
      const p = this.cargoRenderer.getPlacementByInstanceId(hits[0].instanceId);
      this.setSelected(p?.id ?? null);
      this.callbacks.onPick?.(p ? { ...p } : null);
    } else {
      this.setSelected(null);
      this.callbacks.onPick?.(null);
    }
  };

  private animate = (): void => {
    this.rafId = requestAnimationFrame(this.animate);
    this.controls.update();
    this.renderer.render(this.scene, this.camera);
  };

  private disposeGroup(g: THREE.Group): void {
    g.traverse((obj) => {
      if ((obj as THREE.Mesh).geometry) (obj as THREE.Mesh).geometry.dispose();
      const mat = (obj as THREE.Mesh).material;
      if (Array.isArray(mat)) mat.forEach((m) => m.dispose());
      else if (mat) mat.dispose();
    });
  }
}
