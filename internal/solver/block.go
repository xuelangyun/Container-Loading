package solver

import "container-packing/internal/model"

// sameBlockAttr 判断两件货物是否满足 §19.4 同类成块属性一致条件。
func sameBlockAttr(a, b expandedItem) bool {
	if a.Code != b.Code || a.OrigL != b.OrigL || a.OrigW != b.OrigW || a.OrigH != b.OrigH {
		return false
	}
	if a.LevelTag != b.LevelTag || a.Priority != b.Priority ||
		a.GroupCode != b.GroupCode || a.UnloadSeq != b.UnloadSeq {
		return false
	}
	if !int64PtrEq(a.WeightG, b.WeightG) || !int64PtrEq(a.MaxLoadG, b.MaxLoadG) {
		return false
	}
	return true
}

func int64PtrEq(a, b *int64) bool {
	if a == nil && b == nil {
		return true
	}
	if a == nil || b == nil {
		return false
	}
	return *a == *b
}

// computeBlockBounds 根据 §19.5-19.7 计算在可用空间内允许的最大三维成块维度 (nx, ny, nz)。
func computeBlockBounds(
	first expandedItem,
	cand orientCandidate,
	avail EmptySpace,
	sameCount int,
	remWeightG int64,
	hasMaxWeight bool,
) (nxMax, nyMax, nzMax int) {
	if sameCount <= 1 || cand.L <= 0 || cand.W <= 0 || cand.H <= 0 {
		return 1, 1, 1
	}
	nxMax = avail.L / cand.L
	nyMax = avail.W / cand.W
	nzMax = avail.H / cand.H
	if nxMax < 1 {
		nxMax = 1
	}
	if nyMax < 1 {
		nyMax = 1
	}
	if nzMax < 1 {
		nzMax = 1
	}

	// §19.6: TOP 货物禁止垂直成块（nz 必须为 1）
	if first.LevelTag == model.LevelTop {
		nzMax = 1
	}

	// §19.7: 同类内部垂直承压预检查
	if nzMax > 1 && first.MaxLoadG != nil {
		if first.WeightG != nil && *first.WeightG > 0 {
			maxLayers := int(*first.MaxLoadG/(*first.WeightG)) + 1
			if maxLayers < 1 {
				maxLayers = 1
			}
			if nzMax > maxLayers {
				nzMax = maxLayers
			}
		} else if *first.MaxLoadG == 0 {
			nzMax = 1
		}
	}

	// 限制受剩余载重约束
	if hasMaxWeight && first.WeightG != nil && *first.WeightG > 0 {
		maxByWt := int(remWeightG / (*first.WeightG))
		if maxByWt < sameCount {
			sameCount = maxByWt
		}
	}
	if sameCount < 1 {
		return 1, 1, 1
	}
	if nxMax > sameCount {
		nxMax = sameCount
	}
	if nyMax > sameCount {
		nyMax = sameCount
	}
	if nzMax > sameCount {
		nzMax = sameCount
	}
	return nxMax, nyMax, nzMax
}

// tryCommitBlockTransactional 以事务方式尝试在 (startX, startY, startZ) 放置 nx×ny×nz 同类块（首件已放入）。
// 按 ix(深->浅) -> iz(低->高) -> iy(左->右) 展开，确保每件满足支撑与门道可达；
// 若任一件失败，完整回滚状态并返回 false（§19.10 / ALG-T040）。
func tryCommitBlockTransactional(
	st *decodeState,
	rest []expandedItem,
	cand orientCandidate,
	startX, startY, startZ int,
	nx, ny, nz int,
) (int, bool) {
	needExtra := nx*ny*nz - 1
	if needExtra <= 0 || needExtra > len(rest) {
		return 0, false
	}
	snap := st.Clone()
	idx := 0
	for ix := 0; ix < nx; ix++ {
		for iz := 0; iz < nz; iz++ {
			for iy := 0; iy < ny; iy++ {
				if ix == 0 && iy == 0 && iz == 0 {
					continue // 首件已在外部提交
				}
				it := rest[idx]
				px := startX + ix*cand.L
				py := startY + iy*cand.W
				pz := startZ + iz*cand.H
				if !st.canPlaceAt(it, cand, px, py, pz) {
					st.Restore(snap)
					return 0, false
				}
				st.commitPlace(it, cand, px, py, pz)
				idx++
			}
		}
	}
	return idx, true
}

