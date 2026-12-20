package solver

// IsReachableFromDoor 检查候选位置 [x, x+l]×[y, y+w]×[z, z+h] 沿 -X 从箱门(X=L)推入时，
// 扫掠体 [x, L]×[y, y+w]×[z, z+h] 是否被已装入的货物阻挡（E08）。
func (idx *boxIndex) IsReachableFromDoor(x, y, z, l, w, h, containerL int) bool {
	y2, z2 := y+w, z+h
	for i := range idx.boxes {
		b := &idx.boxes[i]
		// 扫掠体 X:[x, containerL], Y:[y, y2], Z:[z, z2]
		if b.x+b.l > x && b.x < containerL &&
			b.y < y2 && b.y+b.w > y &&
			b.z < z2 && b.z+b.h > z {
			return false
		}
	}
	return true
}
