package solver

import (
	"context"
	"fmt"
	"sort"

	"container-packing/internal/model"
	"container-packing/internal/validator"
)

type multiBoxCandidate struct {
	plans      []model.Plan
	unplaced   []expandedItem
	metrics    fitnessMetrics
	totalVol   int64
	totalWtG   int64
	totalValM  int64
}

// decodeMultiBox 支持单箱(maxContainers=1)与多箱(maxContainers>1)解码，含末箱回填（§9.6）。
// 跨箱过程中所有 expandedItem 保留其全局唯一 ItemNo，不会在第二箱重置。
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
	if maxContainers < 1 {
		maxContainers = 1
	}

	remaining := ordered
	remPref := orientPref
	plans := make([]model.Plan, 0, maxContainers)

	var sumVol, sumWtG, sumValM, sumTopWaste int64
	sumMust, sumPlaced, sumSteps, mustBoxSum := 0, 0, 0, 0
	sumCogOff := 0.0

	for boxNo := 1; boxNo <= maxContainers && len(remaining) > 0; boxNo++ {
		if ctx.Err() != nil {
			return multiBoxCandidate{}, false
		}
		out, ok := decodeSingleContainer(ctx, c, r, remaining, remPref, blockBuild, maxItemsPerStep)
		if !ok {
			return multiBoxCandidate{}, false
		}
		if len(out.placements) == 0 {
			// 当前空箱无法装入任何货物，立即停止开箱（第 11 阶段验收标准）
			break
		}

		plans = append(plans, model.Plan{
			ContainerNo: boxNo,
			Container:   c,
			Rules:       r,
			Placements:  out.placements,
		})
		sumVol += out.totalVolMm3
		sumWtG += out.totalWeightG
		sumValM += out.totalValMin
		sumTopWaste += out.topWastedVol
		sumMust += out.mustPlaced
		sumPlaced += len(out.placements)
		sumSteps += out.stepCount
		sumCogOff += out.cogOffset
		for _, p := range out.placements {
			if p.Priority == model.PriorityMust {
				mustBoxSum += boxNo
			}
		}

		remaining = out.unplaced
		remPref = nil // 后续箱使用默认朝向偏好
	}

	// §9.6 末箱回填：当存在 >=2 箱且末箱利用率较低（<35%）时，尝试将末箱货物回填至前序箱
	if len(plans) >= 2 {
		cVol := c.VolumeMm3()
		lastIdx := len(plans) - 1
		var lastVol int64
		for _, p := range plans[lastIdx].Placements {
			lastVol += int64(p.L) * int64(p.W) * int64(p.H)
		}
		if cVol > 0 && float64(lastVol)/float64(cVol) < 0.35 && len(plans[lastIdx].Placements) <= 40 {
			tryBackfillLastContainer(c, r, plans, maxItemsPerStep)
			// 如果末箱被清空，移除末箱
			if len(plans[lastIdx].Placements) == 0 {
				plans = plans[:lastIdx]
			}
		}
	}

	avgCog := 0.0
	if len(plans) > 0 {
		avgCog = sumCogOff / float64(len(plans))
	}

	return multiBoxCandidate{
		plans:     plans,
		unplaced:  remaining,
		totalVol:  sumVol,
		totalWtG:  sumWtG,
		totalValM: sumValM,
		metrics: fitnessMetrics{
			valid:          true,
			placedMust:     sumMust,
			totalVolMm3:    sumVol,
			totalValMinor:  sumValM,
			placedCount:    sumPlaced,
			containerCount: len(plans),
			mustBoxSum:     mustBoxSum,
			cogOffset:      avgCog,
			topWastedVol:   sumTopWaste,
			stepCount:      sumSteps,
		},
	}, true
}

