package solver

import (
	"context"
	"math"

	"container-packing/internal/model"
)

type decodeState struct {
	container    model.ContainerType
	rules        model.RuleConfig
	bounds       effectiveBounds
	maxWeightG   int64
	totalWeightG int64
	totalVolMm3  int64
	totalValMin  int64
	idx          *boxIndex
	eps          *epSet
	pendingLinks []supLink
	pendingLoad  map[int]float64
}

func newDecodeState(c model.ContainerType, r model.RuleConfig, capHint int) *decodeState {
	b := computeEffectiveBounds(c, r)
	return &decodeState{
		container:  c,
		rules:      r,
		bounds:     b,
		maxWeightG: c.EffectiveMaxWeightG(),
		idx:        newBoxIndex(capHint),
		eps:        newEPSet(b),
	}
}

func (st *decodeState) canPlaceAt(it expandedItem, cand orientCandidate, x, y, z int) bool {
	// E01 & E09: 边界与门口净空
	if x < st.bounds.minX || x+cand.L > st.bounds.maxX ||
		y < st.bounds.minY || y+cand.W > st.bounds.maxY ||
		z < 0 || z+cand.H > st.bounds.maxZ {
		return false
	}
	// E11: 总载重硬约束
	if st.maxWeightG > 0 && it.WeightG != nil && st.totalWeightG+*it.WeightG > st.maxWeightG {
		return false
	}
	// E04: topMustBeRaised 规则
	if it.LevelTag == model.LevelTop && st.rules.TopMustBeRaised && z == 0 {
		return false
	}
	// E02: 3D 重叠
	if st.idx.HasOverlap(x, y, z, cand.L, cand.W, cand.H) {
		return false
	}
	// E04: 严格 TOP（NO_CARGO_ABOVE）
	if st.idx.ViolatesStrictTop(x, y, z, cand.L, cand.W, cand.H, it.LevelTag, st.rules.ToleranceMm) {
		return false
	}
	// E08: 装载路径可达性（扫掠体 [x, L]）
	if !st.idx.IsReachableFromDoor(x, y, z, cand.L, cand.W, cand.H, st.container.LengthMm) {
		return false
	}
	// E03 + E05 + E10: 支撑率、BOTTOM 支撑类型、底面中心凸包
	links, ok := st.idx.CheckSupport(x, y, z, cand.L, cand.W, it.LevelTag, st.rules)
	if !ok {
		return false
	}
	// E07: 多层累计承压
	deltas, ok := st.idx.tryPropagateLoad(it.WeightG, links)
	if !ok {
		return false
	}
	st.pendingLinks = links
	st.pendingLoad = deltas
	return true
}

func (st *decodeState) commitPlace(it expandedItem, cand orientCandidate, x, y, z int) {
	if st.pendingLoad != nil {
		st.idx.applyLoadDeltas(st.pendingLoad)
	}
	b := placedBox{
		item:      it,
		x:         x,
		y:         y,
		z:         z,
		l:         cand.L,
		w:         cand.W,
		h:         cand.H,
		orient:    cand.Orient,
		supCounts: st.pendingLinks,
	}
	st.idx.Add(b)
	st.eps.UpdateAfterPlace(x, y, z, cand.L, cand.W, cand.H, st.idx.boxes)
	if it.WeightG != nil {
		st.totalWeightG += *it.WeightG
	}
	st.totalVolMm3 += int64(cand.L) * int64(cand.W) * int64(cand.H)
	if it.ValueMinor != nil {
		st.totalValMin += *it.ValueMinor
	}
	st.pendingLinks = nil
	st.pendingLoad = nil
}

type singleBoxDecodeOutput struct {
	placements    []model.Placement
	unplaced      []expandedItem
	stepCount     int
	totalVolMm3   int64
	totalWeightG  int64
	totalValMin   int64
	mustPlaced    int
	topWastedVol  int64
	cogOffset     float64
	hasUnknownWt  bool
}

