package solver

import (
	"context"
	"math"
	"sort"

	"container-packing/internal/model"
	"container-packing/internal/validator"
)

// rebuildDecodeStateFromPlan 从已验证的 Placement 列表还原完整 decodeState（含 EMS / EP / 承压链）。
func rebuildDecodeStateFromPlan(c model.ContainerType, r model.RuleConfig, placements []model.Placement, minItemDim int) (*decodeState, bool) {
	st := newDecodeState(c, r, len(placements)+8, minItemDim)
	// 按 seq 升序重放以保证支撑与路径顺序合法
	sorted := make([]model.Placement, len(placements))
	copy(sorted, placements)
	sort.Slice(sorted, func(i, j int) bool { return sorted[i].Seq < sorted[j].Seq })

	for _, p := range sorted {
		it := expandedItem{
			Code:       p.ItemCode,
			ItemNo:     p.ItemNo,
			OrigL:      p.L,
			OrigW:      p.W,
			OrigH:      p.H,
			WeightG:    p.WeightG,
			MaxLoadG:   p.MaxLoadG,
			ValueMinor: p.ValueMinor,
			LevelTag:   p.LevelTag,
			Priority:   p.Priority,
			GroupCode:  p.GroupCode,
			UnloadSeq:  p.UnloadSeq,
		}
		cand := orientCandidate{Orient: p.Orient, L: p.L, W: p.W, H: p.H}
		if !st.canPlaceAt(it, cand, p.X, p.Y, p.Z) {
			return nil, false
		}
		st.commitPlace(it, cand, p.X, p.Y, p.Z)
	}
	return st, true
}

// improveCandidateLocalSearch 对当前最优候选方案执行 §24 局部搜索与空间回填 + §28.4 MUST 保护替换。
// 每次变更均经过完整独立校验器检查，失败则自动回滚（ALG-T046 / ALG-T047）。
func improveCandidateLocalSearch(
	ctx context.Context,
	c model.ContainerType,
	r model.RuleConfig,
	cand multiBoxCandidate,
	origByCode map[string]expandedItem,
	objective string,
	maxItemsPerStep int,
	multiBox bool,
) multiBoxCandidate {
	if ctx.Err() != nil || len(cand.plans) == 0 || len(cand.unplaced) == 0 {
		return cand
	}

	best := cloneMultiBoxCandidate(cand)

	// 1. 剩余空间回填（§24.7）：优先 MUST -> 体积小 / 价值密度高
	if ctx.Err() == nil && len(best.unplaced) > 0 {
		if improved, ok := runSpaceBackfill(c, r, best, objective, maxItemsPerStep); ok {
			if isBetterSolution(improved.metrics, best.metrics, objective, multiBox) {
				best = improved
			}
		}
	}

	// 2. MUST 保护与替换（§28.4 策略四 / ALG-T047）：若仍有未装 MUST，尝试移除低优先级 NORMAL 后插入 MUST 再回填
	if ctx.Err() == nil && hasUnplacedMust(best.unplaced) {
		if improved, ok := runMustReplacement(ctx, c, r, best, origByCode, objective, maxItemsPerStep, multiBox); ok {
			if isBetterSolution(improved.metrics, best.metrics, objective, multiBox) {
				best = improved
			}
		}
	}

	// 3. 靠门末端区域拆除重装（§24.6）：对单箱或末箱靠门 22% 区域做局部重排
	if ctx.Err() == nil && len(best.unplaced) > 0 && len(best.plans) <= 4 {
		if improved, ok := runTailRegionRepack(ctx, c, r, best, origByCode, objective, maxItemsPerStep, multiBox); ok {
			if isBetterSolution(improved.metrics, best.metrics, objective, multiBox) {
				best = improved
			}
		}
	}

	return best
}

func hasUnplacedMust(unplaced []expandedItem) bool {
	for _, it := range unplaced {
		if it.Priority == model.PriorityMust {
			return true
		}
	}
	return false
}

