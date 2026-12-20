package solver

// tryPlaceBlock 在启用 blockBuild 时，尝试在同一排/同一步沿 Y 方向连续紧凑放置同类同朝向货物。
// 每次单件仍严格经过全部硬约束（边界、重叠、支撑、承压、可达性、总载重）。
func tryPlaceBlock(
	st *decodeState,
	first expandedItem,
	rest []expandedItem,
	cand orientCandidate,
	startX, startY, startZ int,
	maxInBlock int,
) int {
	if maxInBlock <= 1 || len(rest) == 0 {
		return 0
	}
	placedExtra := 0
	curY := startY + cand.W
	for i := 0; i < len(rest) && placedExtra < maxInBlock-1; i++ {
		it := rest[i]
		if it.Code != first.Code {
			break
		}
		if st.canPlaceAt(it, cand, startX, curY, startZ) {
			st.commitPlace(it, cand, startX, curY, startZ)
			placedExtra++
			curY += cand.W
		} else {
			break
		}
	}
	return placedExtra
}
