package solver

import (
	"context"
	"math"
	"sort"

	"container-packing/internal/model"
)

// compositePair 描述一组「主动降层底座 + 顶面多层封顶」的通用复合堆叠配对（kA*hA + kB*hB <= availH）。
// 例如：2×710 + 2×570 = 2560mm <= 2585mm，或 2×770 + 2×570 = 2680mm <= 2698mm，或 2×710 + 2×630 = 2680mm <= 2698mm。
type compositePair struct {
	baseGroupID int
	baseOrient  orientCandidate
	baseCols    int
	baseLayers  int // kA < mlA（主动降层）
	topGroupID  int
	topOrient   orientCandidate
	topCols     int
	topLayers   int // kB >= 1
	combHUtil   float64
	gainHUtil   float64
	score       float64
}

// findCompositePairs 扫描订单几何组，自动发现所有能显著提升垂直高度利用率的 (kA + kB) 复合堆叠对（零案例硬编码）。
func findCompositePairs(groups []*geometryGroup, bounds effectiveBounds, rules model.RuleConfig) []compositePair {
	availW := bounds.maxY - bounds.minY
	availH := bounds.maxZ - bounds.minZ
	if availW <= 0 || availH <= 0 || len(groups) < 2 {
		return nil
	}

	out := make([]compositePair, 0, 12)
	for _, gA := range groups {
		if gA.totalRem < 2 || gA.sample.LevelTag == model.LevelTop {
			continue
		}
		for _, oA := range gA.sample.Orientations {
			if oA.L <= 0 || oA.W <= 0 || oA.H <= 0 || oA.W > availW || oA.H > availH {
				continue
			}
			colsA := availW / oA.W
			if colsA < 1 {
				continue
			}
			wUtilA := float64(colsA*oA.W) / float64(availW)
			if wUtilA < 0.80 {
				continue
			}
			mlA := computeSafeVerticalLayers(gA.sample, oA, availH, gA.totalRem)
			if mlA < 2 {
				continue
			}
			soloHA := float64(mlA*oA.H) / float64(availH)
			deckW := colsA * oA.W

			// 枚举主动降层数 kA（1 .. mlA-1），以及不降层但本身是短柱的情况（kA == mlA 且有余高）
			for kA := 1; kA <= mlA; kA++ {
				zTop := kA * oA.H
				remH := availH - zTop
				if remH <= 0 {
					continue
				}
				// 对满层底座，仅当本身是短柱（剩余净高足够放顶件）时考虑；主动降层 kA < mlA 总是考虑
				for _, gB := range groups {
					if gB.id == gA.id || gB.totalRem <= 0 {
						continue
					}
					if !rules.RelaxedLayout && gB.sample.LevelTag == model.LevelBottom {
						continue
					}
					// 若非严格禁止但有承压限制，做快速单件重量剪枝
					if !rules.RelaxedLayout && gA.sample.MaxLoadG != nil && gB.sample.WeightG != nil {
						if *gB.sample.WeightG > *gA.sample.MaxLoadG {
							continue
						}
					}
					for _, oB := range gB.sample.Orientations {
						if oB.L <= 0 || oB.W <= 0 || oB.H <= 0 || oB.H > remH || oB.W > deckW {
							continue
						}
						colsB := deckW / oB.W
						if colsB < 1 {
							continue
						}
						wUtilB := float64(colsB*oB.W) / float64(deckW)
						if wUtilB < 0.72 {
							continue
						}
						kB := remH / oB.H
						if kB < 1 {
							continue
						}
						if gB.sample.LevelTag == model.LevelTop && !rules.RelaxedLayout && kB > 1 {
							kB = 1
						}
						if kB > gB.totalRem {
							kB = gB.totalRem
						}
						combH := zTop + kB*oB.H
						combHUtil := float64(combH) / float64(availH)

						mlB := computeSafeVerticalLayers(gB.sample, oB, availH, gB.totalRem)
						if mlB < 1 {
							mlB = 1
						}
						soloHB := float64(mlB*oB.H) / float64(availH)
						avgSoloH := 0.5 * (soloHA + soloHB)
						gain := combHUtil - avgSoloH

						// 必须带来明显的垂直空间收益（>= +6% 或达到 >= 93% 满高利用）
						if gain < 0.055 && combHUtil < 0.93 {
							continue
						}
						// 若底座未降层，要求至少高出纯底座 >= 15%
						if kA == mlA && combHUtil-soloHA < 0.15 {
							continue
						}
						// 优先下大上小或接近尺寸，减少跨缝悬挑
						sc := combHUtil*0.50 + gain*0.60 + wUtilA*0.25 + wUtilB*0.20
						if kB >= 2 {
							sc += 0.10
						}
						if oA.H >= oB.H {
							sc += 0.05
						}
						out = append(out, compositePair{
							baseGroupID: gA.id,
							baseOrient:  oA,
							baseCols:    colsA,
							baseLayers:  kA,
							topGroupID:  gB.id,
							topOrient:   oB,
							topCols:     colsB,
							topLayers:   kB,
							combHUtil:   combHUtil,
							gainHUtil:   gain,
							score:       sc,
						})
					}
				}
			}
		}
	}

	if len(out) == 0 {
		return nil
	}
	sort.SliceStable(out, func(i, j int) bool {
		if absFloat(out[i].score-out[j].score) > 1e-6 {
			return out[i].score > out[j].score
		}
		return out[i].combHUtil > out[j].combHUtil
	})

	// 按 (baseGroupID, topGroupID, baseLayers, topLayers) 去重，保留前 6 个最高收益组合
	seen := make(map[[4]int]bool, 8)
	dedup := make([]compositePair, 0, 6)
	for _, p := range out {
		k := [4]int{p.baseGroupID, p.topGroupID, p.baseLayers, p.topLayers}
		if seen[k] {
			continue
		}
		seen[k] = true
		dedup = append(dedup, p)
		if len(dedup) >= 6 {
			break
		}
	}
	return dedup
}

