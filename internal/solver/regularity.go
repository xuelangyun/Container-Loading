package solver

import (
	"math"

	"container-packing/internal/model"
)

// PackingPreferenceWeights 对应 docs/04 §21A.4 与 docs/08 §6.12 实际装箱经验评分权重。
type PackingPreferenceWeights struct {
	SameModelVertical float64 // 同型号垂直堆叠（默认 0.35）
	HeavyBelow        float64 // 下重上轻（默认 0.20）
	LargeBelow        float64 // 下大上小（默认 0.20）
	AlignedStack      float64 // 上下对齐（默认 0.10）
	SameModelAdjacent float64 // 同型号水平相邻（默认 0.10）
	Regularity        float64 // 摆放规整度（默认 0.05）
}

func defaultPackingPreferenceWeights() PackingPreferenceWeights {
	return PackingPreferenceWeights{
		SameModelVertical: 0.35,
		HeavyBelow:        0.20,
		LargeBelow:        0.20,
		AlignedStack:      0.10,
		SameModelAdjacent: 0.10,
		Regularity:        0.05,
	}
}

// RegularityMetrics 记录整箱方案的实际装箱经验指标（docs/08 §10）。
type RegularityMetrics struct {
	SameModelStackRate *float64 // 同型号直接支撑接触面积占比（无堆叠时为 nil -> N/A）
	FullSupportRate    float64  // 获得 100% 底面支撑的货物比例
	HeavyBelowRate     *float64 // 已知重量的上下支撑关系符合比例（无数据时 nil -> N/A）
	LargeBelowRate     *float64 // 上下底面大小关系符合比例（无堆叠时 nil -> N/A）
}

// sameModelKey 返回货物的型号识别键：同型号必须按编码识别，严禁仅按尺寸相同判断。
func sameModelKey(it expandedItem) string {
	return it.Code
}

// computeStackingExperienceScore 按照 docs/04 §21A.4 与 docs/08 §6.12 计算候选位置的经验评分 [0, 1]。
// 不适用的评分项自动剔除并将剩余权重重归一化；若无任何有效评分项返回中性分 0.5（不奖励空箱或无堆叠）。
func (st *decodeState) computeStackingExperienceScore(
	it expandedItem,
	cand orientCandidate,
	p Point3i,
	cm contactMetrics,
	links []supLink,
) float64 {
	w := defaultPackingPreferenceWeights()
	modelKey := sameModelKey(it)

	var weightedSum float64
	var activeWeight float64

	addTerm := func(score, weight float64) {
		if weight <= 0 {
			return
		}
		if score < 0 {
			score = 0
		} else if score > 1 {
			score = 1
		}
		weightedSum += score * weight
		activeWeight += weight
	}

	// 1-4. 依赖下方支撑物的四项堆叠评分（仅非落地且存在支撑接触时适用）
	if p.Z > 0 && len(links) > 0 {
		var totalArea int64
		var sameModelArea int64
		var alignedArea float64
		var heavyWeightSum float64
		var heavyTotalArea int64
		var largeAreaSum float64

		candBaseArea := int64(cand.L) * int64(cand.W)
		candCX := float64(p.X) + float64(cand.L)/2.0
		candCY := float64(p.Y) + float64(cand.W)/2.0

		for _, lk := range links {
			sup := &st.idx.boxes[lk.idx]
			area := lk.area
			if area <= 0 {
				continue
			}
			totalArea += area
			supBaseArea := int64(sup.l) * int64(sup.w)

			// 1. 同型号垂直堆叠（严格按产品型号编码比对，不按尺寸判断）
			if sameModelKey(sup.item) == modelKey {
				sameModelArea += area
			}

			// 2. 下重上轻（仅双端重量均已知时参与，未知重量不参与评分）
			if it.WeightG != nil && sup.item.WeightG != nil {
				heavyTotalArea += area
				supW := float64(*sup.item.WeightG)
				candW := float64(*it.WeightG)
				if supW >= candW {
					heavyWeightSum += float64(area)
				} else if candW > 0 {
					// 轻压重平滑衰减，不作为硬拒绝
					ratio := supW / candW
					if ratio < 0 {
						ratio = 0
					}
					heavyWeightSum += float64(area) * ratio * 0.5
				}
			}

			// 3. 下大上小（采用实际摆放后底面积及长宽覆盖关系）
			if supBaseArea >= candBaseArea {
				// 若单件下方支撑物底面积不小于上件，且长宽完全覆盖得满分，否则按面积占比折算
				if sup.x <= p.X && sup.x+sup.l >= p.X+cand.L && sup.y <= p.Y && sup.y+sup.w >= p.Y+cand.W {
					largeAreaSum += float64(area)
				} else {
					largeAreaSum += float64(area) * 0.85
				}
			} else if candBaseArea > 0 {
				largeAreaSum += float64(area) * (float64(supBaseArea) / float64(candBaseArea)) * 0.6
			}

			// 4. 上下对齐（边界对齐 + 中心偏移）
			edgeAlign := 0.0
			if sup.x == p.X && sup.l == cand.L {
				edgeAlign += 0.5
			} else if sup.x == p.X || sup.x+sup.l == p.X+cand.L {
				edgeAlign += 0.25
			}
			if sup.y == p.Y && sup.w == cand.W {
				edgeAlign += 0.5
			} else if sup.y == p.Y || sup.y+sup.w == p.Y+cand.W {
				edgeAlign += 0.25
			}
			supCX := float64(sup.x) + float64(sup.l)/2.0
			supCY := float64(sup.y) + float64(sup.w)/2.0
			maxSpan := float64(maxInt(cand.L, cand.W))
			if maxSpan < 1 {
				maxSpan = 1
			}
			centerDist := math.Hypot(candCX-supCX, candCY-supCY)
			centerScore := 1.0 - math.Min(1.0, centerDist/maxSpan)
			alignedArea += float64(area) * (0.6*edgeAlign + 0.4*centerScore)
		}

		if totalArea > 0 {
			// 同型号垂直堆叠评分：同型号接触面积 / 全部支撑接触面积
			sameVertScore := float64(sameModelArea) / float64(totalArea)
			addTerm(sameVertScore, w.SameModelVertical)

			// 下重上轻评分（仅当至少一个支撑物与当前件重量已知时参与）
			if heavyTotalArea > 0 {
				addTerm(heavyWeightSum/float64(heavyTotalArea), w.HeavyBelow)
			}

			// 下大上小评分
			addTerm(largeAreaSum/float64(totalArea), w.LargeBelow)

			// 上下对齐评分
			addTerm(alignedArea/float64(totalArea), w.AlignedStack)
		}
	}

	// 5. 同型号水平相邻（仅当箱内已有货物时参与）
	if len(st.idx.boxes) > 0 {
		addTerm(cm.sameModelSideScore, w.SameModelAdjacent)
		addTerm(cm.rowScore, w.Regularity)
	}

	if activeWeight <= 0 {
		return 0.5
	}
	return weightedSum / activeWeight
}

