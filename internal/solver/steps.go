package solver

import "container-packing/internal/model"

// assignSeqAndSteps 将已按物理装入顺序排列的箱内货物赋予严格连续的 seq (1..N) 和单调连续的 step (1..M)。
// 因为放置阶段已严格校验 E08（扫掠体无阻挡）与 E12（支撑物已就位），保持放置顺序即可天然满足 E08/E12/E14。
func assignSeqAndSteps(boxes []placedBox, maxItemsPerStep int) ([]model.Placement, int) {
	if maxItemsPerStep <= 0 {
		maxItemsPerStep = 12
	}
	n := len(boxes)
	placements := make([]model.Placement, n)
	if n == 0 {
		return placements, 0
	}

	step := 1
	stepCount := 0
	for i := range boxes {
		b := boxes[i]
		if i > 0 {
			prev := boxes[i-1]
			sameGroup := b.item.Code == prev.item.Code &&
				b.orient == prev.orient &&
				b.z == prev.z &&
				stepCount < maxItemsPerStep
			if !sameGroup {
				step++
				stepCount = 0
			}
		}
		stepCount++

		p := model.Placement{
			ID:         model.FormatItemUID(b.item.Code, b.item.ItemNo),
			ItemCode:   b.item.Code,
			ItemNo:     b.item.ItemNo,
			X:          b.x,
			Y:          b.y,
			Z:          b.z,
			L:          b.l,
			W:          b.w,
			H:          b.h,
			Orient:     b.orient,
			WeightG:    b.item.WeightG,
			WeightKg:   model.GramsPtrToKgPtr(b.item.WeightG),
			MaxLoadG:   b.item.MaxLoadG,
			MaxLoadKg:  model.GramsPtrToKgPtr(b.item.MaxLoadG),
			ValueMinor: b.item.ValueMinor,
			Value:      model.MinorPtrToValuePtr(b.item.ValueMinor),
			LevelTag:   b.item.LevelTag,
			Priority:   b.item.Priority,
			GroupCode:  b.item.GroupCode,
			UnloadSeq:  b.item.UnloadSeq,
			Seq:        i + 1,
			Step:       step,
		}
		placements[i] = p
	}
	return placements, step
}
