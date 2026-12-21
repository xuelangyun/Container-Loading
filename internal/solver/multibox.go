package solver

import (
	"context"
	"fmt"
	"math"
	"sort"

	"container-packing/internal/model"
	"container-packing/internal/validator"
)

type multiBoxCandidate struct {
	plans      []model.Plan
	unplaced   []expandedItem
	rejections map[string]*rejectStats
	metrics    fitnessMetrics
	totalVol   int64
	totalWtG   int64
	totalValM  int64
}

// decodeMultiBox 支持单箱(maxContainers=1)与多箱(maxContainers>1)解码，
// 含 §29.5 多箱重平衡与 §29.6 末箱消除（带完整回滚与 Validator 复检）。
func decodeMultiBox(
	ctx context.Context,
	c model.ContainerType,
	r model.RuleConfig,
	ordered []expandedItem,
	orientPref []float64,
	maxContainers int,
	blockBuild bool,
	maxItemsPerStep int,
) (multiBoxCandidate, bool) {
	return decodeMultiBoxWithOpts(ctx, c, r, ordered, orientPref, maxContainers, blockBuild, maxItemsPerStep, decodeOptions{})
}

func decodeMultiBoxWithOpts(
	ctx context.Context,
	c model.ContainerType,
	r model.RuleConfig,
	ordered []expandedItem,
	orientPref []float64,
	maxContainers int,
	blockBuild bool,
	maxItemsPerStep int,
	opts decodeOptions,
) (multiBoxCandidate, bool) {
	if maxContainers < 1 {
		maxContainers = 1
	}

	remaining := ordered
	remPref := orientPref
	plans := make([]model.Plan, 0, maxContainers)
	mergedRej := make(map[string]*rejectStats)

	for boxNo := 1; boxNo <= maxContainers && len(remaining) > 0; boxNo++ {
		if ctx.Err() != nil {
			return multiBoxCandidate{}, false
		}
		out, ok := decodeSingleContainerWithOpts(ctx, c, r, remaining, remPref, blockBuild, maxItemsPerStep, opts)
		if !ok {
			return multiBoxCandidate{}, false
		}
		for code, rs := range out.rejections {
			dst := mergedRej[code]
			if dst == nil {
				dst = &rejectStats{}
				mergedRej[code] = dst
			}
			dst.overweight += rs.overweight
			dst.ruleConflict += rs.ruleConflict
			dst.unreachable += rs.unreachable
			dst.noSpace += rs.noSpace
		}
		if len(out.placements) == 0 {
			// 当前空箱无法装入任何货物，立即停止开箱（§29.3）
			break
		}

		plans = append(plans, model.Plan{
			ContainerNo: boxNo,
			Container:   c,
			Rules:       r,
			Placements:  out.placements,
		})

		remaining = out.unplaced
		remPref = nil
	}

	cand := recomputeMultiBoxCandidate(c, r, plans, remaining, mergedRej)

	// §29.6 末箱消除 + §29.5 多箱重平衡：当存在 >=2 箱且末箱利用率较低(<45%)时尝试减少箱数
	if len(cand.plans) >= 2 && ctx.Err() == nil {
		origByCode := make(map[string]expandedItem, 32)
		for _, it := range ordered {
			if _, ok := origByCode[it.Code]; !ok {
				origByCode[it.Code] = it
			}
		}
		cVol := c.VolumeMm3()
		lastIdx := len(cand.plans) - 1
		var lastVol int64
		for _, p := range cand.plans[lastIdx].Placements {
			lastVol += int64(p.L) * int64(p.W) * int64(p.H)
		}
		if cVol > 0 && float64(lastVol)/float64(cVol) < 0.45 && len(cand.plans[lastIdx].Placements) <= 60 {
			if eliminated, ok := tryEliminateLastContainer(c, r, cand, origByCode, maxItemsPerStep); ok {
				cand = eliminated
			} else if rebalanced, ok := tryRebalanceLastTwoContainers(ctx, c, r, cand, origByCode, blockBuild, maxItemsPerStep); ok {
				cand = rebalanced
			}
		}
	}

	return cand, true
}