// ComputeRegularityMetrics 计算整箱已摆放结果的实际装箱经验评价指标（docs/08 §10）。
func ComputeRegularityMetrics(boxes []placedBox) RegularityMetrics {
	if len(boxes) == 0 {
		return RegularityMetrics{}
	}
	var totalContactArea int64
	var sameModelArea int64
	var heavyTotalArea int64
	var heavyGoodArea int64
	var largeTotalArea int64
	var largeGoodArea int64
	fullSupportCount := 0

	for i := range boxes {
		b := &boxes[i]
		if b.z == 0 {
			fullSupportCount++
			continue
		}
		baseArea := int64(b.l) * int64(b.w)
		var supAreaSum int64
		for _, lk := range b.supCounts {
			if lk.idx < 0 || lk.idx >= len(boxes) || lk.area <= 0 {
				continue
			}
			sup := &boxes[lk.idx]
			supAreaSum += lk.area
			totalContactArea += lk.area

			if sameModelKey(sup.item) == sameModelKey(b.item) {
				sameModelArea += lk.area
			}
			if b.item.WeightG != nil && sup.item.WeightG != nil {
				heavyTotalArea += lk.area
				if *sup.item.WeightG >= *b.item.WeightG {
					heavyGoodArea += lk.area
				}
			}
			largeTotalArea += lk.area
			if int64(sup.l)*int64(sup.w) >= baseArea {
				largeGoodArea += lk.area
			}
		}
		if baseArea > 0 && supAreaSum >= baseArea {
			fullSupportCount++
		}
	}

	res := RegularityMetrics{
		FullSupportRate: float64(fullSupportCount) / float64(len(boxes)),
	}
	if totalContactArea > 0 {
		v := float64(sameModelArea) / float64(totalContactArea)
		res.SameModelStackRate = &v
	}
	if heavyTotalArea > 0 {
		v := float64(heavyGoodArea) / float64(heavyTotalArea)
		res.HeavyBelowRate = &v
	}
	if largeTotalArea > 0 {
		v := float64(largeGoodArea) / float64(largeTotalArea)
		res.LargeBelowRate = &v
	}
	return res
}

// ComputeFootprintLowerBound 按 docs/04 §9.5.1 与 docs/08 §6.11 计算最大垂直覆盖层数与底面积可行性。
func ComputeFootprintLowerBound(container model.ContainerType, items []model.OrderItem) (maxVerticalLayers int, requiredM2 float64, availableM2 float64) {
	if container.LengthMm <= 0 || container.WidthMm <= 0 || container.HeightMm <= 0 || len(items) == 0 {
		return 0, 0, 0
	}
	minH := math.MaxInt
	var reqAreaMm2 int64
	for _, raw := range items {
		it := raw
		it.Normalize()
		if it.Quantity <= 0 {
			continue
		}
		var itemMinFootprint int64 = math.MaxInt64
		for _, o := range it.Orientations {
			l, w, h, ok := model.ApplyOrient(it.LengthMm, it.WidthMm, it.HeightMm, o)
			if !ok {
				continue
			}
			if h > 0 && h < minH {
				minH = h
			}
			fp := int64(l) * int64(w)
			if fp > 0 && fp < itemMinFootprint {
				itemMinFootprint = fp
			}
		}
		if itemMinFootprint != math.MaxInt64 {
			reqAreaMm2 += itemMinFootprint * int64(it.Quantity)
		}
	}
	if minH == math.MaxInt || minH <= 0 {
		return 0, 0, 0
	}
	maxVerticalLayers = container.HeightMm / minH
	if maxVerticalLayers < 0 {
		maxVerticalLayers = 0
	}
	floorAreaMm2 := int64(container.LengthMm) * int64(container.WidthMm)
	availAreaMm2 := floorAreaMm2 * int64(maxVerticalLayers)
	return maxVerticalLayers, float64(reqAreaMm2) / 1e6, float64(availAreaMm2) / 1e6
}
