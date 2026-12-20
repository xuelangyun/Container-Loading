import { describe, expect, it } from 'vitest';
import { getDoorCameraPose, toBusinessPoint, toThreePoint, toThreePosition, toThreeSize } from './coords';

describe('CoordinateMapper v2.0 (§3.4)', () => {
  it('maps business (x,y,z) to three.js (x,z,-y) and inverse matches', () => {
    const [tx, ty, tz] = toThreePoint(1000, 600, 500);
    expect(tx).toBeCloseTo(1.0);
    expect(ty).toBeCloseTo(0.5);
    expect(tz).toBeCloseTo(-0.6);

    const [bx, by, bz] = toBusinessPoint(tx, ty, tz);
    expect(bx).toBeCloseTo(1000);
    expect(by).toBeCloseTo(600);
    expect(bz).toBeCloseTo(500);
  });

  it('computes box center and size correctly', () => {
    expect(toThreePosition(0, 0, 0, 1000, 600, 500)).toEqual([0.5, 0.25, -0.3]);
    expect(toThreeSize(1000, 600, 500)).toEqual([1.0, 0.5, 0.6]);
  });

  it('preserves left-right direction when viewing from door (+X looking toward -X)', () => {
    // 站在箱门外 (X > L) 面向箱内 (-X)，相机上方向为 +Y(three)
    // forward = (-1, 0, 0), up = (0, 1, 0) => camera right = forward x up = (0, 0, -1)
    // 业务左壁 y=0 -> three z=0；业务右壁 y=W -> three z=-W
    // 因此右壁位于 camera right (+0, 0, -W) 方向，与物理左右完全一致！
    const L = 5898, W = 2352, H = 2393;
    const pose = getDoorCameraPose(L, W, H);
    expect(pose.position[0]).toBeGreaterThan(L * 0.001);

    const leftWall = toThreePoint(0, 0, 0);
    const rightWall = toThreePoint(0, W, 0);
    // camera right vector is (0, 0, -1), so dot(rightWall - leftWall, cameraRight) > 0
    const dotRight = (rightWall[2] - leftWall[2]) * -1;
    expect(dotRight).toBeGreaterThan(0);
  });
});
