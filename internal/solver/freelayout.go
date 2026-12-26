package solver

import (
	"context"
	"math"
	"sort"
	"time"

	"container-packing/internal/model"
)

// buildRelaxedRules 构造自由极限参考方案使用的规则副本：
// 保留箱体内壁边界(E01)、严禁重叠(E02)、合法朝向(E06)、总载重(E11)、订单数量守恒(E13)，
// 放开直线箱门净空(E09)、装入顺序与直推阻挡(E08/E12/E14)、承压与重心凸包(E07/E10)，
// 并将最低支撑率放宽至 30%（允许跨列搭接压顶，绝不悬空）。
func buildRelaxedRules(base model.RuleConfig) model.RuleConfig {
	r := base
	r.RelaxedLayout = true
	r.AllowLiftInsideDoor = true
	if r.MinSupportRatio <= 0 || r.MinSupportRatio > 0.30 {
		r.MinSupportRatio = 0.30
	}
	r.RequireCogInSupport = false
	r.TopMustBeRaised = false
	return r
}

// solveFreeLayoutCandidate 在自由极限参考规则下运行多策略排版（复合层高混叠 + 逐层独立 2D 拼板 +
// 混向整宽块 + 非对称双车道 + 跨列搭接压顶 + 无序 3D 贴壁回填 + 多箱按层高聚类预分箱），
// 同时返回体积最优候选、件数优先候选、对应规则与必然不可装清单。
func solveFreeLayoutCandidate(
	ctx context.Context,
	req SolveRequest,
	baseSeed int64,
	budget time.Duration,
) (*multiBoxCandidate, *multiBoxCandidate, model.RuleConfig, []model.UnplacedItem) {
	relaxedRules := buildRelaxedRules(req.Rules)
	expanded, impossible := preprocessItems(req.Container, relaxedRules, req.Items)
	if len(expanded) == 0 {
		return nil, nil, relaxedRules, impossible
	}

	params := req.Params
	if params.MaxContainers < 1 || params.Mode == "SINGLE" {
		params.MaxContainers = 1
	}
	multiBox := params.Mode == "MULTI" && params.MaxContainers > 1
	maxItemsPerStep := params.MaxItemsPerStep
	if maxItemsPerStep <= 0 {
		maxItemsPerStep = relaxedRules.MaxItemsPerStep
		if maxItemsPerStep <= 0 {
			maxItemsPerStep = 12
		}
	}

	deadline := time.Now().Add(budget)
	if budget <= 0 {
		deadline = time.Now().Add(1800 * time.Millisecond)
	}
	timedOut := func() bool {
		return ctx.Err() != nil || time.Now().After(deadline)
	}

	strategies := buildHeuristicOrders(expanded, req.Container, params.Objective, baseSeed)
	if len(strategies) == 0 {
		return nil, nil, relaxedRules, impossible
	}
	bounds := computeEffectiveBounds(req.Container, relaxedRules)
	refGroups, _ := buildGeometryGroups(strategies[0], bounds, params.Objective)

	var bestVol *multiBoxCandidate
	var bestCnt *multiBoxCandidate
	consider := func(cand multiBoxCandidate) {
		if !cand.metrics.valid {
			return
		}
		if bestVol == nil || isBetterSolution(cand.metrics, bestVol.metrics, params.Objective, multiBox) {
			cp := cand
			bestVol = &cp
		}
		if bestCnt == nil || isBetterCountSolution(cand.metrics, bestCnt.metrics, multiBox) {
			cp := cand
			bestCnt = &cp
		}
	}
	isFullSingle := func() bool {
		return bestVol != nil && len(bestVol.unplaced) == 0 && len(bestVol.plans) == 1
	}

	// 0. 主动降层复合混叠货柱（kA+kB，如 2×770+2×570=2680mm、2×710+2×630=2680mm、2×710+2×570=2560mm）
	compPairs := findCompositePairs(refGroups, bounds, relaxedRules)
	for _, cp := range compPairs {
		for _, extraR := range []int{0, 1, 2} {
			if timedOut() {
				break
			}
			cand, ok := decodeCompositeStackMultiBox(ctx, req.Container, relaxedRules, strategies[0], params.Objective, cp, extraR, false, params.MaxContainers, maxItemsPerStep)
			if !ok {
				break
			}
			consider(cand)
			if isFullSingle() {
				return bestVol, bestCnt, relaxedRules, impossible
			}
		}
	}

	// 1. 升级后的双车道 + 0°/90° 混向整宽超块 + 非对称配宽 + 自由跨列搭接增强（同时支持单/多 SKU）
	dualPolicies := buildDualLanePolicies(refGroups, bounds)
	// 若单 SKU 且存在 0°/90° 混向整宽机会，也保底跑一次混向整宽优先策略
	if len(dualPolicies) == 0 {
		dualPolicies = []dualLanePolicy{
			{
				name:             "free_dual_vol",
				reserveFWBlocks:  true,
				trimFWGroupID:    -1,
				preferCount:      false,
				enableTopSwap:    true,
				leftTargetMaxW:   int(float64(bounds.maxY-bounds.minY) * 0.45),
				leftOrderMode:    0,
				rightPreferExact: true,
			},
		}
	}
	for _, dpol := range dualPolicies {
		if timedOut() {
			break
		}
		if dpol.sameModelOnly {
			continue
		}
		cand, ok := decodeFreeDualLaneMultiBox(ctx, req.Container, relaxedRules, strategies[0], params.Objective, dpol, params.MaxContainers, maxItemsPerStep)
		if !ok {
			break
		}
		consider(cand)
		if isFullSingle() {
			return bestVol, bestCnt, relaxedRules, impossible
		}
	}

	// 2. 逐层独立 2D 拼板解码器（L1 -> L2 -> L3 -> L4 逐层错位排布 + 跨列搭接>=30%，专门消化余数尾列）
	for _, lblMode := range []int{0, 1, 2} {
		if timedOut() {
			break
		}
		cand, ok := decodeFreeLayerByLayerMultiBox(ctx, req.Container, relaxedRules, strategies[0], params.Objective, lblMode, params.MaxContainers, maxItemsPerStep)
		if !ok {
			break
		}
		consider(cand)
		if isFullSingle() {
			return bestVol, bestCnt, relaxedRules, impossible
		}
	}

	// 3. 自由跨列压顶 + 2D 天际线策略（覆盖 4~5 层混合分区与 2 层底座+3 层双列压顶）
	skyPolicies := buildSkylinePolicies(refGroups, bounds, params.Objective, baseSeed, 10)
	for _, spol := range skyPolicies {
		if timedOut() {
			break
		}
		cand, ok := decodeFreeSkylineMultiBox(ctx, req.Container, relaxedRules, strategies[0], params.Objective, spol, params.MaxContainers, maxItemsPerStep)
		if !ok {
			break
		}
		consider(cand)
		if isFullSingle() {
			return bestVol, bestCnt, relaxedRules, impossible
		}
	}

	// 4. 多箱模式：按单件最大可叠层数聚类预分箱（避免 2 层超大件、3 层高件、4~5 层矮件混箱产生大顶空）
	if multiBox && !timedOut() {
		for _, mode := range []int{0, 1, 2} {
			if timedOut() {
				break
			}
			cand, ok := decodeFreeClusteredMultiBox(ctx, req.Container, relaxedRules, strategies[0], params.Objective, mode, params.MaxContainers, maxItemsPerStep)
			if !ok {
				break
			}
			consider(cand)
		}
	}

	// 5. S01 / S02 / S04 在宽松模式下的自由 3D 极值点补充探索
	for _, idx := range []int{0, 1, 3} {
		if idx >= len(strategies) || timedOut() {
			break
		}
		cand, ok := decodeMultiBoxWithOpts(
			ctx, req.Container, relaxedRules, strategies[idx], nil,
			params.MaxContainers, true, maxItemsPerStep,
			decodeOptions{expScoreWeight: 0.08},
		)
		if !ok {
			break
		}
		consider(cand)
		if isFullSingle() {
			return bestVol, bestCnt, relaxedRules, impossible
		}
	}

	return bestVol, bestCnt, relaxedRules, impossible
}

