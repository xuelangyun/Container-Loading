package solver

import (
	"context"
	"math"
	"sort"

	"container-packing/internal/model"
)

// MixedBlockItemPlacement 描述混合货块展开后的单件相对放置指令。
type MixedBlockItemPlacement struct {
	Item   expandedItem
	Orient orientCandidate
	X      int
	Y      int
	Z      int
}

// MixedBlock 表示一个由 MixedBlockBuilder 构造的规则/混合货块候选（docs/08 §6.8）。
// 外包围盒仅用于快速筛选；最终必须逐件通过 decodeState 校验并提交，内部未被占用空隙保持自由。
type MixedBlock struct {
	Kind       BlockKind
	OriginX    int
	OriginY    int
	OriginZ    int
	BoundL     int
	BoundW     int
	BoundH     int
	Placements []MixedBlockItemPlacement
	UsedByCode map[string]int
}

// MixedBlockBuilder 负责将 WidthPattern 构造为规则块、混合朝向块、多型号混块或局部堆叠块（docs/08 §6.7–6.10）。
type MixedBlockBuilder struct {
	patternGen *WidthPatternGenerator
}

func NewMixedBlockBuilder() *MixedBlockBuilder {
	return &MixedBlockBuilder{
		patternGen: NewWidthPatternGenerator(),
	}
}

