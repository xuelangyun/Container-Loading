package solver

import "container-packing/internal/model"

// assignSeqAndSteps 基于装载依赖图拓扑排序（§25-26）与完整矩形步骤合并（§27）
// 为单箱货物赋予严格连续的 seq (1..N) 和单调连续的 step (1..M)。
func assignSeqAndSteps(boxes []placedBox, maxItemsPerStep int, containerL, tol int) ([]model.Placement, int, error) {
	if maxItemsPerStep <= 0 {
		maxItemsPerStep = 12
	}
	n := len(boxes)
	placements := make([]model.Placement, n)
	if n == 0 {
		return placements, 0, nil
	}

	orderedBoxes := boxes
	if containerL > 0 {
		seqIdx, err := GenerateLoadingSequence(boxes, containerL, tol)
		if err != nil {
			return nil, 0, err
		}
		orderedBoxes = make([]placedBox, n)
		for i, idx := range seqIdx {
			orderedBoxes[i] = boxes[idx]
		}
	}

	step := 1
	curGroup := make([]placedBox, 0, maxItemsPerStep)
	for i := range orderedBoxes {
		b := orderedBoxes[i]
		if len(curGroup) > 0 {
			first := curGroup[0]
			sameAttr := b.item.Code == first.item.Code &&
				b.orient == first.orient &&
				b.l == first.l && b.w == first.w && b.h == first.h &&
				b.z == first.z &&
				b.item.GroupCode == first.item.GroupCode &&
				len(curGroup) < maxItemsPerStep

			canMerge := false
			if sameAttr {
				trial := append(curGroup, b)
				// §27.3：支持连续一排/一列或完整矩形（单排/多排网格）
				if isCompleteGridRect(trial) {
					canMerge = true
				}
			}
			if !canMerge {
				step++
				curGroup = curGroup[:0]
			}
		}
		curGroup = append(curGroup, b)

		placements[i] = model.Placement{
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
	}
	return placements, step, nil
}