// decodeFreeDualLaneMultiBox 在自由规则下执行双车道/混向超块解码，并对每箱追加「跨列搭接压顶 + 贴壁无序 3D 回填」。
func decodeFreeDualLaneMultiBox(
	ctx context.Context,
	c model.ContainerType,
	r model.RuleConfig,
	ordered []expandedItem,
	objective string,
	pol dualLanePolicy,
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
		out, ok := decodeDualLaneSingleContainer(ctx, c, r, remaining, objective, pol, maxItemsPerStep)
		if !ok {
			return multiBoxCandidate{}, false
		}
		if len(out.unplaced) > 0 && len(out.boxes) > 0 {
			out = enhanceFreeSingleBoxOutput(ctx, c, r, out, pol.preferCount, maxItemsPerStep)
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

// decodeFreeSkylineMultiBox 在自由规则下执行 2D 天际线解码，并追加跨列搭接压顶与贴壁无序 3D 回填。
func decodeFreeSkylineMultiBox(
	ctx context.Context,
	c model.ContainerType,
	r model.RuleConfig,
	ordered []expandedItem,
	objective string,
	pol skylinePolicy,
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
		out, ok := decodeSkylineColumnSingleContainer(ctx, c, r, remaining, objective, pol, maxItemsPerStep)
		if !ok {
			return multiBoxCandidate{}, false
		}
		if len(out.unplaced) > 0 && len(out.boxes) > 0 {
			out = enhanceFreeSingleBoxOutput(ctx, c, r, out, pol.preferMaxCount, maxItemsPerStep)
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

// decodeFreeClusteredMultiBox 多箱按层高族聚类分箱（mode 0: 体积降序族优先, 1: 3层高件优先, 2: 4+层矮件优先）。
func decodeFreeClusteredMultiBox(
	ctx context.Context,
	c model.ContainerType,
	r model.RuleConfig,
	ordered []expandedItem,
	objective string,
	mode int,
	maxContainers int,
	maxItemsPerStep int,
) (multiBoxCandidate, bool) {
	bounds := computeEffectiveBounds(c, r)
	availH := maxInt(1, bounds.maxZ-bounds.minZ)

	layerBucket := func(it expandedItem) int {
		bestL := 1
		for _, o := range it.Orientations {
			if o.H > 0 {
				l := availH / o.H
				if l > bestL {
					bestL = l
				}
			}
		}
		if bestL <= 2 {
			return 2
		}
		if bestL == 3 {
			return 3
		}
		return 4
	}

	buckets := map[int][]expandedItem{}
	bucketVol := map[int]int64{}
	for _, it := range ordered {
		bk := layerBucket(it)
		buckets[bk] = append(buckets[bk], it)
		bucketVol[bk] += int64(it.OrigL) * int64(it.OrigW) * int64(it.OrigH)
	}
	keys := make([]int, 0, len(buckets))
	for k := range buckets {
		keys = append(keys, k)
	}
	sort.Slice(keys, func(i, j int) bool {
		switch mode {
		case 1:
			// 3层 -> 2层 -> 4+层
			rank := func(k int) int {
				if k == 3 {
					return 0
				}
				if k == 2 {
					return 1
				}
				return 2
			}
			return rank(keys[i]) < rank(keys[j])
		case 2:
			return keys[i] > keys[j]
		default:
			if bucketVol[keys[i]] != bucketVol[keys[j]] {
				return bucketVol[keys[i]] > bucketVol[keys[j]]
			}
			return keys[i] < keys[j]
		}
	})

	// 按层高族顺序展开，同时保留尾部跨族补缝能力
	remaining := make([]expandedItem, 0, len(ordered))
	for _, k := range keys {
		remaining = append(remaining, buckets[k]...)
	}

	plans := make([]model.Plan, 0, maxContainers)
	mergedRej := make(map[string]*rejectStats)
	for boxNo := 1; boxNo <= maxContainers && len(remaining) > 0; boxNo++ {
		if ctx.Err() != nil {
			return multiBoxCandidate{}, false
		}
		// 当前箱优先用排在最前的层高族建底，再用全部剩余货物补缝
		primaryBucket := layerBucket(remaining[0])
		primaryItems := make([]expandedItem, 0, len(remaining))
		otherItems := make([]expandedItem, 0, len(remaining))
		for _, it := range remaining {
			if layerBucket(it) == primaryBucket {
				primaryItems = append(primaryItems, it)
			} else {
				otherItems = append(otherItems, it)
			}
		}

		// 先用主层高族构建双车道/整宽块底座
		pol := dualLanePolicy{
			name:             "free_cluster_dual",
			reserveFWBlocks:  true,
			trimFWGroupID:    -1,
			preferCount:      false,
			enableTopSwap:    false,
			leftTargetMaxW:   int(float64(bounds.maxY-bounds.minY) * 0.48),
			leftOrderMode:    0,
			rightPreferExact: true,
			allowAsymLeft:    true,
			allowShortLeft:   true,
		}
		out, ok := decodeDualLaneSingleContainer(ctx, c, r, primaryItems, objective, pol, maxItemsPerStep)
		if !ok {
			return multiBoxCandidate{}, false
		}
		// 把未装的主族件与其他族件合并，做跨列压顶和贴壁无序补缝
		leftover := make([]expandedItem, 0, len(out.unplaced)+len(otherItems))
		leftover = append(leftover, out.unplaced...)
		leftover = append(leftover, otherItems...)
		out.unplaced = leftover
		if len(out.unplaced) > 0 {
			out = enhanceFreeSingleBoxOutput(ctx, c, r, out, false, maxItemsPerStep)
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

// enhanceFreeSingleBoxOutput 对已有单箱摆放执行：
// 1) 多高程跨列搭接 2D 顶面铺装（允许 >=30% 支撑、跨列骑缝、0°/90° 混向）；
// 2) 无序 3D 贴壁/贴门角点补缝；
// 3) 顶层以小换大局部替换。
func enhanceFreeSingleBoxOutput(
	ctx context.Context,
	c model.ContainerType,
	r model.RuleConfig,
	base singleBoxDecodeOutput,
	preferCount bool,
	maxItemsPerStep int,
) singleBoxDecodeOutput {
	if len(base.unplaced) == 0 || ctx.Err() != nil {
		return base
	}
	minDim := computeMinItemDim(base.unplaced)
	st := newDecodeState(c, r, len(base.boxes)+len(base.unplaced), minDim)
	st.expScoreWeight = 0.12

	// 按 Z ASC 重放已有摆放（在 RelaxedLayout 下跳过 E08，确保支撑关系完整重建）
	sortedBoxes := make([]placedBox, len(base.boxes))
	copy(sortedBoxes, base.boxes)
	sort.SliceStable(sortedBoxes, func(i, j int) bool {
		if sortedBoxes[i].z != sortedBoxes[j].z {
			return sortedBoxes[i].z < sortedBoxes[j].z
		}
		if sortedBoxes[i].x != sortedBoxes[j].x {
			return sortedBoxes[i].x < sortedBoxes[j].x
		}
		return sortedBoxes[i].y < sortedBoxes[j].y
	})
	for _, b := range sortedBoxes {
		cand := orientCandidate{Orient: b.orient, L: b.l, W: b.w, H: b.h}
		if !st.canPlaceAt(b.item, cand, b.x, b.y, b.z) {
			return base
		}
		st.commitPlace(b.item, cand, b.x, b.y, b.z)
	}

	rem := make([]expandedItem, len(base.unplaced))
	copy(rem, base.unplaced)
	beforeCount := len(st.idx.boxes)

	// Pass 1: 多轮跨列搭接 2D 顶面铺装
	for round := 0; round < 3 && len(rem) > 0 && ctx.Err() == nil; round++ {
		var placed int
		rem, placed = fillBridgedTopDecks(st, rem, preferCount)
		if placed == 0 {
			break
		}
	}

	// Pass 2: 无序 3D 贴壁/贴门角点补缝（先大件或先小件）
	if len(rem) > 0 && ctx.Err() == nil {
		rem = fillFreeUnordered3D(ctx, st, rem, preferCount)
	}

	// Pass 3: 若仍未装完且偏向件数，再做一次顶层以小换大
	if preferCount && len(rem) > 1 && ctx.Err() == nil {
		st, rem = tryTopLayerSmallForLargeSwap(c, r, st, rem, minDim)
	}

	if len(st.idx.boxes) == beforeCount {
		return base
	}
	return finalizeSingleBoxOutput(c, r, st, rem, base.rejections, maxItemsPerStep)
}

// fillBridgedTopDecks 扫描箱内所有已有顶面高程 zTop，将其合并为跨列连续铺装区域（允许跨越列间小缝隙），
// 在每个高程上尝试单向与 0°/90° 混向网格铺装（每件严格通过 st.canPlaceAt 校验 >=30% 支撑与零重叠）。
func fillBridgedTopDecks(st *decodeState, unplaced []expandedItem, preferCount bool) ([]expandedItem, int) {
	if len(unplaced) == 0 || len(st.idx.boxes) == 0 {
		return unplaced, 0
	}
	bounds := st.bounds
	minItemH := math.MaxInt
	for _, it := range unplaced {
		for _, o := range it.Orientations {
			if o.H > 0 && o.H < minItemH {
				minItemH = o.H
			}
		}
	}
	if minItemH == math.MaxInt {
		return unplaced, 0
	}

	// 收集所有有足够剩余顶高且未被完全覆盖的高程 zTop 及外接包络
	type zSpan struct {
		z      int
		x1, y1 int
		x2, y2 int
	}
	spanByZ := make(map[int]*zSpan, 8)
	for i := range st.idx.boxes {
		b := &st.idx.boxes[i]
		topZ := b.z + b.h
		if topZ <= bounds.minZ || topZ+minItemH > bounds.maxZ {
			continue
		}
		sp := spanByZ[topZ]
		if sp == nil {
			spanByZ[topZ] = &zSpan{z: topZ, x1: b.x, y1: b.y, x2: b.x + b.l, y2: b.y + b.w}
		} else {
			if b.x < sp.x1 {
				sp.x1 = b.x
			}
			if b.y < sp.y1 {
				sp.y1 = b.y
			}
			if b.x+b.l > sp.x2 {
				sp.x2 = b.x + b.l
			}
			if b.y+b.w > sp.y2 {
				sp.y2 = b.y + b.w
			}
		}
	}
	if len(spanByZ) == 0 {
		return unplaced, 0
	}
	zList := make([]zSpan, 0, len(spanByZ))
	for _, sp := range spanByZ {
		zList = append(zList, *sp)
	}
	sort.Slice(zList, func(i, j int) bool { return zList[i].z < zList[j].z })

	// 按编码分桶，优先尝试体量/件数最多的未装件
	byCode := make(map[string][]expandedItem, 8)
	codes := make([]string, 0, 8)
	for _, it := range unplaced {
		if _, ok := byCode[it.Code]; !ok {
			codes = append(codes, it.Code)
		}
		byCode[it.Code] = append(byCode[it.Code], it)
	}
	sort.SliceStable(codes, func(i, j int) bool {
		a, b := byCode[codes[i]][0], byCode[codes[j]][0]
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
		return a.Code < b.Code
	})

	usedUID := make(map[string]bool)
	placedTotal := 0

	for _, sp := range zList {
		remH := bounds.maxZ - sp.z
		deckL := sp.x2 - sp.x1
		deckW := sp.y2 - sp.y1
		if remH < minItemH || deckL <= 0 || deckW <= 0 {
			continue
		}

		// 在该高程包络内依次尝试每个未装 SKU 的最佳单向/混向 2D 网格（左贴与右贴各试一次）
		for _, code := range codes {
			avail := make([]expandedItem, 0, len(byCode[code]))
			for _, it := range byCode[code] {
				if !usedUID[model.FormatItemUID(it.Code, it.ItemNo)] {
					avail = append(avail, it)
				}
			}
			if len(avail) == 0 {
				continue
			}
			sample := avail[0]

			type gridPlan struct {
				o      orientCandidate
				rightY bool
				pts    []Point3i
				vol    int64
			}
			var bestPlan *gridPlan

			for _, o := range sample.Orientations {
				if o.H > remH || o.L > deckL || o.W > deckW {
					continue
				}
				nx := deckL / o.L
				ny := deckW / o.W
				if nx < 1 || ny < 1 {
					continue
				}
				for _, rightAlign := range []bool{false, true} {
					pts := make([]Point3i, 0, minInt(nx*ny, len(avail)))
					for ix := 0; ix < nx && len(pts) < len(avail); ix++ {
						px := sp.x1 + ix*o.L
						for iy := 0; iy < ny && len(pts) < len(avail); iy++ {
							py := sp.y1 + iy*o.W
							if rightAlign {
								py = sp.y2 - (iy+1)*o.W
							}
							if py < bounds.minY || py+o.W > bounds.maxY {
								continue
							}
							if st.canPlaceAt(sample, o, px, py, sp.z) {
								pts = append(pts, Point3i{X: px, Y: py, Z: sp.z})
							}
						}
					}
					if len(pts) == 0 {
						continue
					}
					vol := int64(len(pts)) * int64(o.L) * int64(o.W) * int64(o.H)
					better := bestPlan == nil
					if !better {
						if preferCount {
							better = len(pts) > len(bestPlan.pts) || (len(pts) == len(bestPlan.pts) && vol > bestPlan.vol)
						} else {
							better = vol > bestPlan.vol || (vol == bestPlan.vol && len(pts) > len(bestPlan.pts))
						}
					}
					if better {
						bestPlan = &gridPlan{o: o, rightY: rightAlign, pts: pts, vol: vol}
					}
				}
			}

			if bestPlan != nil {
				idx := 0
				for _, pt := range bestPlan.pts {
					if idx >= len(avail) {
						break
					}
					it := avail[idx]
					if st.canPlaceAt(it, bestPlan.o, pt.X, pt.Y, pt.Z) {
						st.commitPlace(it, bestPlan.o, pt.X, pt.Y, pt.Z)
						usedUID[model.FormatItemUID(it.Code, it.ItemNo)] = true
						placedTotal++
						idx++
					}
				}
			}
		}
	}

	if placedTotal == 0 {
		return unplaced, 0
	}
	nextRem := make([]expandedItem, 0, len(unplaced)-placedTotal)
	for _, it := range unplaced {
		if !usedUID[model.FormatItemUID(it.Code, it.ItemNo)] {
			nextRem = append(nextRem, it)
		}
	}
	return nextRem, placedTotal
}

// fillFreeUnordered3D 在自由模式下注入右壁/门端贴合点与全箱顶面角点，对剩余未装件进行无序 3D 回填。
func fillFreeUnordered3D(ctx context.Context, st *decodeState, unplaced []expandedItem, preferCount bool) []expandedItem {
	rem := make([]expandedItem, len(unplaced))
	copy(rem, unplaced)
	sort.SliceStable(rem, func(i, j int) bool {
		a, b := rem[i], rem[j]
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

	bounds := st.bounds
	candBudget := adaptiveCandidateBudget(len(rem))
	stillUnplaced := make([]expandedItem, 0, len(rem))

	for i, it := range rem {
		if i&15 == 0 && ctx.Err() != nil {
			stillUnplaced = append(stillUnplaced, rem[i:]...)
			break
		}
		if len(it.Orientations) == 0 {
			stillUnplaced = append(stillUnplaced, it)
			continue
		}
		if st.maxWeightG > 0 && it.WeightG != nil && st.totalWeightG+*it.WeightG > st.maxWeightG {
			stillUnplaced = append(stillUnplaced, it)
			continue
		}

		bestFound := false
		bestScore := -math.MaxFloat64
		var bestPt Point3i
		var bestCand orientCandidate
		var bestLinks []supLink
		var bestLoad map[int]float64

		for _, cand := range it.Orientations {
			basePts := st.collectHybridCandidatesForCode(it.Code, cand, candBudget)
			// 额外注入贴右壁、贴门端与顶面右/前对齐候选点（无序自由参考专属）
			seen := make(map[Point3i]struct{}, len(basePts)*2+16)
			pts := make([]Point3i, 0, len(basePts)*2+16)
			pushPt := func(p Point3i) {
				if p.X < bounds.minX || p.X+cand.L > bounds.maxX ||
					p.Y < bounds.minY || p.Y+cand.W > bounds.maxY ||
					p.Z < bounds.minZ || p.Z+cand.H > bounds.maxZ {
					return
				}
				if _, ok := seen[p]; ok {
					return
				}
				seen[p] = struct{}{}
				pts = append(pts, p)
			}
			for _, p := range basePts {
				pushPt(p)
				pushPt(Point3i{X: p.X, Y: bounds.maxY - cand.W, Z: p.Z})
				pushPt(Point3i{X: bounds.maxX - cand.L, Y: p.Y, Z: p.Z})
			}
			// 补充贴底面四角
			pushPt(Point3i{X: bounds.maxX - cand.L, Y: bounds.minY, Z: bounds.minZ})
			pushPt(Point3i{X: bounds.maxX - cand.L, Y: bounds.maxY - cand.W, Z: bounds.minZ})
			pushPt(Point3i{X: bounds.minX, Y: bounds.maxY - cand.W, Z: bounds.minZ})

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
			stillUnplaced = append(stillUnplaced, it)
			continue
		}
		st.pendingLinks = bestLinks
		st.pendingLoad = bestLoad
		st.commitPlace(it, bestCand, bestPt.X, bestPt.Y, bestPt.Z)
	}
	return stillUnplaced
}

func mergeRejectsInto(dst, src map[string]*rejectStats) {
	for code, rs := range src {
		target := dst[code]
		if target == nil {
			target = &rejectStats{}
			dst[code] = target
		}
		target.overweight += rs.overweight
		target.ruleConflict += rs.ruleConflict
		target.unreachable += rs.unreachable
		target.noSpace += rs.noSpace
	}
}

// decodeFreeLayerByLayerMultiBox 逐层独立 2D 拼板多箱包装器（L1 -> L2 -> L3 -> L4 独立 2D 排布，允许跨列搭接 >= 30%）。
func decodeFreeLayerByLayerMultiBox(
	ctx context.Context,
	c model.ContainerType,
	r model.RuleConfig,
	ordered []expandedItem,
	objective string,
	mode int,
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
		out, ok := decodeFreeLayerByLayerSingleContainer(ctx, c, r, remaining, objective, mode, maxItemsPerStep)
		if !ok {
			return multiBoxCandidate{}, false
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

// decodeFreeLayerByLayerSingleContainer 实现「逐层独立 2D 拼板」解码器：
// 1) 在地面 (z=0) 按各几何组均衡底层配额 ceil(total/maxLayers) 执行 2D 天际线拼板（支持单向/混向与非对称双组配宽）；
// 2) 随后按高程从低到高逐层扫描全部已形成的平顶面，在每个平顶包络上执行独立 2D 条带拼板（允许 >=30% 跨列搭接与错位）；
// 3) 最后执行无序 3D 贴壁/贴门补缝。
// mode: 0=大件高件优先体积, 1=件数优先小件友好, 2=地面先放满整宽再混排。
func decodeFreeLayerByLayerSingleContainer(
	ctx context.Context,
	c model.ContainerType,
	r model.RuleConfig,
	ordered []expandedItem,
	objective string,
	mode int,
	maxItemsPerStep int,
) (singleBoxDecodeOutput, bool) {
	minDim := computeMinItemDim(ordered)
	st := newDecodeState(c, r, len(ordered), minDim)
	st.expScoreWeight = 0.08
	rejects := make(map[string]*rejectStats)
	b := st.bounds
	availL := b.maxX - b.minX
	availW := b.maxY - b.minY
	availH := b.maxZ - b.minZ

	groups, _ := buildGeometryGroups(ordered, b, objective)
	if len(groups) == 0 || availL <= 0 || availW <= 0 || availH <= 0 {
		return finalizeSingleBoxOutput(c, r, st, nil, rejects, maxItemsPerStep), true
	}

	// 计算每组在地面 L1 的目标配额（ceil(total / maxLayers)），避免单组吃光底面导致其他组上不了底
	floorQuota := make([]int, len(groups))
	for _, g := range groups {
		ml := maxInt(1, g.maxLayers)
		q := (g.totalRem + ml - 1) / ml
		if q < 1 {
			q = 1
		}
		if q > g.totalRem {
			q = g.totalRem
		}
		floorQuota[g.id] = q
	}

	// 阶段 1：地面 (z=0) 2D 天际线逐排拼板（只放 1 层！不受同列必须堆满 3 层的限制）
	segs := []skylineSeg{{y1: b.minY, y2: b.maxY, x: b.minX}}
	availQuota := func(g *geometryGroup, ignoreQuota bool) int {
		if ignoreQuota {
			return g.totalRem
		}
		return minInt(g.totalRem, floorQuota[g.id])
	}

	for pass := 0; pass < 2; pass++ {
		ignoreQuota := pass == 1
		for step := 0; step < 96 && len(segs) > 0; step++ {
			if ctx.Err() != nil {
				return singleBoxDecodeOutput{}, false
			}
			// 找最深天际线段
			bestIdx := 0
			for i := 1; i < len(segs); i++ {
				if segs[i].x < segs[bestIdx].x {
					bestIdx = i
				}
			}
			seg := segs[bestIdx]
			remL := b.maxX - seg.x
			segW := seg.y2 - seg.y1
			if remL < minDim || segW < minDim {
				var ok bool
				segs, ok = raiseSkylineSegment(segs, bestIdx)
				if !ok {
					break
				}
				continue
			}

			type floorSlot struct {
				g      *geometryGroup
				o      orientCandidate
				cols   int
				startY int
			}
			type floorAct struct {
				slots []floorSlot
				score float64
			}
			var bestAct *floorAct

			evalAct := func(act floorAct) {
				if bestAct == nil || act.score > bestAct.score {
					cp := act
					bestAct = &cp
				}
			}

			// 1A. 单组单排（1..maxCols 列，紧贴 seg.y1）
			for _, g := range groups {
				q := availQuota(g, ignoreQuota)
				if q <= 0 {
					continue
				}
				for _, o := range g.sample.Orientations {
					if o.L > remL || o.W > segW || o.H > availH {
						continue
					}
					maxC := minInt(segW/o.W, q)
					if maxC < 1 {
						continue
					}
					// 优先满宽或尽多列
					for _, cols := range []int{maxC, 1} {
						if cols < 1 || cols > maxC {
							continue
						}
						if cols == 1 && maxC == 1 {
							// 避免重复
						}
						usedW := cols * o.W
						wUtil := float64(usedW) / float64(segW)
						if cols < maxC && wUtil < 0.35 {
							continue
						}
						sc := wUtil*0.52 + float64(o.H)/float64(availH)*0.22
						if mode == 1 {
							sc += 0.25 * (300000.0 / float64(maxInt64(1, int64(o.L)*int64(o.W))))
						} else if mode == 2 && wUtil >= 0.90 {
							sc += 0.22
						} else {
							sc += 0.16 * float64(g.unitVolMm3) / 1e9
						}
						if g.sample.Priority == model.PriorityMust {
							sc += 1.0
						}
						evalAct(floorAct{
							slots: []floorSlot{{g: g, o: o, cols: cols, startY: seg.y1}},
							score: sc,
						})
					}
				}
			}

			// 1B. 双槽位互补排（含同组 0°/90° 混向 与 异组非对称配宽如 1260+1000、1280+970）
			for i := 0; i < len(groups); i++ {
				g1 := groups[i]
				q1 := availQuota(g1, ignoreQuota)
				if q1 <= 0 {
					continue
				}
				for _, o1 := range g1.sample.Orientations {
					if o1.L > remL || o1.W > segW || o1.H > availH {
						continue
					}
					maxC1 := minInt((segW-minDim)/o1.W, q1)
					for c1 := 1; c1 <= maxC1 && c1 <= 4; c1++ {
						remW := segW - c1*o1.W
						if remW < minDim {
							break
						}
						for j := i; j < len(groups); j++ {
							g2 := groups[j]
							q2 := availQuota(g2, ignoreQuota)
							if g2.id == g1.id {
								q2 -= c1
							}
							if q2 <= 0 {
								continue
							}
							for _, o2 := range g2.sample.Orientations {
								if g2.id == g1.id && o2.Orient == o1.Orient {
									continue
								}
								if o2.L > remL || o2.W > remW || o2.H > availH {
									continue
								}
								c2 := minInt(remW/o2.W, q2)
								if c2 < 1 {
									continue
								}
								usedW := c1*o1.W + c2*o2.W
								wUtil := float64(usedW) / float64(segW)
								if wUtil < 0.88 {
									continue
								}
								dMatch := float64(minInt(o1.L, o2.L)) / float64(maxInt(1, maxInt(o1.L, o2.L)))
								hSim := float64(minInt(o1.H, o2.H)) / float64(maxInt(1, maxInt(o1.H, o2.H)))
								sc := wUtil*0.58 + dMatch*0.18 + hSim*0.12 + float64(maxInt(o1.H, o2.H))/float64(availH)*0.16
								if mode == 1 {
									sc += 0.15 * float64(c1+c2) / 5.0
								}
								if g1.sample.Priority == model.PriorityMust || g2.sample.Priority == model.PriorityMust {
									sc += 1.0
								}
								evalAct(floorAct{
									slots: []floorSlot{
										{g: g1, o: o1, cols: c1, startY: seg.y1},
										{g: g2, o: o2, cols: c2, startY: seg.y1 + c1*o1.W},
									},
									score: sc,
								})
							}
						}
					}
				}
			}

			if bestAct == nil {
				var ok bool
				segs, ok = raiseSkylineSegment(segs, bestIdx)
				if !ok {
					break
				}
				continue
			}

			placedAny := false
			for _, sl := range bestAct.slots {
				slotEndX := seg.x
				for iy := 0; iy < sl.cols && sl.g.totalRem > 0; iy++ {
					py := sl.startY + iy*sl.o.W
					peek := sl.g.peekColumn(1)
					if len(peek) == 0 {
						break
					}
					if st.canPlaceAt(peek[0], sl.o, seg.x, py, b.minZ) {
						taken := sl.g.takeColumn(1)
						st.commitPlace(taken[0], sl.o, seg.x, py, b.minZ)
						if floorQuota[sl.g.id] > 0 {
							floorQuota[sl.g.id]--
						}
						placedAny = true
						if seg.x+sl.o.L > slotEndX {
							slotEndX = seg.x + sl.o.L
						}
					}
				}
				if slotEndX > seg.x {
					segs = advanceSkyline(segs, sl.startY, sl.startY+sl.cols*sl.o.W, slotEndX)
				}
			}
			if !placedAny {
				var ok bool
				segs, ok = raiseSkylineSegment(segs, bestIdx)
				if !ok {
					break
				}
			}
		}
	}

	// 阶段 2：逐层在所有暴露平顶高程上执行独立 2D 拼板（先同高同型号优先，再自由跨列搭接 >=30% 混铺）
	remItems := make([]expandedItem, 0)
	for _, g := range groups {
		remItems = append(remItems, g.remainingItems()...)
	}

	preferCount := mode == 1
	for layerRound := 0; layerRound < 6 && len(remItems) > 0 && ctx.Err() == nil; layerRound++ {
		var placed int
		remItems, placed = fillBridgedTopDecks(st, remItems, preferCount)
		if placed == 0 {
			break
		}
	}

	// 阶段 3：无序 3D 贴壁/贴门补缝 + 顶层以小换大
	if len(remItems) > 0 && ctx.Err() == nil {
		remItems = fillFreeUnordered3D(ctx, st, remItems, preferCount)
	}
	if len(remItems) > 0 && ctx.Err() == nil {
		remItems, _ = fillBridgedTopDecks(st, remItems, !preferCount)
	}
	if preferCount && len(remItems) > 1 && ctx.Err() == nil {
		st, remItems = tryTopLayerSmallForLargeSwap(c, r, st, remItems, minDim)
	}

	return finalizeSingleBoxOutput(c, r, st, remItems, rejects, maxItemsPerStep), true
}
