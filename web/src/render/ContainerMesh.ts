import * as THREE from 'three';
import type { ContainerDisplayMode, ContainerType } from '../types';
import { MM_TO_M, toThreePoint, toThreePosition, toThreeSize } from './coords';

export interface ContainerVisualHandles {
  root: THREE.Group;
  applyOptions: (opts: {
    mode: ContainerDisplayMode;
    showGrid: boolean;
    showAxes: boolean;
    showDimensions: boolean;
    dimArrow?: boolean;
  }) => void;
}

function makeTextSprite(text: string, color = '#1e293b', bg = 'rgba(255,255,255,0.88)'): THREE.Sprite {
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d');
  const fontSize = 26;
  const padX = 14;
  const padY = 8;
  if (ctx) {
    ctx.font = `600 ${fontSize}px Inter, "Microsoft YaHei", sans-serif`;
    const metrics = ctx.measureText(text);
    const w = Math.ceil(metrics.width + padX * 2);
    const h = fontSize + padY * 2;
    canvas.width = w;
    canvas.height = h;
    ctx.font = `600 ${fontSize}px Inter, "Microsoft YaHei", sans-serif`;
    ctx.fillStyle = bg;
    ctx.beginPath();
    ctx.roundRect(0, 0, w, h, 8);
    ctx.fill();
    ctx.strokeStyle = 'rgba(100,116,139,0.4)';
    ctx.lineWidth = 2;
    ctx.stroke();
    ctx.fillStyle = color;
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'center';
    ctx.fillText(text, w / 2, h / 2 + 1);
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  const mat = new THREE.SpriteMaterial({ map: tex, transparent: true, depthTest: false });
  const sprite = new THREE.Sprite(mat);
  const aspect = canvas.width / Math.max(1, canvas.height);
  sprite.scale.set(0.32 * aspect, 0.32, 1);
  sprite.renderOrder = 20;
  return sprite;
}

/**
 * v2.3 集装箱轻量化工程模型（第 11 章）：
 * - 地板 (#CBD5E1)、半透明侧壁 (#94A3B8 12%)、后壁 (#94A3B8 10%)、可隐藏顶板、框架 (#64748B)
 * - 绿色真实箱门开口轮廓 (#16A34A) 与门外装入方向箭头
 * - 支持 5 种显示模式：FRAME / TRANSPARENT / SOLID / FLOOR_ONLY / HIDDEN
 * - 支持网格、业务坐标轴、外侧长宽高与门框尺寸标注
 */
export function buildContainerVisual(c: ContainerType): ContainerVisualHandles {
  const root = new THREE.Group();
  root.name = 'container-root';

  const [sl, sh, sw] = toThreeSize(c.lengthMm, c.widthMm, c.heightMm);
  const [cx, cy, cz] = toThreePosition(0, 0, 0, c.lengthMm, c.widthMm, c.heightMm);

  // 1. 地板 (#CBD5E1)
  const floorGeo = new THREE.PlaneGeometry(sl, sw);
  const floorMat = new THREE.MeshStandardMaterial({
    color: 0xcbd5e1,
    roughness: 0.9,
    metalness: 0.04,
    side: THREE.DoubleSide,
  });
  const floor = new THREE.Mesh(floorGeo, floorMat);
  floor.rotation.x = -Math.PI / 2;
  floor.position.set(cx, -0.002, cz);
  root.add(floor);

  // 2. 框架线 (#64748B)
  const boxGeo = new THREE.BoxGeometry(sl, sh, sw);
  const edges = new THREE.EdgesGeometry(boxGeo);
  const frameMat = new THREE.LineBasicMaterial({ color: 0x64748b, transparent: true, opacity: 0.95 });
  const frame = new THREE.LineSegments(edges, frameMat);
  frame.position.set(cx, cy, cz);
  root.add(frame);
  boxGeo.dispose();

  // 3. 左右侧壁、后壁、顶板
  const wallsGroup = new THREE.Group();
  const sideWallMat = new THREE.MeshStandardMaterial({
    color: 0x94a3b8,
    transparent: true,
    opacity: 0.12,
    depthWrite: false,
    side: THREE.DoubleSide,
    roughness: 0.85,
  });
  const backWallMat = new THREE.MeshStandardMaterial({
    color: 0x94a3b8,
    transparent: true,
    opacity: 0.1,
    depthWrite: false,
    side: THREE.DoubleSide,
    roughness: 0.85,
  });
  const roofMat = new THREE.MeshStandardMaterial({
    color: 0x94a3b8,
    transparent: true,
    opacity: 0.08,
    depthWrite: false,
    side: THREE.DoubleSide,
  });

  // 左壁 (y = 0 -> three z = 0)
  const leftWall = new THREE.Mesh(new THREE.PlaneGeometry(sl, sh), sideWallMat);
  leftWall.position.set(cx, cy, 0.001);
  wallsGroup.add(leftWall);

  // 右壁 (y = W -> three z = -sw)
  const rightWall = new THREE.Mesh(new THREE.PlaneGeometry(sl, sh), sideWallMat);
  rightWall.position.set(cx, cy, -sw - 0.001);
  wallsGroup.add(rightWall);

  // 后壁 (x = 0 -> three x = 0)
  const backWall = new THREE.Mesh(new THREE.PlaneGeometry(sw, sh), backWallMat);
  backWall.rotation.y = Math.PI / 2;
  backWall.position.set(-0.001, cy, cz);
  wallsGroup.add(backWall);

  // 顶板（默认隐藏，SOLID 模式显示）
  const roof = new THREE.Mesh(new THREE.PlaneGeometry(sl, sw), roofMat);
  roof.rotation.x = Math.PI / 2;
  roof.position.set(cx, sh + 0.001, cz);
  roof.visible = false;
  wallsGroup.add(roof);

  root.add(wallsGroup);

  // 4. 地面 500mm 网格线
  const gridMat = new THREE.LineBasicMaterial({ color: 0x94a3b8, transparent: true, opacity: 0.38 });
  const gridPts: number[] = [];
  for (let x = 0; x <= c.lengthMm; x += 500) {
    gridPts.push(...toThreePoint(x, 0, 0), ...toThreePoint(x, c.widthMm, 0));
  }
  for (let y = 0; y <= c.widthMm; y += 500) {
    gridPts.push(...toThreePoint(0, y, 0), ...toThreePoint(c.lengthMm, y, 0));
  }
  const gridGeo = new THREE.BufferGeometry();
  gridGeo.setAttribute('position', new THREE.Float32BufferAttribute(gridPts, 3));
  const gridLines = new THREE.LineSegments(gridGeo, gridMat);
  root.add(gridLines);

  // 5. 箱门真实开口轮廓（§11.4 绿色 #16A34A，位于 X = L）
  const doorGroup = new THREE.Group();
  const doorMinY = (c.widthMm - c.doorWidthMm) / 2;
  const doorMaxY = (c.widthMm + c.doorWidthMm) / 2;
  const dP1 = toThreePoint(c.lengthMm, doorMinY, 0);
  const dP2 = toThreePoint(c.lengthMm, doorMaxY, 0);
  const dP3 = toThreePoint(c.lengthMm, doorMaxY, c.doorHeightMm);
  const dP4 = toThreePoint(c.lengthMm, doorMinY, c.doorHeightMm);
  const doorGeo = new THREE.BufferGeometry();
  doorGeo.setAttribute(
    'position',
    new THREE.Float32BufferAttribute([...dP1, ...dP2, ...dP2, ...dP3, ...dP3, ...dP4, ...dP4, ...dP1], 3),
  );
  const doorLines = new THREE.LineSegments(doorGeo, new THREE.LineBasicMaterial({ color: 0x16a34a }));
  doorGroup.add(doorLines);

  // 门外装入方向绿色箭头（§11.5）
  const arrowStart = new THREE.Vector3(...toThreePoint(c.lengthMm + 1100, c.widthMm / 2, 120));
  const arrowDir = new THREE.Vector3(-1, 0, 0);
  const arrow = new THREE.ArrowHelper(arrowDir, arrowStart, 900 * MM_TO_M, 0x16a34a, 220 * MM_TO_M, 140 * MM_TO_M);
  doorGroup.add(arrow);

  const doorTag = makeTextSprite('装入口 ←', '#16803d', 'rgba(240,253,244,0.92)');
  doorTag.position.set(...toThreePoint(c.lengthMm + 700, c.widthMm / 2, 420));
  doorGroup.add(doorTag);
  root.add(doorGroup);

  // 6. 业务坐标系辅助轴（原点 (0,0,0)：X 红指向箱门，Y 绿指向右壁，Z 蓝指向上方）
  const axesGroup = new THREE.Group();
  const axisLen = Math.min(1.2, Math.max(0.5, sh * 0.45));
  const axX = new THREE.ArrowHelper(new THREE.Vector3(1, 0, 0), new THREE.Vector3(0, 0.01, 0), axisLen, 0xef4444, 0.12, 0.07);
  const axY = new THREE.ArrowHelper(new THREE.Vector3(0, 0, -1), new THREE.Vector3(0, 0.01, 0), axisLen, 0x22c55e, 0.12, 0.07);
  const axZ = new THREE.ArrowHelper(new THREE.Vector3(0, 1, 0), new THREE.Vector3(0, 0.01, 0), axisLen, 0x3b82f6, 0.12, 0.07);
  axesGroup.add(axX, axY, axZ);
  root.add(axesGroup);

  // 7. 外侧尺寸标注（§11.7）
  const dimsGroup = new THREE.Group();
  const lenSprite = makeTextSprite(`内长 ${c.lengthMm}mm`);
  lenSprite.position.set(...toThreePoint(c.lengthMm / 2, -260, 40));
  const widSprite = makeTextSprite(`内宽 ${c.widthMm}mm`);
  widSprite.position.set(...toThreePoint(-260, c.widthMm / 2, 40));
  const hgtSprite = makeTextSprite(`内高 ${c.heightMm}mm`);
  hgtSprite.position.set(...toThreePoint(-220, -220, c.heightMm / 2));
  const doorSprite = makeTextSprite(`门 ${c.doorWidthMm}×${c.doorHeightMm}mm`, '#16803d', 'rgba(240,253,244,0.9)');
  doorSprite.position.set(...toThreePoint(c.lengthMm + 160, c.widthMm / 2, c.doorHeightMm + 220));
  dimsGroup.add(lenSprite, widSprite, hgtSprite, doorSprite);
  root.add(dimsGroup);

  const applyOptions: ContainerVisualHandles['applyOptions'] = (opts) => {
    const hidden = opts.mode === 'HIDDEN';
    root.visible = !hidden;
    if (hidden) return;

    floor.visible = opts.mode !== 'FRAME';
    frame.visible = opts.mode !== 'FLOOR_ONLY';
    doorGroup.visible = opts.mode !== 'FLOOR_ONLY';
    gridLines.visible = opts.showGrid;
    axesGroup.visible = opts.showAxes;
    dimsGroup.visible = opts.showDimensions;

    if (opts.mode === 'TRANSPARENT') {
      wallsGroup.visible = true;
      sideWallMat.opacity = 0.12;
      sideWallMat.transparent = true;
      sideWallMat.depthWrite = false;
      backWallMat.opacity = 0.1;
      backWallMat.transparent = true;
      backWallMat.depthWrite = false;
      roof.visible = false;
    } else if (opts.mode === 'SOLID') {
      wallsGroup.visible = true;
      sideWallMat.opacity = 0.85;
      sideWallMat.transparent = true;
      sideWallMat.depthWrite = true;
      backWallMat.opacity = 0.85;
      backWallMat.transparent = true;
      backWallMat.depthWrite = true;
      roof.visible = true;
    } else {
      wallsGroup.visible = false;
    }

    arrow.visible = !opts.dimArrow;
    doorTag.visible = !opts.dimArrow;
  };

  return { root, applyOptions };
}
