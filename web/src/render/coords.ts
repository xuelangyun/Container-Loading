/**
 * v2.0 统一坐标转换模块（§3.4）
 * 业务右手坐标系：X 指向箱门(0..L)，Y 指向右侧(0..W)，Z 向上(0..H)
 * three.js 右手坐标系：(x, y, z)_biz -> (x, z, -y)_three
 * 缩放比例：1 mm -> 0.001 m（渲染单位为米）
 */

export const MM_TO_M = 0.001;

/** 将业务点 (x, y, z)（单位 mm）转换为 three.js 坐标（单位 m） */
export function toThreePoint(x: number, y: number, z: number): [number, number, number] {
  return [x * MM_TO_M, z * MM_TO_M, -y * MM_TO_M];
}

/** 将业务长方体底角 (x,y,z) 与尺寸 (l,w,h)（单位 mm）转换为 three.js 中心位置（单位 m） */
export function toThreePosition(
  x: number,
  y: number,
  z: number,
  l: number,
  w: number,
  h: number,
): [number, number, number] {
  return [(x + l / 2) * MM_TO_M, (z + h / 2) * MM_TO_M, -(y + w / 2) * MM_TO_M];
}

/** 将业务尺寸 (l, w, h)（单位 mm）转换为 three.js BoxGeometry 尺寸 [l, h, w]（单位 m） */
export function toThreeSize(l: number, w: number, h: number): [number, number, number] {
  return [l * MM_TO_M, h * MM_TO_M, w * MM_TO_M];
}

/** 将 three.js 坐标（单位 m）逆变换回业务坐标（单位 mm） */
export function toBusinessPoint(tx: number, ty: number, tz: number): [number, number, number] {
  return [tx / MM_TO_M, -tz / MM_TO_M, ty / MM_TO_M];
}

/** 计算面向箱门（站在 X = L + D 处向 -X 看向箱内）的默认相机位置与目标点（§3.4） */
export function getDoorCameraPose(L: number, W: number, H: number): {
  position: [number, number, number];
  target: [number, number, number];
} {
  const dist = Math.max(L * 0.9, W * 2.4, H * 2.4);
  return {
    position: [(L + dist) * MM_TO_M, (H * 0.72) * MM_TO_M, -(W * 0.5) * MM_TO_M],
    target: [(L * 0.45) * MM_TO_M, (H * 0.45) * MM_TO_M, -(W * 0.5) * MM_TO_M],
  };
}