// tryPlaceBlock 在启用 blockBuild 时，在首件已放置于 (startX, startY, startZ) 后，
// 按 §19 依次尝试 3D 规则块 / 2D 层 / 1D 连续排，保证完整事务性回滚与硬约束。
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

	// 统计紧随其后的属性完全一致的同类货物数量
	sameCount := 1
	for i := 0; i < len(rest) && sameCount < maxInBlock; i++ {
		if !sameBlockAttr(first, rest[i]) {
			break
		}
		sameCount++
	}
	if sameCount <= 1 {
		return 0
	}

	avail, foundEMS := st.ems.FindEnclosingSpace(startX, startY, startZ, cand.L, cand.W, cand.H)
	if !foundEMS {
		avail = EmptySpace{
			X: startX,
			Y: startY,
			Z: startZ,
			L: st.bounds.maxX - startX,
			W: st.bounds.maxY - startY,
			H: st.bounds.maxZ - startZ,
		}
	}
	remWt := st.maxWeightG - st.totalWeightG
	nxMax, nyMax, nzMax := computeBlockBounds(first, cand, avail, sameCount, remWt, st.maxWeightG > 0)

	// 生成剪枝后的高质量候选块尺寸（§19.8）：优先单排(Y) -> 整层(Y×Z) -> 规则块(X×Y×Z)
	type dim3 struct{ nx, ny, nz int }
	trials := make([]dim3, 0, 6)
	addTrial := func(nx, ny, nz int) {
		if nx < 1 || ny < 1 || nz < 1 {
			return
		}
		total := nx * ny * nz
		if total <= 1 || total > sameCount {
			return
		}
		for _, t := range trials {
			if t.nx == nx && t.ny == ny && t.nz == nz {
				return
			}
		}
		trials = append(trials, dim3{nx, ny, nz})
	}

	// 1. 按 §21A.4 / v2.5 优先生成同型号垂直货柱(1, 1, nz) 与满层垂直整排(1, ny, nz)，再扩展为规则块/单排
	if nyMax > 1 && nzMax > 1 {
		nz := minInt(nzMax, sameCount)
		ny := minInt(nyMax, sameCount/nz)
		if ny >= 1 && nz >= 1 {
			addTrial(1, ny, nz)
		}
		nyAlt := minInt(nyMax, sameCount)
		nzAlt := minInt(nzMax, sameCount/nyAlt)
		if nyAlt >= 1 && nzAlt >= 1 {
			addTrial(1, nyAlt, nzAlt)
		}
	}
	if nzMax > 1 {
		addTrial(1, 1, minInt(nzMax, sameCount))
	}
	if nyMax > 1 {
		addTrial(1, minInt(nyMax, sameCount), 1)
	}
	if nxMax > 1 && nyMax > 1 {
		ny := minInt(nyMax, sameCount)
		nx := minInt(nxMax, sameCount/ny)
		addTrial(nx, ny, 1)
	}

	for _, t := range trials {
		if extra, ok := tryCommitBlockTransactional(st, rest, cand, startX, startY, startZ, t.nx, t.ny, t.nz); ok {
			return extra
		}
	}

	// 回退 1：优先沿 +Z 逐件堆叠同型号垂直货柱（§21A.4）
	if nzMax > 1 {
		placedVert := 0
		curZ := startZ + cand.H
		for i := 0; i < sameCount-1 && placedVert < nzMax-1; i++ {
			it := rest[i]
			if st.canPlaceAt(it, cand, startX, startY, curZ) {
				st.commitPlace(it, cand, startX, startY, curZ)
				placedVert++
				curZ += cand.H
			} else {
				break
			}
		}
		if placedVert > 0 {
			return placedVert
		}
	}

	// 回退 2：沿 +Y 逐件尝试紧凑成排（不回滚已成功的单件）
	placedExtra := 0
	curY := startY + cand.W
	for i := 0; i < sameCount-1; i++ {
		it := rest[i]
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