// BuildFromPattern 基于整宽组合与剩余库存构造一个 MixedBlock：
// - SINGLE_MODEL（如 60 件 570×540×695）：自动在 X 方向扩展为完整规则块（如 5排 × 4列 × 3层 = 60 件）；
// - MIXED_ORIENTATION / MIXED_MODEL：为每个通道独立匹配纵深重复排数，使整区前沿尽量齐平，
//   若某通道库存不足以填满顶层，自动形成 PARTIAL_STACK 并将顶面留给后续局部替换/回填（docs/08 §6.10）。
func (b *MixedBlockBuilder) BuildFromPattern(
	pat WidthPattern,
	skuItems map[string][]expandedItem,
	startX, startY, startZ int,
	bounds effectiveBounds,
	maxBlockItems int,
) *MixedBlock {
	if len(pat.Slots) == 0 {
		return nil
	}
	availL := bounds.maxX - startX
	availW := bounds.maxY - startY
	availH := bounds.maxZ - startZ
	if availL <= 0 || availW <= 0 || availH <= 0 || pat.UsedWidth > availW {
		return nil
	}
	if maxBlockItems <= 0 {
		maxBlockItems = 160
	}

	// 1. 计算每个槽位在 X 方向的建议重复排数
	slotRows := make([]int, len(pat.Slots))
	if pat.Kind == BlockSingleModel && len(pat.Slots) == 1 {
		s := pat.Slots[0]
		stock := len(skuItems[s.Code])
		maxRowsByX := availL / s.Orient.L
		perRow := s.Cols * s.Layers
		if maxRowsByX < 1 || perRow < 1 || stock < 1 {
			return nil
		}
		maxRowsByStock := stock / perRow
		if maxRowsByStock < 1 {
			// 库存不足整层整排，至少尝试 1 排（允许部分层 PARTIAL_STACK）
			maxRowsByStock = 1
		}
		maxRowsByCap := maxInt(1, maxBlockItems/perRow)
		rows := minInt(maxRowsByX, minInt(maxRowsByStock, maxRowsByCap))
		if rows < 1 {
			rows = 1
		}
		slotRows[0] = rows
	} else {
		// 多槽位（同型号混向 或 多型号混排）：寻找使各槽位总纵深接近的重复排数
		// 先求每个槽位单排深度，以最长单排深度（或平衡区深度）作为基准，允许较短槽位多排 1~3 排
		targetDepth := pat.MaxDepth
		// 若同型号混向且库存充裕，尝试扩展至 2~3 倍基准纵深形成大块分区
		if pat.Kind == BlockMixedOrientation {
			totalNeedOne := 0
			for _, s := range pat.Slots {
				totalNeedOne += s.Cols * s.Layers
			}
			stock := len(skuItems[pat.Slots[0].Code])
			if totalNeedOne > 0 && stock >= totalNeedOne*2 && pat.MaxDepth*2 <= availL {
				targetDepth = minInt(availL, pat.MaxDepth*2)
			}
		}

		// 计算每 SKU 跨槽位共享的库存预算
		skuCursor := make(map[string]int, len(pat.Slots))
		for i, s := range pat.Slots {
			maxByX := availL / s.Orient.L
			if maxByX < 1 {
				return nil
			}
			desired := int(math.Round(float64(targetDepth) / float64(s.Orient.L)))
			if desired < 1 {
				desired = 1
			}
			if desired > maxByX {
				desired = maxByX
			}
			// 至少保留 1 排
			availStock := len(skuItems[s.Code]) - skuCursor[s.Code]
			perRow := maxInt(1, s.Cols*s.Layers)
			if availStock < perRow {
				desired = 1
			} else if desired*perRow > availStock {
				desired = maxInt(1, availStock/perRow)
			}
			slotRows[i] = desired
			skuCursor[s.Code] += desired * perRow
		}
	}

	// 2. 逐件展开坐标（按 X 从深到浅 -> Z 从底到顶 -> Y 从左到右，天然满足 E08/E12 顺序）
	skuOffset := make(map[string]int, len(pat.Slots))
	placements := make([]MixedBlockItemPlacement, 0, 32)
	usedByCode := make(map[string]int, len(pat.Slots))
	isPartial := false

	curY := startY
	maxXEnd := startX
	maxYEnd := startY
	maxZEnd := startZ

	for si, s := range pat.Slots {
		items := skuItems[s.Code]
		rows := slotRows[si]
		slotStartY := curY
		curY += s.WidthMm()

		// 先按底层优先再逐层向上填充（若顶层库存不足，自然留出平整的局部顶面 PARTIAL_STACK）
		for iz := 0; iz < s.Layers; iz++ {
			pz := startZ + iz*s.Orient.H
			if pz+s.Orient.H > bounds.maxZ {
				break
			}
			for ix := 0; ix < rows; ix++ {
				px := startX + ix*s.Orient.L
				if px+s.Orient.L > bounds.maxX {
					break
				}
				for iy := 0; iy < s.Cols; iy++ {
					py := slotStartY + iy*s.Orient.W
					if py+s.Orient.W > bounds.maxY {
						break
					}
					off := skuOffset[s.Code]
					if off >= len(items) {
						isPartial = true
						continue
					}
					it := items[off]
					skuOffset[s.Code] = off + 1
					usedByCode[s.Code]++
					placements = append(placements, MixedBlockItemPlacement{
						Item:   it,
						Orient: s.Orient,
						X:      px,
						Y:      py,
						Z:      pz,
					})
					if px+s.Orient.L > maxXEnd {
						maxXEnd = px + s.Orient.L
					}
					if py+s.Orient.W > maxYEnd {
						maxYEnd = py + s.Orient.W
					}
					if pz+s.Orient.H > maxZEnd {
						maxZEnd = pz + s.Orient.H
					}
				}
			}
		}
	}

	if len(placements) == 0 {
		return nil
	}

	// 按物理可装顺序重排：X 深->浅，Z 低->高，Y 左->右
	sort.SliceStable(placements, func(i, j int) bool {
		if placements[i].X != placements[j].X {
			return placements[i].X < placements[j].X
		}
		if placements[i].Z != placements[j].Z {
			return placements[i].Z < placements[j].Z
		}
		return placements[i].Y < placements[j].Y
	})

	kind := pat.Kind
	if isPartial && len(pat.Slots) == 1 && pat.Slots[0].Layers > 1 {
		kind = BlockPartialStack
	}

	return &MixedBlock{
		Kind:       kind,
		OriginX:    startX,
		OriginY:    startY,
		OriginZ:    startZ,
		BoundL:     maxXEnd - startX,
		BoundW:     maxYEnd - startY,
		BoundH:     maxZEnd - startZ,
		Placements: placements,
		UsedByCode: usedByCode,
	}
}

