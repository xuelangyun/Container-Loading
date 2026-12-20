package solver

import (
	"math/rand"
	"sort"

	"container-packing/internal/model"
)

// buildHeuristicOrders 生成 §20 定义的 8 种确定性多策略初始排序（S01–S08）。
func buildHeuristicOrders(
	items []expandedItem,
	c model.ContainerType,
	objective string,
	baseSeed int64,
) [][]expandedItem {
	levelRank := func(l model.LevelTag) int {
		switch l {
		case model.LevelBottom:
			return 0
		case model.LevelAny:
			return 1
		case model.LevelTop:
			return 2
		default:
			return 1
		}
	}
	prioRank := func(p model.Priority) int {
		if p == model.PriorityMust {
			return 0
		}
		return 1
	}
	volOf := func(a expandedItem) int64 {
		return int64(a.OrigL) * int64(a.OrigW) * int64(a.OrigH)
	}
	maxBaseArea := func(a expandedItem) int64 {
		var best int64
		for _, o := range a.Orientations {
			area := int64(o.L) * int64(o.W)
			if area > best {
				best = area
			}
		}
		if best == 0 {
			best = int64(a.OrigL) * int64(a.OrigW)
		}
		return best
	}
	wtOf := func(a expandedItem) int64 {
		if a.WeightG == nil {
			return -1
		}
		return *a.WeightG
	}
	maxLoadOf := func(a expandedItem) int64 {
		if a.MaxLoadG == nil {
			return int64(1) << 50
		}
		return *a.MaxLoadG
	}
	valOf := func(a expandedItem) int64 {
		if a.ValueMinor == nil {
			return 0
		}
		return *a.ValueMinor
	}
	maxDimOf := func(a expandedItem) int {
		return maxInt(a.OrigL, maxInt(a.OrigW, a.OrigH))
	}

	// 统计每类编码的数量，用于 S04 同类优先
	codeCount := make(map[string]int, 32)
	for _, it := range items {
		codeCount[it.Code]++
	}

	makeCopy := func() []expandedItem {
		cp := make([]expandedItem, len(items))
		copy(cp, items)
		return cp
	}

	// S01：体积优先（§20.2：MUST 优先 -> 体积降序 -> 最大边降序 -> 稳定 ID；不强制 TOP 滞后）
	s01 := makeCopy()
	sort.SliceStable(s01, func(i, j int) bool {
		a, b := s01[i], s01[j]
		if prioRank(a.Priority) != prioRank(b.Priority) {
			return prioRank(a.Priority) < prioRank(b.Priority)
		}
		va, vb := volOf(a), volOf(b)
		if va != vb {
			return va > vb
		}
		if maxDimOf(a) != maxDimOf(b) {
			return maxDimOf(a) > maxDimOf(b)
		}
		if a.Code != b.Code {
			return a.Code < b.Code
		}
		return a.ItemNo < b.ItemNo
	})

	// S02：底面积优先（§20.3：MUST -> BOTTOM 优先 -> 最大可用底面积降序 -> 重量降序 -> 体积降序）
	s02 := makeCopy()
	sort.SliceStable(s02, func(i, j int) bool {
		a, b := s02[i], s02[j]
		if prioRank(a.Priority) != prioRank(b.Priority) {
			return prioRank(a.Priority) < prioRank(b.Priority)
		}
		ab, bb := a.LevelTag == model.LevelBottom, b.LevelTag == model.LevelBottom
		if ab != bb {
			return ab
		}
		aa, ba := maxBaseArea(a), maxBaseArea(b)
		if aa != ba {
			return aa > ba
		}
		if wtOf(a) != wtOf(b) {
			return wtOf(a) > wtOf(b)
		}
		if volOf(a) != volOf(b) {
			return volOf(a) > volOf(b)
		}
		return a.ItemNo < b.ItemNo
	})

	// S03：重量与承压优先（§20.4：MUST -> 非 TOP 基础支撑优先 -> 已知重量降序 -> 承压降序 -> 底面积降序）
	s03 := makeCopy()
	sort.SliceStable(s03, func(i, j int) bool {
		a, b := s03[i], s03[j]
		if prioRank(a.Priority) != prioRank(b.Priority) {
			return prioRank(a.Priority) < prioRank(b.Priority)
		}
		at, bt := a.LevelTag == model.LevelTop, b.LevelTag == model.LevelTop
		if at != bt {
			return !at
		}
		if wtOf(a) != wtOf(b) {
			return wtOf(a) > wtOf(b)
		}
		if maxLoadOf(a) != maxLoadOf(b) {
			return maxLoadOf(a) > maxLoadOf(b)
		}
		if maxBaseArea(a) != maxBaseArea(b) {
			return maxBaseArea(a) > maxBaseArea(b)
		}
		return a.ItemNo < b.ItemNo
	})

	// S04：同类优先（§20.5：MUST -> 层级 -> 同类件数降序 -> 同编码聚合）
	s04 := makeCopy()
	sort.SliceStable(s04, func(i, j int) bool {
		a, b := s04[i], s04[j]
		if prioRank(a.Priority) != prioRank(b.Priority) {
			return prioRank(a.Priority) < prioRank(b.Priority)
		}
		if levelRank(a.LevelTag) != levelRank(b.LevelTag) {
			return levelRank(a.LevelTag) < levelRank(b.LevelTag)
		}
		ca, cb := codeCount[a.Code], codeCount[b.Code]
		if ca != cb {
			return ca > cb
		}
		if a.Code != b.Code {
			return a.Code < b.Code
		}
		return a.ItemNo < b.ItemNo
	})

	// S05：难装货物优先（§20.6：MUST -> 朝向少优先 -> 接近门口/大尺寸优先 -> 最大边降序）
	s05 := makeCopy()
	doorTightness := func(a expandedItem) float64 {
		best := 0.0
		for _, o := range a.Orientations {
			rw := float64(o.W) / float64(maxInt(1, c.DoorWidthMm))
			rh := float64(o.H) / float64(maxInt(1, c.DoorHeightMm))
			t := rw
			if rh > t {
				t = rh
			}
			if best == 0 || t < best {
				best = t
			}
		}
		return best
	}
	sort.SliceStable(s05, func(i, j int) bool {
		a, b := s05[i], s05[j]
		if prioRank(a.Priority) != prioRank(b.Priority) {
			return prioRank(a.Priority) < prioRank(b.Priority)
		}
		if len(a.Orientations) != len(b.Orientations) {
			return len(a.Orientations) < len(b.Orientations)
		}
		ta, tb := doorTightness(a), doorTightness(b)
		if absFloat(ta-tb) > 1e-4 {
			return ta > tb
		}
		if maxDimOf(a) != maxDimOf(b) {
			return maxDimOf(a) > maxDimOf(b)
		}
		return a.ItemNo < b.ItemNo
	})

	// S06：价值密度优先（§20.7：MUST -> 单位体积价值降序 -> 单件价值降序 -> 体积降序）
	s06 := makeCopy()
	sort.SliceStable(s06, func(i, j int) bool {
		a, b := s06[i], s06[j]
		if prioRank(a.Priority) != prioRank(b.Priority) {
			return prioRank(a.Priority) < prioRank(b.Priority)
		}
		va, vb := float64(valOf(a))/float64(maxInt64(1, volOf(a))), float64(valOf(b))/float64(maxInt64(1, volOf(b)))
		if absFloat(va-vb) > 1e-12 {
			return va > vb
		}
		if valOf(a) != valOf(b) {
			return valOf(a) > valOf(b)
		}
		if volOf(a) != volOf(b) {
			return volOf(a) > volOf(b)
		}
		return a.ItemNo < b.ItemNo
	})

	// S07：层级优先（§20.8：MUST -> BOTTOM -> ANY -> TOP -> 体积降序）
	s07 := makeCopy()
	sort.SliceStable(s07, func(i, j int) bool {
		a, b := s07[i], s07[j]
		if prioRank(a.Priority) != prioRank(b.Priority) {
			return prioRank(a.Priority) < prioRank(b.Priority)
		}
		if levelRank(a.LevelTag) != levelRank(b.LevelTag) {
			return levelRank(a.LevelTag) < levelRank(b.LevelTag)
		}
		if volOf(a) != volOf(b) {
			return volOf(a) > volOf(b)
		}
		if a.Code != b.Code {
			return a.Code < b.Code
		}
		return a.ItemNo < b.ItemNo
	})

	// S08：确定性局部扰动（§20.9：以 S07 或 S06 为基础进行固定种子相邻交换）
	s08 := makeCopy()
	if objective == "VALUE" {
		copy(s08, s06)
	} else {
		copy(s08, s07)
	}
	rng := rand.New(rand.NewSource(deriveSeed(baseSeed, 808, 0)))
	n := len(s08)
	swaps := minInt(n/4+1, 24)
	for k := 0; k < swaps && n >= 2; k++ {
		i := rng.Intn(n - 1)
		// 不破坏 MUST 与 NORMAL 宏观分界
		if prioRank(s08[i].Priority) == prioRank(s08[i+1].Priority) {
			s08[i], s08[i+1] = s08[i+1], s08[i]
		}
	}

	if objective == "VALUE" {
		return [][]expandedItem{s06, s07, s01, s02, s03, s04, s05, s08}
	}
	return [][]expandedItem{s07, s01, s02, s04, s03, s05, s06, s08}
}

func maxInt64(a, b int64) int64 {
	if a > b {
		return a
	}
	return b
}