// tryBackfillLastContainer 尝试把最后一箱中的件安全回填到前面各箱（带完整 E08 + Validator 复检）。
func tryBackfillLastContainer(c model.ContainerType, r model.RuleConfig, plans []model.Plan, maxItemsPerStep int) {
	lastIdx := len(plans) - 1
	keptLast := make([]model.Placement, 0, len(plans[lastIdx].Placements))

	for _, p := range plans[lastIdx].Placements {
		moved := false
		for targetIdx := 0; targetIdx < lastIdx && !moved; targetIdx++ {
			st := newDecodeState(c, r, len(plans[targetIdx].Placements)+1)
			for _, ep := range plans[targetIdx].Placements {
				it := expandedItem{
					Code: ep.ItemCode, ItemNo: ep.ItemNo,
					WeightG: ep.WeightG, MaxLoadG: ep.MaxLoadG, ValueMinor: ep.ValueMinor,
					LevelTag: ep.LevelTag, Priority: ep.Priority, GroupCode: ep.GroupCode, UnloadSeq: ep.UnloadSeq,
				}
				st.commitPlace(it, orientCandidate{Orient: ep.Orient, L: ep.L, W: ep.W, H: ep.H}, ep.X, ep.Y, ep.Z)
			}
			candIt := expandedItem{
				Code: p.ItemCode, ItemNo: p.ItemNo,
				WeightG: p.WeightG, MaxLoadG: p.MaxLoadG, ValueMinor: p.ValueMinor,
				LevelTag: p.LevelTag, Priority: p.Priority, GroupCode: p.GroupCode, UnloadSeq: p.UnloadSeq,
			}
			cand := orientCandidate{Orient: p.Orient, L: p.L, W: p.W, H: p.H}
			st.eps.Sort()
			for _, pt := range st.eps.pts {
				if st.canPlaceAt(candIt, cand, pt.X, pt.Y, pt.Z) {
					st.commitPlace(candIt, cand, pt.X, pt.Y, pt.Z)
					newPl, _ := assignSeqAndSteps(st.idx.boxes, maxItemsPerStep)
					rep := validator.ValidatePlan(c, r, newPl, nil)
					if rep.Valid {
						plans[targetIdx].Placements = newPl
						moved = true
						break
					}
				}
			}
		}
		if !moved {
			keptLast = append(keptLast, p)
		}
	}

	if len(keptLast) != len(plans[lastIdx].Placements) {
		// 重排末箱 seq 和 step
		boxes := make([]placedBox, len(keptLast))
		for i, p := range keptLast {
			boxes[i] = placedBox{
				item: expandedItem{
					Code: p.ItemCode, ItemNo: p.ItemNo,
					WeightG: p.WeightG, MaxLoadG: p.MaxLoadG, ValueMinor: p.ValueMinor,
					LevelTag: p.LevelTag, Priority: p.Priority, GroupCode: p.GroupCode, UnloadSeq: p.UnloadSeq,
				},
				x: p.X, y: p.Y, z: p.Z, l: p.L, w: p.W, h: p.H, orient: p.Orient,
			}
		}
		rebuilt, _ := assignSeqAndSteps(boxes, maxItemsPerStep)
		if len(rebuilt) == 0 || validator.ValidatePlan(c, r, rebuilt, nil).Valid {
			plans[lastIdx].Placements = rebuilt
		}
	}
}

// buildUnplacedSummary 汇总必然不可装件与求解剩余未装件，标注 8 种标准原因码（§9.5）。
func buildUnplacedSummary(
	impossible []model.UnplacedItem,
	rem []expandedItem,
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

	reason := model.ReasonNoSpace
	msg := "箱内剩余空间或约束条件不足以容纳更多该货物"
	if stopReason == "CANCELED" {
		reason = model.ReasonCanceled
		msg = "求解任务被用户取消"
	} else if maxContainers > 1 && usedContainers >= maxContainers {
		reason = model.ReasonMaxContainers
		msg = fmt.Sprintf("已达到最大允许集装箱数量上限（%d 箱）", maxContainers)
	}

	for _, code := range codes {
		a := byCode[code]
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
