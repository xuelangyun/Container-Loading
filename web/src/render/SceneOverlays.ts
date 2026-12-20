import * as THREE from 'three';
import type { ContainerType, PathDisplayMode, Placement, Point3D, RuleConfig } from '../types';
import type { ActiveMotionItem } from '../anim/AnimationController';
import { createLoadingPath } from '../anim/motion';
import { toThreePoint, toThreePosition, toThreeSize } from './coords';

/**
 * §23.6 重心三维展示器（CogRenderer）：
 * - 重心球（正常绿 / 接近阈值橙 / 超限红）
 * - 垂直投影虚线 + 地面重心投影点
 * - 箱体几何中心十字 + 允许重心偏移范围矩形框
 */
export class CogRenderer {
  private group = new THREE.Group();
  private visible = false;

  constructor() {
    this.group.name = 'cog-overlay';
    this.group.visible = false;
  }

  public getGroup(): THREE.Group {
    return this.group;
  }

  public setVisible(visible: boolean): void {
    this.visible = visible;
    this.group.visible = visible;
  }

  public update(container: ContainerType, rules: RuleConfig, cog: Point3D | null): void {
    this.clear();
    if (!cog) return;

    const L = container.lengthMm;
    const W = container.widthMm;
    const limX = rules?.cogLimit?.x ?? 0.1;
    const limY = rules?.cogLimit?.y ?? 0.05;

    const ratioX = Math.abs(cog.x - L / 2) / Math.max(1, L);
    const ratioY = Math.abs(cog.y - W / 2) / Math.max(1, W);
    const exceeded = ratioX > limX || ratioY > limY;
    const near = !exceeded && (ratioX > limX * 0.8 || ratioY > limY * 0.8);
    const sphereColor = exceeded ? 0xcf1322 : near ? 0xf59e0b : 0x16a34a;

    // 1. 允许偏移范围矩形框（地板 z = 0.008m）
    const minX = L * (0.5 - limX);
    const maxX = L * (0.5 + limX);
    const minY = W * (0.5 - limY);
    const maxY = W * (0.5 + limY);
    const r1 = toThreePoint(minX, minY, 8);
    const r2 = toThreePoint(maxX, minY, 8);
    const r3 = toThreePoint(maxX, maxY, 8);
    const r4 = toThreePoint(minX, maxY, 8);
    const rectGeo = new THREE.BufferGeometry().setFromPoints([
      new THREE.Vector3(...r1),
      new THREE.Vector3(...r2),
      new THREE.Vector3(...r3),
      new THREE.Vector3(...r4),
      new THREE.Vector3(...r1),
    ]);
    const rectLine = new THREE.Line(
      rectGeo,
      new THREE.LineDashedMaterial({ color: 0x16a34a, dashSize: 0.12, gapSize: 0.06, depthTest: false }),
    );
    rectLine.computeLineDistances();
    rectLine.renderOrder = 16;
    this.group.add(rectLine);

    // 2. 箱体几何中心十字
    const crossSize = 180;
    const c1 = toThreePoint(L / 2 - crossSize, W / 2, 10);
    const c2 = toThreePoint(L / 2 + crossSize, W / 2, 10);
    const c3 = toThreePoint(L / 2, W / 2 - crossSize, 10);
    const c4 = toThreePoint(L / 2, W / 2 + crossSize, 10);
    const crossGeo = new THREE.BufferGeometry();
    crossGeo.setAttribute('position', new THREE.Float32BufferAttribute([...c1, ...c2, ...c3, ...c4], 3));
    const crossLine = new THREE.LineSegments(
      crossGeo,
      new THREE.LineBasicMaterial({ color: 0x475569, depthTest: false }),
    );
    crossLine.renderOrder = 16;
    this.group.add(crossLine);

    // 3. 重心球体
    const [tx, ty, tz] = toThreePoint(cog.x, cog.y, cog.z);
    const sphereGeo = new THREE.SphereGeometry(0.11, 20, 20);
    const sphereMat = new THREE.MeshStandardMaterial({
      color: sphereColor,
      emissive: sphereColor,
      emissiveIntensity: 0.3,
      roughness: 0.3,
      depthTest: false,
    });
    const sphere = new THREE.Mesh(sphereGeo, sphereMat);
    sphere.position.set(tx, ty, tz);
    sphere.renderOrder = 18;
    this.group.add(sphere);

    // 4. 垂直投影虚线与地面投影点
    const projGeo = new THREE.BufferGeometry().setFromPoints([
      new THREE.Vector3(tx, ty, tz),
      new THREE.Vector3(tx, 0.01, tz),
    ]);
    const projLine = new THREE.Line(
      projGeo,
      new THREE.LineDashedMaterial({ color: sphereColor, dashSize: 0.08, gapSize: 0.05, depthTest: false }),
    );
    projLine.computeLineDistances();
    projLine.renderOrder = 17;
    this.group.add(projLine);

    const dotGeo = new THREE.CircleGeometry(0.08, 16);
    const dotMat = new THREE.MeshBasicMaterial({ color: sphereColor, side: THREE.DoubleSide, depthTest: false });
    const dot = new THREE.Mesh(dotGeo, dotMat);
    dot.rotation.x = -Math.PI / 2;
    dot.position.set(tx, 0.012, tz);
    dot.renderOrder = 17;
    this.group.add(dot);

    this.group.visible = this.visible;
  }

