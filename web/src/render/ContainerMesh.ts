import * as THREE from 'three';
import type { ContainerType } from '../types';
import { MM_TO_M, toThreePoint, toThreePosition, toThreeSize } from './coords';

/**
 * 构建集装箱线框、底板、箱门开口（位于 X = L 一侧）及坐标基准参考。
 * 所有坐标均通过 coords.ts 统一映射：(x, y, z) -> (x, z, -y)。
 */
export function buildContainerGroup(c: ContainerType): THREE.Group {
  const group = new THREE.Group();
  group.name = 'container-root';

  const [sl, sh, sw] = toThreeSize(c.lengthMm, c.widthMm, c.heightMm);
  const [cx, cy, cz] = toThreePosition(0, 0, 0, c.lengthMm, c.widthMm, c.heightMm);

  // 1. 集装箱主外框线
  const boxGeo = new THREE.BoxGeometry(sl, sh, sw);
  const edges = new THREE.EdgesGeometry(boxGeo);
  const wire = new THREE.LineSegments(
    edges,
    new THREE.LineBasicMaterial({ color: 0x334155, transparent: true, opacity: 0.9 }),
  );
  wire.position.set(cx, cy, cz);
  group.add(wire);
  boxGeo.dispose();

  // 2. 半透明底板（z = 0）
  const floorGeo = new THREE.PlaneGeometry(sl, sw);
  const floorMat = new THREE.MeshStandardMaterial({
    color: 0xe2e8f0,
    roughness: 0.9,
    metalness: 0.05,
    side: THREE.DoubleSide,
  });
  const floor = new THREE.Mesh(floorGeo, floorMat);
  floor.rotation.x = -Math.PI / 2;
  floor.position.set(cx, -0.002, cz);
  floor.receiveShadow = true;
  group.add(floor);

  // 3. 底面 500mm 网格线
  const gridMat = new THREE.LineBasicMaterial({ color: 0xcbd5e1, transparent: true, opacity: 0.55 });
  const gridPts: number[] = [];
  for (let x = 0; x <= c.lengthMm; x += 500) {
    gridPts.push(...toThreePoint(x, 0, 0), ...toThreePoint(x, c.widthMm, 0));
  }
  for (let y = 0; y <= c.widthMm; y += 500) {
    gridPts.push(...toThreePoint(0, y, 0), ...toThreePoint(c.lengthMm, y, 0));
  }
  const gridGeo = new THREE.BufferGeometry();
  gridGeo.setAttribute('position', new THREE.Float32BufferAttribute(gridPts, 3));
  group.add(new THREE.LineSegments(gridGeo, gridMat));

  // 4. 箱门开口标记（位于 X = L，水平居中门宽 doorWidthMm，高度 doorHeightMm）
  const doorMarginY = (c.widthMm - c.doorWidthMm) / 2;
  const dP1 = toThreePoint(c.lengthMm, doorMarginY, 0);
  const dP2 = toThreePoint(c.lengthMm, doorMarginY + c.doorWidthMm, 0);
  const dP3 = toThreePoint(c.lengthMm, doorMarginY + c.doorWidthMm, c.doorHeightMm);
  const dP4 = toThreePoint(c.lengthMm, doorMarginY, c.doorHeightMm);
  const doorGeo = new THREE.BufferGeometry();
  doorGeo.setAttribute(
    'position',
    new THREE.Float32BufferAttribute([...dP1, ...dP2, ...dP2, ...dP3, ...dP3, ...dP4, ...dP4, ...dP1], 3),
  );
  const doorLines = new THREE.LineSegments(
    doorGeo,
    new THREE.LineBasicMaterial({ color: 0xf97316 }),
  );
  group.add(doorLines);

  // 5. 箱门外装入方向指示箭头（从 X = L + 1.2m 指向 X = L）
  const arrowStart = new THREE.Vector3(...toThreePoint(c.lengthMm + 1200, c.widthMm / 2, 120));
  const arrowDir = new THREE.Vector3(-1, 0, 0);
  const arrow = new THREE.ArrowHelper(arrowDir, arrowStart, 950 * MM_TO_M, 0xf97316, 220 * MM_TO_M, 140 * MM_TO_M);
  group.add(arrow);

  return group;
}
