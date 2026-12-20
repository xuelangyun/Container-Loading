package solver

// IsReachableFromDoor 使用 Uniform Grid 检查候选位置 [x, x+l]×[y, y+w]×[z, z+h]
// 沿 -X 从箱门(X=L)直线推入时，扫掠体 [x, L]×[y, y+w]×[z, z+h] 是否被已装入货物阻挡（E08）。
func (idx *boxIndex) IsReachableFromDoor(x, y, z, l, w, h, containerL int) bool {
	if len(idx.boxes) == 0 {
		return true
	}
	y2, z2 := y+w, z+h
	sweepLen := containerL - x
	if sweepLen <= 0 {
		return false
	}
	cx1, cx2 := cellRange(x, sweepLen)
	cy1, cy2 := cellRange(y, w)
	cz1, cz2 := cellRange(z, h)
	stamp := idx.nextStamp()

	for cx := cx1; cx <= cx2; cx++ {
		for cy := cy1; cy <= cy2; cy++ {
			for cz := cz1; cz <= cz2; cz++ {
				for _, id := range idx.grid[gridKey{cx, cy, cz}] {
					if idx.visited[id] == stamp {
						continue
					}
					idx.visited[id] = stamp
					b := &idx.boxes[id]
					if b.x+b.l > x && b.x < containerL &&
						b.y < y2 && b.y+b.w > y &&
						b.z < z2 && b.z+b.h > z {
						return false
					}
				}
			}
		}
	}
	return true
}