// commitMixedBlockTransactional 以事务方式把 MixedBlock 逐件写入 decodeState。
// 任一件触发 E01–E12（含承压/载重/门高/可达性）时完整回滚并返回 false。
func commitMixedBlockTransactional(st *decodeState, blk *MixedBlock) bool {
	if blk == nil || len(blk.Placements) == 0 {
		return false
	}
	snap := st.Clone()
	for _, pl := range blk.Placements {
		if !st.canPlaceAt(pl.Item, pl.Orient, pl.X, pl.Y, pl.Z) {
			st.Restore(snap)
			return false
		}
		st.commitPlace(pl.Item, pl.Orient, pl.X, pl.Y, pl.Z)
	}
	return true
}

// decodeHybridSingleContainer 实现 docs/08 §6.6–§6.10 混合整宽分层 + 混合货块 + 剩余空间自由回填（HYBRID 模式）。
// 1. 阶段 A：沿 X 方向由深及浅循环生成整宽组合（单型号大块 / 同型号混向 / 多型号混排）并事务性提交；
//    未占满的通道与部分堆叠顶面完整保留在 st.ems / st.eps 中。
// 2. 阶段 B（RESIDUAL_FILL + 局部顶面替换）：对所有剩余货物运行 EP/EMS 自由 3D 放置与经验评分，
//    自动填充部分货柱顶面（如 2 件 6 号顶面放 4 件 5 号）与剩余空腔。
func decodeHybridSingleContainer(
	ctx context.Context,
	c model.ContainerType,
	r model.RuleConfig,
	ordered []expandedItem,
	objective string,
	profile PatternProfile,
	maxItemsPerStep int,
) (singleBoxDecodeOutput, bool) {
	minDim := computeMinItemDim(ordered)
	st := newDecodeState(c, r, len(ordered), minDim)
	rejects := make(map[string]*rejectStats)

	// 按 SKU 分组保持顺序，严格以 Code 区分不同型号
	skuOrder := make([]string, 0, 16)
	skuItems := make(map[string][]expandedItem, 16)
	for _, it := range ordered {
		if _, exists := skuItems[it.Code]; !exists {
			skuOrder = append(skuOrder, it.Code)
		}
		skuItems[it.Code] = append(skuItems[it.Code], it)
	}

	builder := NewMixedBlockBuilder()
	b := st.bounds
	availW := b.maxY - b.minY
	availH := b.maxZ - b.minZ
	curX := b.minX

	// 阶段 A：沿 X 方向顺序放置整宽组合 / 规则块 / 混合块
	for iter := 0; iter < 64 && curX < b.maxX; iter++ {
		if ctx.Err() != nil {
			return singleBoxDecodeOutput{}, false
		}
		availL := b.maxX - curX
		if availL < minDim {
			break
		}

		patterns := builder.patternGen.Generate(skuItems, skuOrder, availL, availW, availH, objective, profile, 12)
		if len(patterns) == 0 {
			break
		}

		committed := false
		for _, pat := range patterns {
			blk := builder.BuildFromPattern(pat, skuItems, curX, b.minY, b.minZ, b, 120)
			if blk == nil {
				continue
			}
			if commitMixedBlockTransactional(st, blk) {
				// 从各 SKU 扣减已装入件
				for code, used := range blk.UsedByCode {
					if used > 0 && used <= len(skuItems[code]) {
						skuItems[code] = skuItems[code][used:]
					}
				}
				curX += blk.BoundL
				committed = true
				break
			}
		}

		if !committed {
			break
		}
	}

	// 收集阶段 A 后的剩余未装件（保持 MUST 优先与小件/适配件顺序，便于顶面局部替换与空隙填充）
	remItems := make([]expandedItem, 0)
	for _, code := range skuOrder {
		remItems = append(remItems, skuItems[code]...)
	}
	sort.SliceStable(remItems, func(i, j int) bool {
		a, b := remItems[i], remItems[j]
		if (a.Priority == model.PriorityMust) != (b.Priority == model.PriorityMust) {
			return a.Priority == model.PriorityMust
		}
		// 同型号聚合，件数较多的中等件优先尝试填满大顶面（如 4 件 5 号填 2 件 6 号顶面）
		va := int64(a.OrigL) * int64(a.OrigW) * int64(a.OrigH)
		vb := int64(b.OrigL) * int64(b.OrigW) * int64(b.OrigH)
		if va != vb {
			return va > vb
		}
		if a.Code != b.Code {
			return a.Code < b.Code
		}
		return a.ItemNo < b.ItemNo
	})

	// 阶段 B（RESIDUAL_FILL）：在已有整宽/混合块基础上，使用 EP+EMS+经验评分回填所有剩余空间与部分堆叠顶面
	candBudget := adaptiveCandidateBudget(len(remItems))
	unplaced := make([]expandedItem, 0)

	recordReject := func(code string, reason model.UnplacedReason) {
		rs := rejects[code]
		if rs == nil {
			rs = &rejectStats{}
			rejects[code] = rs
		}
		switch reason {
		case model.ReasonOverweight:
			rs.overweight++
		case model.ReasonRuleConflict:
			rs.ruleConflict++
		case model.ReasonUnreachable:
			rs.unreachable++
		default:
			rs.noSpace++
		}
	}

	for i := 0; i < len(remItems); i++ {
		if i&15 == 0 && ctx.Err() != nil {
			return singleBoxDecodeOutput{}, false
		}
		it := remItems[i]
		if len(it.Orientations) == 0 {
			unplaced = append(unplaced, it)
			continue
		}
		if st.maxWeightG > 0 && it.WeightG != nil && st.totalWeightG+*it.WeightG > st.maxWeightG {
			recordReject(it.Code, model.ReasonOverweight)
			unplaced = append(unplaced, it)
			continue
		}

		bestFound := false
		bestScore := -math.MaxFloat64
		var bestPt Point3i
		var bestCand orientCandidate
		var bestLinks []supLink
		var bestLoad map[int]float64

		for _, cand := range it.Orientations {
			pts := st.collectHybridCandidatesForCode(it.Code, cand, candBudget)
			for _, p := range pts {
				if !st.canPlaceAt(it, cand, p.X, p.Y, p.Z) {
					recordReject(it.Code, st.lastReject)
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
			unplaced = append(unplaced, it)
			continue
		}

		st.pendingLinks = bestLinks
		st.pendingLoad = bestLoad
		st.commitPlace(it, bestCand, bestPt.X, bestPt.Y, bestPt.Z)

		if i+1 < len(remItems) {
			extra := tryPlaceBlock(st, it, remItems[i+1:], bestCand, bestPt.X, bestPt.Y, bestPt.Z, maxItemsPerStep)
			i += extra
		}
	}

	return finalizeSingleBoxOutput(c, r, st, unplaced, rejects, maxItemsPerStep), true
}

// decodeHybridMultiBox 支持单箱与多箱的混合整宽+混块解码，与既有 decodeMultiBox 共享完全一致的评价与校验流程。
func decodeHybridMultiBox(
	ctx context.Context,
	c model.ContainerType,
	r model.RuleConfig,
	ordered []expandedItem,
	objective string,
	profile PatternProfile,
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
		out, ok := decodeHybridSingleContainer(ctx, c, r, remaining, objective, profile, maxItemsPerStep)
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

	cand := recomputeMultiBoxCandidate(c, r, plans, remaining, mergedRej)
	return cand, true
}