func cloneMultiBoxCandidate(c multiBoxCandidate) multiBoxCandidate {
	plans := make([]model.Plan, len(c.plans))
	for i := range c.plans {
		plans[i] = c.plans[i]
		pl := make([]model.Placement, len(c.plans[i].Placements))
		copy(pl, c.plans[i].Placements)
		plans[i].Placements = pl
	}
	unp := make([]expandedItem, len(c.unplaced))
	copy(unp, c.unplaced)
	return multiBoxCandidate{
		plans:      plans,
		unplaced:   unp,
		rejections: c.rejections,
		metrics:    c.metrics,
		totalVol:   c.totalVol,
		totalWtG:   c.totalWtG,
		totalValM:  c.totalValM,
	}
}

func recomputeMultiBoxCandidate(c model.ContainerType, r model.RuleConfig, plans []model.Plan, unplaced []expandedItem, rejections map[string]*rejectStats) multiBoxCandidate {
	var sumVol, sumWtG, sumValM, sumTopWaste int64
	sumMust, sumPlaced, sumSteps, mustBoxSum := 0, 0, 0, 0
	sumCogOff := 0.0
	b := computeEffectiveBounds(c, r)

	for i := range plans {
		plans[i].ContainerNo = i + 1
		var boxKnownWt int64
		var sumWX, sumWY float64
		hasUnknown := false
		maxStep := 0
		for _, p := range plans[i].Placements {
			sumPlaced++
			sumVol += int64(p.L) * int64(p.W) * int64(p.H)
			if p.WeightG != nil {
				sumWtG += *p.WeightG
				boxKnownWt += *p.WeightG
				sumWX += float64(*p.WeightG) * (float64(p.X) + float64(p.L)/2.0)
				sumWY += float64(*p.WeightG) * (float64(p.Y) + float64(p.W)/2.0)
			} else {
				hasUnknown = true
			}
			if p.ValueMinor != nil {
				sumValM += *p.ValueMinor
			}
			if p.Priority == model.PriorityMust {
				sumMust++
				mustBoxSum += i + 1
			}
			if p.LevelTag == model.LevelTop {
				remH := b.maxZ - (p.Z + p.H)
				if remH > 0 {
					sumTopWaste += int64(p.L) * int64(p.W) * int64(remH)
				}
			}
			if p.Step > maxStep {
				maxStep = p.Step
			}
		}
		sumSteps += maxStep
		if !hasUnknown && boxKnownWt > 0 && c.LengthMm > 0 && c.WidthMm > 0 {
			cx := sumWX / float64(boxKnownWt)
			cy := sumWY / float64(boxKnownWt)
			sumCogOff += absFloat(cx-float64(c.LengthMm)/2.0)/float64(c.LengthMm) +
				absFloat(cy-float64(c.WidthMm)/2.0)/float64(c.WidthMm)
		}
	}

	avgCog := 0.0
	if len(plans) > 0 {
		avgCog = sumCogOff / float64(len(plans))
	}

	// 计算多箱累计同型号垂直支撑接触面积占比（docs/08 §10）
	var totalSupContact, sameModelSupContact int64
	tol := r.ToleranceMm
	if tol < 0 {
		tol = 0
	}
	for _, pl := range plans {
		ps := pl.Placements
		for i := range ps {
			a := &ps[i]
			if a.Z <= tol {
				continue
			}
			for j := range ps {
				if i == j {
					continue
				}
				b := &ps[j]
				topB := b.Z + b.H
				if topB < a.Z-tol || topB > a.Z+tol {
					continue
				}
				ox := minInt(a.X+a.L, b.X+b.L) - maxInt(a.X, b.X)
				oy := minInt(a.Y+a.W, b.Y+b.W) - maxInt(a.Y, b.Y)
				if ox > 0 && oy > 0 {
					area := int64(ox) * int64(oy)
					totalSupContact += area
					if a.ItemCode == b.ItemCode {
						sameModelSupContact += area
					}
				}
			}
		}
	}
	sameModelRate := 0.0
	if totalSupContact > 0 {
		sameModelRate = float64(sameModelSupContact) / float64(totalSupContact)
	}

	return multiBoxCandidate{
		plans:      plans,
		unplaced:   unplaced,
		rejections: rejections,
		totalVol:   sumVol,
		totalWtG:   sumWtG,
		totalValM:  sumValM,
		metrics: fitnessMetrics{
			valid:              true,
			placedMust:         sumMust,
			totalVolMm3:        sumVol,
			totalValMinor:      sumValM,
			placedCount:        sumPlaced,
			containerCount:     len(plans),
			mustBoxSum:         mustBoxSum,
			cogOffset:          avgCog,
			topWastedVol:       sumTopWaste,
			sameModelStackRate: sameModelRate,
			stepCount:          sumSteps,
		},
	}
}