// decodeSingleContainer 根据给定排序的待装货物列表与朝向偏好，使用极值点+成块构造生成单箱合法方案。
func decodeSingleContainer(
	ctx context.Context,
	c model.ContainerType,
	r model.RuleConfig,
	ordered []expandedItem,
	orientPref []float64,
	blockBuild bool,
	maxItemsPerStep int,
) (singleBoxDecodeOutput, bool) {
	st := newDecodeState(c, r, len(ordered))
	unplaced := make([]expandedItem, 0)

	for i := 0; i < len(ordered); i++ {
		if i&15 == 0 && ctx.Err() != nil {
			return singleBoxDecodeOutput{}, false
		}
		it := ordered[i]
		if len(it.Orientations) == 0 {
			unplaced = append(unplaced, it)
			continue
		}

		// 根据偏好确定主尝试朝向顺序
		prefIdx := 0
		if i < len(orientPref) && len(it.Orientations) > 1 {
			prefIdx = int(math.Floor(orientPref[i] * float64(len(it.Orientations))))
			if prefIdx >= len(it.Orientations) {
				prefIdx = len(it.Orientations) - 1
			}
			if prefIdx < 0 {
				prefIdx = 0
			}
		}

		st.eps.Sort()
		bestFound := false
		bestScore := math.MaxFloat64
		var bestPt Point3i
		var bestCand orientCandidate
		var bestLinks []supLink
		var bestLoad map[int]float64

		// 评估前 N 个极值点（兼顾质量与性能）
		maxEP := len(st.eps.pts)
		if maxEP > 180 {
			maxEP = 180
		}

		for oi := 0; oi < len(it.Orientations); oi++ {
			cand := it.Orientations[(prefIdx+oi)%len(it.Orientations)]
			for pi := 0; pi < maxEP; pi++ {
				p := st.eps.pts[pi]
				if !st.canPlaceAt(it, cand, p.X, p.Y, p.Z) {
					continue
				}
				sc := scoreCandidate(c, it, cand, p)
				if sc < bestScore {
					bestScore = sc
					bestFound = true
					bestPt = p
					bestCand = cand
					bestLinks = st.pendingLinks
					bestLoad = st.pendingLoad
				}
			}
			if bestFound && oi == 0 && len(ordered) > 300 {
				break
			}
		}

		if !bestFound {
			unplaced = append(unplaced, it)
			continue
		}

		st.pendingLinks = bestLinks
		st.pendingLoad = bestLoad
		st.commitPlace(it, bestCand, bestPt.X, bestPt.Y, bestPt.Z)

		if blockBuild && i+1 < len(ordered) {
			extra := tryPlaceBlock(st, it, ordered[i+1:], bestCand, bestPt.X, bestPt.Y, bestPt.Z, maxItemsPerStep)
			i += extra
		}
	}

	placements, stepCount := assignSeqAndSteps(st.idx.boxes, maxItemsPerStep)

	// 计算评估辅助指标
	mustPlaced := 0
	var topWasted int64
	var sumWX, sumWY float64
	var knownWG int64
	hasUnknown := false
	for _, b := range st.idx.boxes {
		if b.item.Priority == model.PriorityMust {
			mustPlaced++
		}
		if b.item.LevelTag == model.LevelTop {
			remH := st.bounds.maxZ - (b.z + b.h)
			if remH > 0 {
				topWasted += int64(b.l) * int64(b.w) * int64(remH)
			}
		}
		if b.item.WeightG == nil {
			hasUnknown = true
		} else {
			wg := *b.item.WeightG
			knownWG += wg
			sumWX += float64(wg) * (float64(b.x) + float64(b.l)/2.0)
			sumWY += float64(wg) * (float64(b.y) + float64(b.w)/2.0)
		}
	}
	cogOff := 0.0
	if !hasUnknown && knownWG > 0 && c.LengthMm > 0 && c.WidthMm > 0 {
		cx := sumWX / float64(knownWG)
		cy := sumWY / float64(knownWG)
		cogOff = absFloat(cx-float64(c.LengthMm)/2.0)/float64(c.LengthMm) +
			absFloat(cy-float64(c.WidthMm)/2.0)/float64(c.WidthMm)
	}

	return singleBoxDecodeOutput{
		placements:   placements,
		unplaced:     unplaced,
		stepCount:    stepCount,
		totalVolMm3:  st.totalVolMm3,
		totalWeightG: st.totalWeightG,
		totalValMin:  st.totalValMin,
		mustPlaced:   mustPlaced,
		topWastedVol: topWasted,
		cogOffset:    cogOff,
		hasUnknownWt: hasUnknown,
	}, true
}

// scoreCandidate 局部候选位置评分（越小越优）：优先深处(X小) -> 底层(Z小) -> 靠左(Y小)，TOP 偏好高处以减少上方浪费。
func scoreCandidate(c model.ContainerType, it expandedItem, cand orientCandidate, p Point3i) float64 {
	xNorm := float64(p.X) / float64(c.LengthMm)
	yNorm := float64(p.Y) / float64(c.WidthMm)
	zNorm := float64(p.Z) / float64(c.HeightMm)

	score := xNorm*100.0 + zNorm*30.0 + yNorm*5.0
	if it.LevelTag == model.LevelTop {
		// TOP 货物尽量放高处以减少上方禁放空间浪费（同时仍允许放地面）
		remH := float64(c.HeightMm-(p.Z+cand.H)) / float64(c.HeightMm)
		score = xNorm*100.0 + remH*25.0 + yNorm*5.0
	} else if it.LevelTag == model.LevelBottom {
		// BOTTOM 货物优先放地面
		score = xNorm*100.0 + zNorm*80.0 + yNorm*5.0
	}
	return score
}
