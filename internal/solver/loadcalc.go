package solver

// tryPropagateLoad 检查并增量试算加入新货物后的多层累计承压（E07）。
// 返回 deltaMap（每个受影响箱体增加的载荷克数）与是否通过；仅在提交放置时应用 deltaMap。
func (idx *boxIndex) tryPropagateLoad(weightG *int64, links []supLink) (map[int]float64, bool) {
	if len(links) == 0 || weightG == nil || *weightG == 0 {
		return nil, true
	}
	deltas := make(map[int]float64, len(links)*2)
	var addDown func(links []supLink, amount float64) bool
	addDown = func(ls []supLink, amount float64) bool {
		if len(ls) == 0 || amount <= 1e-9 {
			return true
		}
		var sumArea int64
		for _, e := range ls {
			sumArea += e.area
		}
		if sumArea <= 0 {
			return true
		}
		for _, e := range ls {
			share := amount * (float64(e.area) / float64(sumArea))
			deltas[e.idx] += share
			b := &idx.boxes[e.idx]
			if b.item.MaxLoadG != nil && b.loadOnG+deltas[e.idx] > float64(*b.item.MaxLoadG)+1e-6 {
				return false
			}
			if len(b.supCounts) > 0 {
				if !addDown(b.supCounts, share) {
					return false
				}
			}
		}
		return true
	}

	if !addDown(links, float64(*weightG)) {
		return nil, false
	}
	return deltas, true
}

func (idx *boxIndex) applyLoadDeltas(deltas map[int]float64) {
	for id, d := range deltas {
		idx.boxes[id].loadOnG += d
	}
}