// tryEliminateLastContainer 实现 §29.6 末箱消除算法：
// 取出末箱全部货物并按体积降序尝试插入前序箱，若全部成功且每箱通过独立校验，则消除末箱；
// 若任一件失败，完整回滚至原方案（ALG-T049）。
func tryEliminateLastContainer(
	c model.ContainerType,
	r model.RuleConfig,
	base multiBoxCandidate,
	origByCode map[string]expandedItem,
	maxItemsPerStep int,
) (multiBoxCandidate, bool) {
	if len(base.plans) < 2 {
		return base, false
	}
	trial := cloneMultiBoxCandidate(base)
	lastIdx := len(trial.plans) - 1
	lastItems := make([]model.Placement, len(trial.plans[lastIdx].Placements))
	copy(lastItems, trial.plans[lastIdx].Placements)

	// 按体积降序（难装优先）尝试插入前序箱
	sort.SliceStable(lastItems, func(i, j int) bool {
		vi := int64(lastItems[i].L) * int64(lastItems[i].W) * int64(lastItems[i].H)
		vj := int64(lastItems[j].L) * int64(lastItems[j].W) * int64(lastItems[j].H)
		if vi != vj {
			return vi > vj
		}
		return lastItems[i].Seq < lastItems[j].Seq
	})

	// 预先为前序箱构建 decodeState
	states := make([]*decodeState, lastIdx)
	modified := make([]bool, lastIdx)
	for i := 0; i < lastIdx; i++ {
		st, ok := rebuildDecodeStateFromPlan(c, r, trial.plans[i].Placements, 1)
		if !ok {
			return base, false
		}
		states[i] = st
	}

	for _, p := range lastItems {
		it := placementToExpanded(p, origByCode)
		placed := false

		for ti := 0; ti < lastIdx && !placed; ti++ {
			st := states[ti]
			if st.maxWeightG > 0 && it.WeightG != nil && st.totalWeightG+*it.WeightG > st.maxWeightG {
				continue
			}
			bestScore := -math.MaxFloat64
			bestFound := false
			var bestPt Point3i
			var bestCand orientCandidate
			var bestLinks []supLink
			var bestLoad map[int]float64

			for _, cand := range it.Orientations {
				pts := st.collectHybridCandidates(cand, 128)
				for _, pt := range pts {
					if !st.canPlaceAt(it, cand, pt.X, pt.Y, pt.Z) {
						continue
					}
					sc := st.scoreCandidate(it, cand, pt, st.pendingSupR)
					if sc > bestScore {
						bestScore = sc
						bestFound = true
						bestPt = pt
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
				modified[ti] = true
				placed = true
			}
		}

		if !placed {
			// 任一件无法装入前序箱 => 完整回滚（§29.6）
			return base, false
		}
	}

	// 验证所有被修改的前序箱
	for ti := 0; ti < lastIdx; ti++ {
		if !modified[ti] {
			continue
		}
		newPl, _, err := assignSeqAndSteps(states[ti].idx.boxes, maxItemsPerStep, c.LengthMm, r.ToleranceMm)
		if err != nil || !validator.ValidatePlan(c, r, newPl, nil).Valid {
			return base, false
		}
		trial.plans[ti].Placements = newPl
	}

	// 全部成功，消除末箱
	trial.plans = trial.plans[:lastIdx]
	return recomputeMultiBoxCandidate(c, r, trial.plans, trial.unplaced, trial.rejections), true
}

// tryRebalanceLastTwoContainers 实现 §29.5 多箱重平衡：
// 将倒数第二箱与末箱的货物联合重新单箱求解，若能合并为 1 箱并通过校验，则减少 1 箱（ALG-T048）。
func tryRebalanceLastTwoContainers(
	ctx context.Context,
	c model.ContainerType,
	r model.RuleConfig,
	base multiBoxCandidate,
	origByCode map[string]expandedItem,
	blockBuild bool,
	maxItemsPerStep int,
) (multiBoxCandidate, bool) {
	if len(base.plans) < 2 {
		return base, false
	}
	n := len(base.plans)
	combined := make([]expandedItem, 0, len(base.plans[n-2].Placements)+len(base.plans[n-1].Placements))
	for _, p := range base.plans[n-2].Placements {
		combined = append(combined, placementToExpanded(p, origByCode))
	}
	for _, p := range base.plans[n-1].Placements {
		combined = append(combined, placementToExpanded(p, origByCode))
	}

	// 快速体积/重量可行性预判
	var sumVol, sumWt int64
	for _, it := range combined {
		sumVol += int64(it.OrigL) * int64(it.OrigW) * int64(it.OrigH)
		if it.WeightG != nil {
			sumWt += *it.WeightG
		}
	}
	if sumVol > c.VolumeMm3() || (c.EffectiveMaxWeightG() > 0 && sumWt > c.EffectiveMaxWeightG()) {
		return base, false
	}

	// 按体积降序尝试装入单个箱子
	sort.SliceStable(combined, func(i, j int) bool {
		vi := int64(combined[i].OrigL) * int64(combined[i].OrigW) * int64(combined[i].OrigH)
		vj := int64(combined[j].OrigL) * int64(combined[j].OrigW) * int64(combined[j].OrigH)
		if vi != vj {
			return vi > vj
		}
		return combined[i].ItemNo < combined[j].ItemNo
	})

	out, ok := decodeSingleContainer(ctx, c, r, combined, nil, blockBuild, maxItemsPerStep)
	if !ok || len(out.unplaced) > 0 {
		return base, false
	}
	if !validator.ValidatePlan(c, r, out.placements, nil).Valid {
		return base, false
	}

	trial := cloneMultiBoxCandidate(base)
	trial.plans[n-2].Placements = out.placements
	trial.plans = trial.plans[:n-1]
	return recomputeMultiBoxCandidate(c, r, trial.plans, trial.unplaced, trial.rejections), true
}

// buildUnplacedSummary 汇总必然不可装件与求解剩余未装件，结合拒绝统计标注 8 种标准原因码（§36）。
func buildUnplacedSummary(
	impossible []model.UnplacedItem,
	rem []expandedItem,
	rejections map[string]*rejectStats,
	maxContainers int,
	usedContainers int,
	stopReason string,
) []model.UnplacedItem {
	out := make([]model.UnplacedItem, 0, len(impossible)+8)
	out = append(out, impossible...)

	type agg struct {
		name     string
		priority model.Priority
		qty      int
	}
	byCode := make(map[string]*agg)
	codes := make([]string, 0)
	for _, it := range rem {
		a, ok := byCode[it.Code]
		if !ok {
			a = &agg{name: it.Name, priority: it.Priority}
			byCode[it.Code] = a
			codes = append(codes, it.Code)
		}
		a.qty++
	}
	sort.Strings(codes)

	for _, code := range codes {
		a := byCode[code]
		reason := model.ReasonNoSpace
		msg := "本次计算在限定预算内未找到合法放置位置"

		switch {
		case stopReason == "CANCELED":
			reason = model.ReasonCanceled
			msg = "求解任务被用户取消"
		case stopReason == "TIME_LIMIT" && usedContainers == 0:
			reason = model.ReasonTimeLimit
			msg = "计算时间预算耗尽，未能完成放置"
		case maxContainers > 1 && usedContainers >= maxContainers:
			reason = model.ReasonMaxContainers
			msg = fmt.Sprintf("已达到最大允许集装箱数量上限（%d 箱）", maxContainers)
		case rejections != nil && rejections[code] != nil:
			rs := rejections[code]
			if rs.overweight > 0 && rs.overweight >= rs.ruleConflict && rs.overweight >= rs.noSpace {
				reason = model.ReasonOverweight
				msg = "剩余集装箱可用载重不足以继续装入该货物"
			} else if rs.unreachable > 0 && rs.unreachable > rs.ruleConflict && rs.unreachable > rs.noSpace {
				reason = model.ReasonUnreachable
				msg = "候选位置均被已装货物阻挡箱门推入路径"
			} else if rs.ruleConflict > 0 && rs.ruleConflict >= rs.noSpace {
				reason = model.ReasonRuleConflict
				msg = "受限于层级（TOP/BOTTOM）、支撑率或承压上限约束，未找到合法位置"
			}
		}

		out = append(out, model.UnplacedItem{
			ItemCode:         code,
			ItemName:         a.name,
			Quantity:         a.qty,
			Priority:         a.priority,
			ReasonCode:       reason,
			ReasonMessage:    msg,
			ProvenImpossible: false,
		})
	}
	return out
}