// decodeCompositeStackSingleContainer 以「主动降层复合混叠整宽块 (kA+kB)」开局，
// 在箱底先构造平整的 kA 层底座并立即用 kB 层顶件封顶（同时允许剩余顶面吸收其他兼容余件），
// 随后将剩余箱长与剩余库存无缝交给双车道/混向整宽块 + 顶面封顶 + 3D 回填完成整箱求解。
func decodeCompositeStackSingleContainer(
	ctx context.Context,
	c model.ContainerType,
	r model.RuleConfig,
	ordered []expandedItem,
	objective string,
	pair compositePair,
	extraBaseRows int,
	preferCount bool,
	maxItemsPerStep int,
) (singleBoxDecodeOutput, bool) {
	minDim := computeMinItemDim(ordered)
	st := newDecodeState(c, r, len(ordered), minDim)
	if preferCount {
		st.expScoreWeight = 0.15
	} else {
		st.expScoreWeight = 0.08
	}
	rejects := make(map[string]*rejectStats)
	b := st.bounds
	availLTotal := b.maxX - b.minX
	availW := b.maxY - b.minY
	availH := b.maxZ - b.minZ

	groups, minItemH := buildGeometryGroups(ordered, b, objective)
	if len(groups) == 0 || availLTotal <= 0 || availW <= 0 || availH <= 0 {
		return finalizeSingleBoxOutput(c, r, st, nil, rejects, maxItemsPerStep), true
	}
	if pair.baseGroupID >= len(groups) || pair.topGroupID >= len(groups) {
		return finalizeSingleBoxOutput(c, r, st, ordered, rejects, maxItemsPerStep), true
	}

	gA := groups[pair.baseGroupID]
	gB := groups[pair.topGroupID]
	oA := pair.baseOrient
	oB := pair.topOrient
	topCols := pair.topCols

	perRowA := pair.baseCols * pair.baseLayers
	if perRowA <= 0 || gA.totalRem < perRowA || gB.totalRem <= 0 {
		return finalizeSingleBoxOutput(c, r, st, ordered, rejects, maxItemsPerStep), true
	}

	// 在同高度朝向中，优先选择消化全部 gB 所需顶面纵深最小的朝向（为后续货物留出最大余深）
	deckWTarget := pair.baseCols * oA.W
	bestDepthB := math.MaxInt
	for _, candB := range gB.sample.Orientations {
		if candB.H != oB.H || candB.W <= 0 || candB.L <= 0 || candB.W > deckWTarget {
			continue
		}
		cb := deckWTarget / candB.W
		if cb < 1 {
			continue
		}
		prb := cb * pair.topLayers
		rb := (gB.totalRem + prb - 1) / prb
		dep := rb * candB.L
		if dep < bestDepthB {
			bestDepthB = dep
			oB = candB
			topCols = cb
		}
	}

	perRowB := topCols * pair.topLayers
	if perRowB <= 0 {
		return finalizeSingleBoxOutput(c, r, st, ordered, rejects, maxItemsPerStep), true
	}

	// 计算容纳全部 gB 所需的底座排数 rowsA（并允许 extraBaseRows=0..2 留出小段顶面顺带消化其他高度兼容件）
	rowsBNeed := (gB.totalRem + perRowB - 1) / perRowB
	needDepth := rowsBNeed * oB.L
	rowsA := (needDepth + oA.L - 1) / oA.L
	if rowsA < 1 {
		rowsA = 1
	}
	rowsA += extraBaseRows
	maxRowsAByStock := gA.totalRem / perRowA
	maxRowsAByLen := availLTotal / oA.L
	if rowsA > maxRowsAByStock {
		rowsA = maxRowsAByStock
	}
	if rowsA > maxRowsAByLen {
		rowsA = maxRowsAByLen
	}
	if rowsA < 1 {
		return finalizeSingleBoxOutput(c, r, st, ordered, rejects, maxItemsPerStep), true
	}

	// 阶段 1：放置 kA 层平整底座块（紧贴 b.minX, b.minY）
	deckX1 := b.minX
	deckX2 := b.minX
	deckY1 := b.minY
	deckY2 := b.minY + pair.baseCols*oA.W
	deckZ := b.minZ + pair.baseLayers*oA.H

	for ix := 0; ix < rowsA && gA.totalRem > 0; ix++ {
		px := b.minX + ix*oA.L
		for iy := 0; iy < pair.baseCols && gA.totalRem > 0; iy++ {
			py := b.minY + iy*oA.W
			needL := minInt(pair.baseLayers, gA.totalRem)
			colItems := gA.peekColumn(needL)
			placedInCol := 0
			for iz, it := range colItems {
				pz := b.minZ + iz*oA.H
				if !st.canPlaceAt(it, oA, px, py, pz) {
					break
				}
				st.commitPlace(it, oA, px, py, pz)
				placedInCol++
			}
			if placedInCol > 0 {
				_ = gA.takeColumn(placedInCol)
				if px+oA.L > deckX2 {
					deckX2 = px + oA.L
				}
			}
		}
	}

	// 阶段 2：在平整底座顶面 (deckX1..deckX2, deckY1..deckY2) @ deckZ 上放置 kB 层 gB
	deckL := deckX2 - deckX1
	deckW := deckY2 - deckY1
	topUsedEndX := deckX1
	if deckL >= oB.L && deckW >= oB.W && gB.totalRem > 0 {
		maxRowsB := deckL / oB.L
		for ix := 0; ix < maxRowsB && gB.totalRem > 0; ix++ {
			px := deckX1 + ix*oB.L
			for iy := 0; iy < topCols && gB.totalRem > 0; iy++ {
				py := deckY1 + iy*oB.W
				needL := minInt(pair.topLayers, gB.totalRem)
				colItems := gB.peekColumn(needL)
				placedInCol := 0
				for iz, it := range colItems {
					pz := deckZ + iz*oB.H
					if !st.canPlaceAt(it, oB, px, py, pz) {
						break
					}
					st.commitPlace(it, oB, px, py, pz)
					placedInCol++
				}
				if placedInCol > 0 {
					_ = gB.takeColumn(placedInCol)
					if px+oB.L > topUsedEndX {
						topUsedEndX = px + oB.L
					}
				}
			}
		}
	}

	// 阶段 2B：在底座顶面未覆盖尾部 [topUsedEndX .. deckX2] 上直接平铺其他高度兼容剩余件
	if tailL := deckX2 - topUsedEndX; tailL >= minDim && deckW >= minDim {
		remDeckH := b.maxZ - deckZ
		curTopX := topUsedEndX
		for guard := 0; guard < 8 && curTopX < deckX2; guard++ {
			availTopL := deckX2 - curTopX
			var bestG *geometryGroup
			var bestO orientCandidate
			bestNX, bestNY, bestNZ := 0, 0, 0
			bestVol := int64(0)
			for _, g := range groups {
				if g.totalRem <= 0 || (!r.RelaxedLayout && g.sample.LevelTag == model.LevelBottom) {
					continue
				}
				for _, o := range g.sample.Orientations {
					if o.L <= 0 || o.W <= 0 || o.H <= 0 || o.L > availTopL || o.W > deckW || o.H > remDeckH {
						continue
					}
					nx := availTopL / o.L
					ny := deckW / o.W
					nz := remDeckH / o.H
					if !r.RelaxedLayout && g.sample.LevelTag == model.LevelTop && nz > 1 {
						nz = 1
					}
					capCnt := minInt(nx*ny*nz, g.totalRem)
					if capCnt <= 0 {
						continue
					}
					peek := g.peekColumn(1)
					if len(peek) == 0 || !st.canPlaceAt(peek[0], o, curTopX, deckY1, deckZ) {
						continue
					}
					vol := int64(capCnt) * int64(o.L) * int64(o.W) * int64(o.H)
					if vol > bestVol {
						bestVol = vol
						bestG = g
						bestO = o
						bestNX, bestNY, bestNZ = nx, ny, nz
					}
				}
			}
			if bestG == nil {
				break
			}
			endX := curTopX
			for ix := 0; ix < bestNX && bestG.totalRem > 0; ix++ {
				px := curTopX + ix*bestO.L
				for iy := 0; iy < bestNY && bestG.totalRem > 0; iy++ {
					py := deckY1 + iy*bestO.W
					needL := minInt(bestNZ, bestG.totalRem)
					colItems := bestG.peekColumn(needL)
					placedInCol := 0
					for iz, it := range colItems {
						pz := deckZ + iz*bestO.H
						if !st.canPlaceAt(it, bestO, px, py, pz) {
							break
						}
						st.commitPlace(it, bestO, px, py, pz)
						placedInCol++
					}
					if placedInCol > 0 {
						_ = bestG.takeColumn(placedInCol)
						if px+bestO.L > endX {
							endX = px + bestO.L
						}
					}
				}
			}
			if endX <= curTopX {
				break
			}
			curTopX = endX
		}
	}
	fillFlatTopDecks(st, groups, minItemH, deckZ, !preferCount)

	// 阶段 3：在剩余箱长 [deckX2 .. b.maxX] 中继续排剩余货物的满宽块（含 0°/90° 混向超块）与双车道
	curX := deckX2
	for guard := 0; guard < 16 && curX < b.maxX; guard++ {
		if ctx.Err() != nil {
			return singleBoxDecodeOutput{}, false
		}
		remL := b.maxX - curX
		// 3A. 寻找可放满全宽（单向 >=90% 或 0°/90° 混向 >=90%）的规则块
		var bestBlk *reservedFullWidthBlock
		bestSc := -1.0
		for _, g := range groups {
			if g.totalRem <= 0 {
				continue
			}
			for _, o := range g.sample.Orientations {
				if o.L <= 0 || o.W <= 0 || o.H <= 0 || o.L > remL || o.W > availW || o.H > availH {
					continue
				}
				cols := availW / o.W
				if cols < 2 {
					continue
				}
				wUtil := float64(cols*o.W) / float64(availW)
				if wUtil < 0.90 {
					continue
				}
				ml := computeSafeVerticalLayers(g.sample, o, availH, g.totalRem)
				if ml < 1 {
					continue
				}
				perRow := cols * ml
				rows := minInt(remL/o.L, g.totalRem/perRow)
				if rows < 1 {
					continue
				}
				hUtil := float64(ml*o.H) / float64(availH)
				sc := wUtil*0.45 + hUtil*0.35 + float64(rows*perRow)/float64(maxInt(1, g.totalRem))*0.20
				if g.sample.Priority == model.PriorityMust {
					sc += 2.0
				}
				if sc > bestSc {
					bestSc = sc
					blk := reservedFullWidthBlock{
						groupID:   g.id,
						layers:    ml,
						reps:      rows,
						unitDepth: o.L,
						depthMm:   rows * o.L,
						lanes:     []fwLane{{orient: o, cols: cols, rows: 1, startY: 0}},
					}
					bestBlk = &blk
				}
			}
			if mixBlk, mixSc, mixWUtil, ok := findBestMixedOrientFWBlock(g, availW, availH, remL, preferCount); ok && mixWUtil >= 0.90 {
				if mixSc > bestSc+0.02 {
					bestSc = mixSc
					cp := mixBlk
					bestBlk = &cp
				}
			}
		}
		if bestBlk == nil {
			break
		}
		g := groups[bestBlk.groupID]
		maxRepsFit := remL / bestBlk.unitDepth
		reps := minInt(bestBlk.reps, maxRepsFit)
		placedAny := false
		for rep := 0; rep < reps && g.totalRem > 0; rep++ {
			repStartX := curX
			repMaxX := curX
			for _, ln := range bestBlk.lanes {
				for ix := 0; ix < ln.rows && g.totalRem > 0; ix++ {
					px := repStartX + ix*ln.orient.L
					if px+ln.orient.L > b.maxX {
						break
					}
					for iy := 0; iy < ln.cols && g.totalRem > 0; iy++ {
						py := b.minY + ln.startY + iy*ln.orient.W
						if py+ln.orient.W > b.maxY {
							break
						}
						needL := minInt(bestBlk.layers, g.totalRem)
						colItems := g.peekColumn(needL)
						placedInCol := 0
						for iz, it := range colItems {
							pz := b.minZ + iz*ln.orient.H
							if !st.canPlaceAt(it, ln.orient, px, py, pz) {
								break
							}
							st.commitPlace(it, ln.orient, px, py, pz)
							placedInCol++
						}
						if placedInCol > 0 {
							_ = g.takeColumn(placedInCol)
							placedAny = true
							if px+ln.orient.L > repMaxX {
								repMaxX = px + ln.orient.L
							}
						}
					}
				}
			}
			if repMaxX <= curX {
				break
			}
			curX = repMaxX
		}
		if !placedAny {
			break
		}
	}

	// 阶段 4：对所有剩余平整顶面再做两轮封顶
	for round := 0; round < 2; round++ {
		if fillFlatTopDecks(st, groups, minItemH, 0, !preferCount) == 0 {
			break
		}
	}

	// 阶段 5：剩余货物 3D EP/EMS 自由回填（严格模式走 E01-E12，自由模式走 RelaxedLayout）
	remItems := make([]expandedItem, 0)
	for _, g := range groups {
		remItems = append(remItems, g.remainingItems()...)
	}
	sort.SliceStable(remItems, func(i, j int) bool {
		a, b := remItems[i], remItems[j]
		if (a.Priority == model.PriorityMust) != (b.Priority == model.PriorityMust) {
			return a.Priority == model.PriorityMust
		}
		va := int64(a.OrigL) * int64(a.OrigW) * int64(a.OrigH)
		vb := int64(b.OrigL) * int64(b.OrigW) * int64(b.OrigH)
		if preferCount {
			if va != vb {
				return va < vb
			}
		} else {
			if va != vb {
				return va > vb
			}
		}
		if a.Code != b.Code {
			return a.Code < b.Code
		}
		return a.ItemNo < b.ItemNo
	})

	candBudget := adaptiveCandidateBudget(len(remItems))
	unplaced := make([]expandedItem, 0)
	for i, it := range remItems {
		if i&15 == 0 && ctx.Err() != nil {
			return singleBoxDecodeOutput{}, false
		}
		if len(it.Orientations) == 0 {
			unplaced = append(unplaced, it)
			continue
		}
		if st.maxWeightG > 0 && it.WeightG != nil && st.totalWeightG+*it.WeightG > st.maxWeightG {
			unplaced = append(unplaced, it)
			continue
		}
		bestFound := false
		bestScore := -math.MaxFloat64
		var bestPt Point3i
		var bestCand orientCandidate
		var bestLinks []supLink
		var bestLoad map[int]float64
		for _, cand := range it.Orientations {
			pts := st.collectHybridCandidatesForCode(it.Code, cand, candBudget)
			for _, p := range pts {
				if !st.canPlaceAt(it, cand, p.X, p.Y, p.Z) {
					continue
				}
				sc := st.scoreCandidate(it, cand, p, st.pendingSupR)
				if sc > bestScore {
					bestScore = sc
					bestFound = true
					bestPt = p
					bestCand = cand
					bestLinks = st.pendingLinks
					bestLoad = st.pendingLoad
				}
			}
		}
		if !bestFound {
			unplaced = append(unplaced, it)
			continue
		}
		st.pendingLinks = bestLinks
		st.pendingLoad = bestLoad
		st.commitPlace(it, bestCand, bestPt.X, bestPt.Y, bestPt.Z)
	}

	if preferCount && len(unplaced) > 1 {
		st, unplaced = tryTopLayerSmallForLargeSwap(c, r, st, unplaced, minDim)
	}

	return finalizeSingleBoxOutput(c, r, st, unplaced, rejects, maxItemsPerStep), true
}