  public dispose(): void {
    this.clear();
  }

  private clear(): void {
    while (this.group.children.length > 0) {
      const obj = this.group.children[0] as THREE.Mesh | THREE.Line;
      this.group.remove(obj);
      obj.geometry?.dispose();
      const mat = obj.material;
      if (Array.isArray(mat)) mat.forEach((m) => m.dispose());
      else mat?.dispose();
    }
  }
}

/**
 * §21.5–21.6 装入路径预览与目标位置绿色虚线轮廓（PathRenderer）：
 * - 绘制箱门外起点 -> 垂直抬升 -> 水平滑入的中心点虚线路径
 * - 为尚未到位的货物绘制 1:1 真实尺寸的绿色虚线目标轮廓，落位后自动隐藏
 */
export class PathRenderer {
  private group = new THREE.Group();
  private pathMode: PathDisplayMode = 'OFF';
  private showTargetOutline = true;

  constructor() {
    this.group.name = 'path-overlay';
  }

  public getGroup(): THREE.Group {
    return this.group;
  }

  public setOptions(pathMode: PathDisplayMode, showTargetOutline: boolean): void {
    this.pathMode = pathMode;
    this.showTargetOutline = showTargetOutline;
  }

  /** 更新运动中的路径与目标位置轮廓 */
  public updateActiveMotion(activeItems: ActiveMotionItem[]): void {
    this.clear();
    if (activeItems.length === 0) return;

    const list = this.pathMode === 'CURRENT' ? activeItems.slice(0, 1) : activeItems;

    for (const item of activeItems) {
      if (this.showTargetOutline) {
        this.addTargetOutline(item.placement);
      }
    }

    if (this.pathMode !== 'OFF') {
      for (const item of list) {
        this.addPathLine(item.placement, item.path.start.x);
      }
    }
  }

  /** 静态预览单件选中货物的装入路径（§15.4「查看装入路径」） */
  public previewSinglePlacement(containerLengthMm: number, placement: Placement | null): void {
    this.clear();
    if (!placement) return;
    const path = createLoadingPath(containerLengthMm, placement);
    this.addPathLine(placement, path.start.x);
    this.addTargetOutline(placement);
  }

  public clear(): void {
    while (this.group.children.length > 0) {
      const obj = this.group.children[0] as THREE.Line | THREE.LineSegments;
      this.group.remove(obj);
      obj.geometry?.dispose();
      const mat = obj.material;
      if (Array.isArray(mat)) mat.forEach((m) => m.dispose());
      else mat?.dispose();
    }
  }

  private addPathLine(p: Placement, startX: number): void {
    const pts: THREE.Vector3[] = [];
    const startCenter = toThreePosition(startX, p.y, 0, p.l, p.w, p.h);
    pts.push(new THREE.Vector3(...startCenter));
    if (p.z > 0) {
      const liftCenter = toThreePosition(startX, p.y, p.z, p.l, p.w, p.h);
      pts.push(new THREE.Vector3(...liftCenter));
    }
    const targetCenter = toThreePosition(p.x, p.y, p.z, p.l, p.w, p.h);
    pts.push(new THREE.Vector3(...targetCenter));

    const geo = new THREE.BufferGeometry().setFromPoints(pts);
    const mat = new THREE.LineDashedMaterial({
      color: 0x1677ff,
      dashSize: 0.14,
      gapSize: 0.08,
      depthTest: false,
    });
    const line = new THREE.Line(geo, mat);
    line.computeLineDistances();
    line.renderOrder = 14;
    this.group.add(line);
  }

  private addTargetOutline(p: Placement): void {
    const [px, py, pz] = toThreePosition(p.x, p.y, p.z, p.l, p.w, p.h);
    const [sx, sy, sz] = toThreeSize(p.l, p.w, p.h);
    const box = new THREE.BoxGeometry(sx, sy, sz);
    const edges = new THREE.EdgesGeometry(box);
    box.dispose();
    const mat = new THREE.LineDashedMaterial({
      color: 0x16a34a,
      dashSize: 0.08,
      gapSize: 0.05,
      depthTest: false,
    });
    const segs = new THREE.LineSegments(edges, mat);
    segs.computeLineDistances();
    segs.position.set(px, py, pz);
    segs.renderOrder = 13;
    this.group.add(segs);
  }
}