// runSpaceBackfill 尝试将未装货物（优先 MUST 与小体积/高价值件）插入各箱剩余 EMS/EP 空间（§24.7）。
func runSpaceBackfill(
	c model.ContainerType,
	r model.RuleConfig,
	base multiBoxCandidate,
	objective string,
	maxItemsPerStep int,
) (multiBoxCandidate, bool) {
	trial := cloneMultiBoxCandidate(base)
	// 按 MUST 优先 -> 小体积（或价值密度高）排序，提升碎片回填成功率
	sort.SliceStable(trial.unplaced, func(i, j int) bool {
		a, b := trial.unplaced[i], trial.unplaced[j]
		if (a.Priority == model.PriorityMust) != (b.Priority == model.PriorityMust) {
			return a.Priority == model.PriorityMust
		}
		volA := int64(a.OrigL) * int64(a.OrigW) * int64(a.OrigH)
		volB := int64(b.OrigL) * int64(b.OrigW) * int64(b.OrigH)
		if objective == "VALUE" {
			var va, vb int64
			if a.ValueMinor != nil {
				va = *a.ValueMinor
			}
			if b.ValueMinor != nil {
				vb = *b.ValueMinor
			}
			da := float64(va) / float64(maxInt64(1, volA))
			db := float64(vb) / float64(maxInt64(1, volB))
			if absFloat(da-db) > 1e-12 {
				return da > db
			}
		}
		if volA != volB {
			return volA < volB
		}
		return a.ItemNo < b.ItemNo
	})

	minDim := computeMinItemDim(trial.unplaced)
	anyInserted := false
	remaining := trial.unplaced

	for pi := range trial.plans {
		if len(remaining) == 0 {
			break
		}
		st, ok := rebuildDecodeStateFromPlan(c, r, trial.plans[pi].Placements, minDim)
		if !ok {
			continue
		}
		insertedInBox := false
		nextRem := make([]expandedItem, 0, len(remaining))

		for _, it := range remaining {
			if st.maxWeightG > 0 && it.WeightG != nil && st.totalWeightG+*it.WeightG > st.maxWeightG {
				nextRem = append(nextRem, it)
				continue
			}
			bestFound := false
			bestScore := -math.MaxFloat64
			var bestPt Point3i
			var bestCand orientCandidate
			var bestLinks []supLink
			var bestLoad map[int]float64

			for _, cand := range it.Orientations {
				pts := st.collectHybridCandidates(cand, 128)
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

			if bestFound {
				st.pendingLinks = bestLinks
				st.pendingLoad = bestLoad
				st.commitPlace(it, bestCand, bestPt.X, bestPt.Y, bestPt.Z)
				insertedInBox = true
			} else {
				nextRem = append(nextRem, it)
			}
		}

		if insertedInBox {
			newPl, _, err := assignSeqAndSteps(st.idx.boxes, maxItemsPerStep, c.LengthMm, r.ToleranceMm)
			if err == nil && validator.ValidatePlan(c, r, newPl, nil).Valid {
				trial.plans[pi].Placements = newPl
				remaining = nextRem
				anyInserted = true
			}
		}
	}

	if !anyInserted {
		return base, false
	}
	return recomputeMultiBoxCandidate(c, r, trial.plans, remaining, trial.rejections), true
}

// runMustReplacement 在存在未装 MUST 货物时，将单箱内所有货物与未装 MUST 合并，
// 强制把未装 MUST 提前到最前面重新解码单箱，仅当 MUST 装入数增加且通过校验时采纳（§28.4 / ALG-T047）。
func runMustReplacement(
	ctx context.Context,
	c model.ContainerType,
	r model.RuleConfig,
	base multiBoxCandidate,
	origByCode map[string]expandedItem,
	objective string,
	maxItemsPerStep int,
	multiBox bool,
) (multiBoxCandidate, bool) {
	unplacedMust := make([]expandedItem, 0)
	unplacedOther := make([]expandedItem, 0)
	for _, it := range base.unplaced {
		if it.Priority == model.PriorityMust {
			unplacedMust = append(unplacedMust, it)
		} else {
			unplacedOther = append(unplacedOther, it)
		}
	}
	if len(unplacedMust) == 0 {
		return base, false
	}

	best := base
	improved := false

	// 依次尝试对每个包含 NORMAL 货物的箱子进行 MUST 优先重排
	for pi := range base.plans {
		if ctx.Err() != nil {
			break
		}
		hasNormal := false
		for _, p := range base.plans[pi].Placements {
			if p.Priority != model.PriorityMust {
				hasNormal = true
				break
			}
		}
		if !hasNormal {
			continue
		}

		// 还原该箱已装项为 expandedItem
		pool := make([]expandedItem, 0, len(unplacedMust)+len(base.plans[pi].Placements)+len(unplacedOther))
		pool = append(pool, unplacedMust...)
		for _, p := range base.plans[pi].Placements {
			if p.Priority == model.PriorityMust {
				pool = append(pool, placementToExpanded(p, origByCode))
			}
		}
		for _, p := range base.plans[pi].Placements {
			if p.Priority != model.PriorityMust {
				pool = append(pool, placementToExpanded(p, origByCode))
			}
		}
		pool = append(pool, unplacedOther...)

		out, ok := decodeSingleContainer(ctx, c, r, pool, nil, false, maxItemsPerStep)
		if !ok {
			continue
		}
		if !validator.ValidatePlan(c, r, out.placements, nil).Valid {
			continue
		}

		trial := cloneMultiBoxCandidate(base)
		trial.plans[pi].Placements = out.placements
		rebuilt := recomputeMultiBoxCandidate(c, r, trial.plans, out.unplaced, trial.rejections)
		if isBetterSolution(rebuilt.metrics, best.metrics, objective, multiBox) {
			best = rebuilt
			improved = true
		}
	}
	return best, improved
}

// runTailRegionRepack 拆除靠门 22% 区域（含支撑依赖闭包）并与未装货物重新构造（§24.6）。
func runTailRegionRepack(
	ctx context.Context,
	c model.ContainerType,
	r model.RuleConfig,
	base multiBoxCandidate,
	origByCode map[string]expandedItem,
	objective string,
	maxItemsPerStep int,
	multiBox bool,
) (multiBoxCandidate, bool) {
	targetIdx := len(base.plans) - 1
	pl := base.plans[targetIdx].Placements
	if len(pl) < 4 {
		return base, false
	}

	maxX := 0
	for _, p := range pl {
		if p.X+p.L > maxX {
			maxX = p.X + p.L
		}
	}
	cutX := int(float64(maxX) * 0.78)

	// 标记需要拆除的货物及其支撑上层闭包
	removed := make([]bool, len(pl))
	for i, p := range pl {
		if p.X >= cutX {
			removed[i] = true
		}
	}
	// 扩展支撑依赖闭包：若下层被移除，上层必须一并移除（§24.3 / §24.6）
	tol := r.ToleranceMm
	changed := true
	for changed {
		changed = false
		for i, up := range pl {
			if removed[i] || up.Z == 0 {
				continue
			}
			for j, low := range pl {
				if !removed[j] {
					continue
				}
				if low.Z+low.H >= up.Z-tol && low.Z+low.H <= up.Z+tol &&
					low.X < up.X+up.L && low.X+low.L > up.X &&
					low.Y < up.Y+up.W && low.Y+low.W > up.Y {
					removed[i] = true
					changed = true
					break
				}
			}
		}
	}

	kept := make([]model.Placement, 0, len(pl))
	repackPool := make([]expandedItem, 0, len(base.unplaced)+len(pl))
	for i, p := range pl {
		if removed[i] {
			repackPool = append(repackPool, placementToExpanded(p, origByCode))
		} else {
			kept = append(kept, p)
		}
	}
	if len(repackPool) == 0 {
		return base, false
	}
	repackPool = append(repackPool, base.unplaced...)

	// 按 MUST -> 体积降序重排待回填池
	sort.SliceStable(repackPool, func(i, j int) bool {
		a, b := repackPool[i], repackPool[j]
		if (a.Priority == model.PriorityMust) != (b.Priority == model.PriorityMust) {
			return a.Priority == model.PriorityMust
		}
		va := int64(a.OrigL) * int64(a.OrigW) * int64(a.OrigH)
		vb := int64(b.OrigL) * int64(b.OrigW) * int64(b.OrigH)
		if va != vb {
			return va > vb
		}
		return a.ItemNo < b.ItemNo
	})

	minDim := computeMinItemDim(repackPool)
	st, ok := rebuildDecodeStateFromPlan(c, r, kept, minDim)
	if !ok {
		return base, false
	}

	rem := make([]expandedItem, 0)
	for _, it := range repackPool {
		if ctx.Err() != nil {
			return base, false
		}
		bestFound := false
		bestScore := -math.MaxFloat64
		var bestPt Point3i
		var bestCand orientCandidate
		var bestLinks []supLink
		var bestLoad map[int]float64

		for _, cand := range it.Orientations {
			pts := st.collectHybridCandidates(cand, 128)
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
		if bestFound {
			st.pendingLinks = bestLinks
			st.pendingLoad = bestLoad
			st.commitPlace(it, bestCand, bestPt.X, bestPt.Y, bestPt.Z)
		} else {
			rem = append(rem, it)
		}
	}

	newPl, _, err := assignSeqAndSteps(st.idx.boxes, maxItemsPerStep, c.LengthMm, r.ToleranceMm)
	if err != nil || !validator.ValidatePlan(c, r, newPl, nil).Valid {
		return base, false
	}

	trial := cloneMultiBoxCandidate(base)
	trial.plans[targetIdx].Placements = newPl
	rebuilt := recomputeMultiBoxCandidate(c, r, trial.plans, rem, trial.rejections)
	if isBetterSolution(rebuilt.metrics, base.metrics, objective, multiBox) {
		return rebuilt, true
	}
	return base, false
}

func placementToExpanded(p model.Placement, origByCode map[string]expandedItem) expandedItem {
	if orig, ok := origByCode[p.ItemCode]; ok {
		it := orig
		it.ItemNo = p.ItemNo
		return it
	}
	cands := []orientCandidate{{Orient: p.Orient, L: p.L, W: p.W, H: p.H}}
	return expandedItem{
		Code:         p.ItemCode,
		ItemNo:       p.ItemNo,
		OrigL:        p.L,
		OrigW:        p.W,
		OrigH:        p.H,
		WeightG:      p.WeightG,
		MaxLoadG:     p.MaxLoadG,
		ValueMinor:   p.ValueMinor,
		LevelTag:     p.LevelTag,
		Priority:     p.Priority,
		GroupCode:    p.GroupCode,
		UnloadSeq:    p.UnloadSeq,
		Orientations: cands,
	}
}