// decodeCompositeStackMultiBox 支持单箱与多箱的复合层高混叠求解。
func decodeCompositeStackMultiBox(
	ctx context.Context,
	c model.ContainerType,
	r model.RuleConfig,
	ordered []expandedItem,
	objective string,
	pair compositePair,
	extraBaseRows int,
	preferCount bool,
	maxContainers int,
	maxItemsPerStep int,
) (multiBoxCandidate, bool) {
	if maxContainers < 1 {
		maxContainers = 1
	}
	remaining := ordered
	plans := make([]model.Plan, 0, maxContainers)
	mergedRej := make(map[string]*rejectStats)

	for boxNo := 1; boxNo <= maxContainers && len(remaining) > 0; boxNo++ {
		if ctx.Err() != nil {
			return multiBoxCandidate{}, false
		}
		var out singleBoxDecodeOutput
		var ok bool
		if boxNo == 1 {
			out, ok = decodeCompositeStackSingleContainer(ctx, c, r, remaining, objective, pair, extraBaseRows, preferCount, maxItemsPerStep)
		} else {
			out, ok = decodeSingleContainer(ctx, c, r, remaining, nil, true, maxItemsPerStep)
		}
		if !ok {
			return multiBoxCandidate{}, false
		}
		if r.RelaxedLayout && len(out.unplaced) > 0 && len(out.boxes) > 0 {
			out = enhanceFreeSingleBoxOutput(ctx, c, r, out, preferCount, maxItemsPerStep)
		}
		mergeRejectsInto(mergedRej, out.rejections)
		if len(out.placements) == 0 {
			break
		}
		plans = append(plans, model.Plan{
			ContainerNo: boxNo,
			Container:   c,
			Rules:       r,
			Placements:  out.placements,
		})
		remaining = out.unplaced
	}
	return recomputeMultiBoxCandidate(c, r, plans, remaining, mergedRej), true
}
