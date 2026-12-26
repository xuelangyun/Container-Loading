package solver

import (
	"context"
	"math"
	"sort"

	"container-packing/internal/model"
)

// rejectStats 记录每类未装货物在求解过程中的候选拒绝分布（§36.3）。
type rejectStats struct {
	overweight   int
	ruleConflict int
	unreachable  int
	noSpace      int
}

// decodeOptions 控制单箱解码的堆叠策略与经验权重。
type decodeOptions struct {
	sameModelVerticalOnly bool    // 严格同型号垂直堆叠：Z > 0 时仅允许下方全部支撑件 ItemCode 相同
	expScoreWeight        float64 // 实际装箱经验评分权重（<=0 时使用默认 0.35）
}

type decodeState struct {
	container             model.ContainerType
	rules                 model.RuleConfig
	bounds                effectiveBounds
	minItemDim            int
	maxWeightG            int64
	totalWeightG          int64
	knownWeightG          int64
	hasUnknownWt          bool
	sumWX                 float64
	sumWY                 float64
	sumWZ                 float64
	totalVolMm3           int64
	totalValMin           int64
	sameModelVerticalOnly bool
	expScoreWeight        float64
	idx                   *boxIndex
	eps                   *epSet
	ems                   *emsSet
	pendingLinks          []supLink
	pendingLoad           map[int]float64
	pendingSupR           float64
	lastReject            model.UnplacedReason
}

func newDecodeState(c model.ContainerType, r model.RuleConfig, capHint int, minItemDim int) *decodeState {
	b := computeEffectiveBounds(c, r)
	if minItemDim < 1 {
		minItemDim = 1
	}
	return &decodeState{
		container:      c,
		rules:          r,
		bounds:         b,
		minItemDim:     minItemDim,
		maxWeightG:     c.EffectiveMaxWeightG(),
		expScoreWeight: 0.35,
		idx:            newBoxIndex(capHint),
		eps:            newEPSet(b),
		ems:            newEMSSet(b, minItemDim),
	}
}

func (st *decodeState) Clone() *decodeState {
	return &decodeState{
		container:             st.container,
		rules:                 st.rules,
		bounds:                st.bounds,
		minItemDim:            st.minItemDim,
		maxWeightG:            st.maxWeightG,
		totalWeightG:          st.totalWeightG,
		knownWeightG:          st.knownWeightG,
		hasUnknownWt:          st.hasUnknownWt,
		sumWX:                 st.sumWX,
		sumWY:                 st.sumWY,
		sumWZ:                 st.sumWZ,
		totalVolMm3:           st.totalVolMm3,
		totalValMin:           st.totalValMin,
		sameModelVerticalOnly: st.sameModelVerticalOnly,
		expScoreWeight:        st.expScoreWeight,
		idx:                   st.idx.Clone(),
		eps:                   st.eps.Clone(),
		ems:                   st.ems.Clone(),
	}
}

func (st *decodeState) Restore(snap *decodeState) {
	st.totalWeightG = snap.totalWeightG
	st.knownWeightG = snap.knownWeightG
	st.hasUnknownWt = snap.hasUnknownWt
	st.sumWX = snap.sumWX
	st.sumWY = snap.sumWY
	st.sumWZ = snap.sumWZ
	st.totalVolMm3 = snap.totalVolMm3
	st.totalValMin = snap.totalValMin
	st.idx = snap.idx
	st.eps = snap.eps
	st.ems = snap.ems
	st.pendingLinks = nil
	st.pendingLoad = nil
	st.pendingSupR = 0
}

func (st *decodeState) canPlaceAt(it expandedItem, cand orientCandidate, x, y, z int) bool {
	// E01 & E09: 边界与门口净空
	if x < st.bounds.minX || x+cand.L > st.bounds.maxX ||
		y < st.bounds.minY || y+cand.W > st.bounds.maxY ||
		z < st.bounds.minZ || z+cand.H > st.bounds.maxZ {
		st.lastReject = model.ReasonNoSpace
		return false
	}
	if !st.rules.RelaxedLayout && (st.container.LoadingMode == "" || st.container.LoadingMode == "DOOR") &&
		(cand.W > st.bounds.doorMaxW || cand.H > st.bounds.doorMaxZ) {
		st.lastReject = model.ReasonNoSpace
		return false
	}
	// E11: 总载重硬约束
	if st.maxWeightG > 0 && it.WeightG != nil && st.totalWeightG+*it.WeightG > st.maxWeightG {
		st.lastReject = model.ReasonOverweight
		return false
	}
	// E04: topMustBeRaised 规则
	if !st.rules.RelaxedLayout && it.LevelTag == model.LevelTop && st.rules.TopMustBeRaised && z == 0 {
		st.lastReject = model.ReasonRuleConflict
		return false
	}
	// E02: 3D 重叠
	if st.idx.HasOverlap(x, y, z, cand.L, cand.W, cand.H) {
		st.lastReject = model.ReasonNoSpace
		return false
	}
	// E04: 严格 TOP（NO_CARGO_ABOVE）
	if !st.rules.RelaxedLayout && st.idx.ViolatesStrictTop(x, y, z, cand.L, cand.W, cand.H, it.LevelTag, st.rules.ToleranceMm) {
		st.lastReject = model.ReasonRuleConflict
		return false
	}
	// E08: 装载路径可达性（扫掠体 [x, L]）
	if !st.rules.RelaxedLayout && !st.idx.IsReachableFromDoor(x, y, z, cand.L, cand.W, cand.H, st.container.LengthMm) {
		st.lastReject = model.ReasonUnreachable
		return false
	}
	// E03 + E05 + E10: 支撑率、BOTTOM 支撑类型、底面中心凸包
	links, supRatio, ok := st.idx.CheckSupport(x, y, z, cand.L, cand.W, it.LevelTag, st.rules)
	if !ok {
		st.lastReject = model.ReasonRuleConflict
		return false
	}
	// 同型号垂直堆叠硬模式（用于 SAME_MODEL 备选方案）：Z > 0 时仅允许下方全部支撑件与当前型号一致
	if st.sameModelVerticalOnly && z > st.bounds.minZ {
		for _, lk := range links {
			if st.idx.boxes[lk.idx].item.Code != it.Code {
				st.lastReject = model.ReasonRuleConflict
				return false
			}
		}
	}
	// E07: 多层累计承压
	var deltas map[int]float64
	if !st.rules.RelaxedLayout {
		var loadOK bool
		deltas, loadOK = st.idx.tryPropagateLoad(it.WeightG, links)
		if !loadOK {
			st.lastReject = model.ReasonRuleConflict
			return false
		}
	}
	st.pendingLinks = links
	st.pendingLoad = deltas
	st.pendingSupR = supRatio
	st.lastReject = ""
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
	st.ems.UpdateAfterPlace(x, y, z, cand.L, cand.W, cand.H, it.LevelTag == model.LevelTop)

	if it.WeightG != nil {
		wg := *it.WeightG
		st.totalWeightG += wg
		st.knownWeightG += wg
		st.sumWX += float64(wg) * (float64(x) + float64(cand.L)/2.0)
		st.sumWY += float64(wg) * (float64(y) + float64(cand.W)/2.0)
		st.sumWZ += float64(wg) * (float64(z) + float64(cand.H)/2.0)
	} else {
		st.hasUnknownWt = true
	}
	st.totalVolMm3 += int64(cand.L) * int64(cand.W) * int64(cand.H)
	if it.ValueMinor != nil {
		st.totalValMin += *it.ValueMinor
	}
	st.pendingLinks = nil
	st.pendingLoad = nil
	st.pendingSupR = 0
}

// collectHybridCandidates 合并 EP 极值点与 EMS 最大剩余空间角点并去重（§18）。
func (st *decodeState) collectHybridCandidates(cand orientCandidate, budget int) []Point3i {
	return st.collectHybridCandidatesForCode("", cand, budget)
}

// collectHybridCandidatesForCode 在合并 EP 与 EMS 候选点之前，优先注入同型号已装货物正上方的位置（§21A.4）。
func (st *decodeState) collectHybridCandidatesForCode(itemCode string, cand orientCandidate, budget int) []Point3i {
	if budget <= 0 {
		budget = 128
	}
	st.eps.Sort()
	seen := make(map[Point3i]struct{}, budget)
	out := make([]Point3i, 0, budget)

	addPt := func(p Point3i) bool {
		if p.X < st.bounds.minX || p.X+cand.L > st.bounds.maxX ||
			p.Y < st.bounds.minY || p.Y+cand.W > st.bounds.maxY ||
			p.Z < st.bounds.minZ || p.Z+cand.H > st.bounds.maxZ {
			return false
		}
		if _, ok := seen[p]; ok {
			return false
		}
		seen[p] = struct{}{}
		out = append(out, p)
		return len(out) >= budget
	}

	// 0. 同型号正上方候选位置（§21A.4：优先生成同型号垂直堆叠位置，按深处优先）
	if itemCode != "" && len(st.idx.boxes) > 0 {
		sameTopLimit := budget / 4
		if sameTopLimit < 16 {
			sameTopLimit = 16
		}
		sameTopAdded := 0
		for i := range st.idx.boxes {
			b := &st.idx.boxes[i]
			if b.item.Code != itemCode || b.item.LevelTag == model.LevelTop {
				continue
			}
			topZ := b.z + b.h
			if topZ+cand.H > st.bounds.maxZ {
				continue
			}
			if addPt(Point3i{X: b.x, Y: b.y, Z: topZ}) {
				return out
			}
			sameTopAdded++
			if sameTopAdded >= sameTopLimit {
				break
			}
		}
	}

	// 1. EMS 空间角点（深处原点优先 + 右靠壁对齐点，能直接过滤尺寸不足的空腔）
	emsLimit := budget / 2
	if emsLimit < 24 {
		emsLimit = 24
	}
	emsAdded := 0
	for _, sp := range st.ems.spaces {
		if !sp.Fits(cand.L, cand.W, cand.H) {
			continue
		}
		if addPt(Point3i{X: sp.X, Y: sp.Y, Z: sp.Z}) {
			return out
		}
		emsAdded++
		// 右壁贴合角点（改善成排与重心平衡）
		rightY := sp.Y + sp.W - cand.W
		if rightY > sp.Y {
			if addPt(Point3i{X: sp.X, Y: rightY, Z: sp.Z}) {
				return out
			}
			emsAdded++
		}
		if emsAdded >= emsLimit {
			break
		}
	}

	// 2. EP 极值点（保证高覆盖率）
	for _, p := range st.eps.pts {
		if addPt(p) {
			return out
		}
	}

	sort.Slice(out, func(i, j int) bool {
		if out[i].X != out[j].X {
			return out[i].X < out[j].X
		}
		if out[i].Z != out[j].Z {
			return out[i].Z < out[j].Z
		}
		return out[i].Y < out[j].Y
	})
	return out
}

// scoreCandidate 按照 §21.2-21.10 计算合法候选位置的综合评分（越大越优）。
func (st *decodeState) scoreCandidate(it expandedItem, cand orientCandidate, p Point3i, supRatio float64) float64 {
	c := st.container
	// 1. 深处引导（确保沿 -X 从箱底向箱门推进，避免前堵后空）
	depthScore := 1.0 - float64(p.X-st.bounds.minX)/float64(maxInt(1, st.bounds.maxX-st.bounds.minX))

	// 2. 支撑评分（§21.3）
	supportScore := supRatio

	// 3. 贴墙、同类、成排对齐评分（§21.4 - §21.6）
	cm := st.idx.ComputeContactMetrics(p.X, p.Y, p.Z, cand.L, cand.W, cand.H, it.Code, cand.Orient, st.bounds)

	// 4. 高度惩罚（§21.7）
	heightPenalty := float64(p.Z) / float64(maxInt(1, c.HeightMm))
	if it.LevelTag == model.LevelBottom {
		heightPenalty *= 2.0
	}

	// 5. 深处/边缘碎片空隙惩罚（§21.8）
	deepGapPenalty := 0.0
	remYRight := st.bounds.maxY - (p.Y + cand.W)
	if remYRight > 0 && remYRight < st.minItemDim {
		deepGapPenalty += 0.5
	}
	remZTop := st.bounds.maxZ - (p.Z + cand.H)
	if remZTop > 0 && remZTop < st.minItemDim {
		deepGapPenalty += 0.5
	}

	// 6. TOP 上方禁放空间损失惩罚（§21.9）
	topLossPenalty := 0.0
	if it.LevelTag == model.LevelTop {
		topLossPenalty = float64(maxInt(0, st.bounds.maxZ-(p.Z+cand.H))) / float64(maxInt(1, st.bounds.maxZ))
		// TOP 放高处减少浪费，因此弱化高度惩罚
		heightPenalty *= 0.2
	}

	// 7. 增量重心偏移惩罚（§21.10，仅当重量已知时启用）
	gravityPenalty := 0.0
	if !st.hasUnknownWt && it.WeightG != nil && *it.WeightG > 0 {
		wg := float64(*it.WeightG)
		newWt := float64(st.knownWeightG) + wg
		if newWt > 0 {
			nx := (st.sumWX + wg*(float64(p.X)+float64(cand.L)/2.0)) / newWt
			ny := (st.sumWY + wg*(float64(p.Y)+float64(cand.W)/2.0)) / newWt
			nz := (st.sumWZ + wg*(float64(p.Z)+float64(cand.H)/2.0)) / newWt
			offX := absFloat(nx-float64(c.LengthMm)/2.0) / float64(maxInt(1, c.LengthMm))
			offY := absFloat(ny-float64(c.WidthMm)/2.0) / float64(maxInt(1, c.WidthMm))
			offZ := nz / float64(maxInt(1, c.HeightMm))
			gravityPenalty = 0.4*offX + 0.4*offY + 0.2*offZ
		}
	}

	// 8. 实际装箱经验评分（§21A / v2.5：同型号垂直堆叠、下重上轻、下大上小、上下对齐、同型号水平相邻、规整度）
	expScore := st.computeStackingExperienceScore(it, cand, p, cm, st.pendingLinks)
	expW := st.expScoreWeight
	if expW <= 0 {
		expW = 0.35
	}

	// 综合评分（§21.2 权重 + §21A 实际装箱经验软约束引导 + 深处推进主权）
	return depthScore*1.20 +
		0.20*supportScore +
		0.10*cm.wallScore +
		0.10*cm.sameTypeScore +
		0.15*cm.rowScore +
		expW*expScore -
		0.12*heightPenalty -
		0.15*deepGapPenalty -
		0.18*topLossPenalty -
		0.05*gravityPenalty
}

type singleBoxDecodeOutput struct {
	placements   []model.Placement
	boxes        []placedBox
	unplaced     []expandedItem
	rejections   map[string]*rejectStats
	stepCount    int
	totalVolMm3  int64
	totalWeightG int64
	totalValMin  int64
	mustPlaced   int
	topWastedVol int64
	cogOffset    float64
	hasUnknownWt bool
}

func computeMinItemDim(items []expandedItem) int {
	minD := math.MaxInt
	for _, it := range items {
		for _, o := range it.Orientations {
			d := minInt(o.L, minInt(o.W, o.H))
			if d > 0 && d < minD {
				minD = d
			}
		}
	}
	if minD == math.MaxInt {
		return 1
	}
	return minD
}

func adaptiveCandidateBudget(n int) int {
	switch {
	case n <= 200:
		return 220
	case n <= 1000:
		return 128
	case n <= 5000:
		return 64
	default:
		return 32
	}
}

// decodeSingleContainer 使用混合 EP+EMS 候选空间 + 多因子评分 + 事务型同类成块 + 依赖图拓扑排序生成单箱合法方案。
func decodeSingleContainer(
	ctx context.Context,
	c model.ContainerType,
	r model.RuleConfig,
	ordered []expandedItem,
	orientPref []float64,
	blockBuild bool,
	maxItemsPerStep int,
) (singleBoxDecodeOutput, bool) {
	return decodeSingleContainerWithOpts(ctx, c, r, ordered, orientPref, blockBuild, maxItemsPerStep, decodeOptions{})
}

func decodeSingleContainerWithOpts(
	ctx context.Context,
	c model.ContainerType,
	r model.RuleConfig,
	ordered []expandedItem,
	orientPref []float64,
	blockBuild bool,
	maxItemsPerStep int,
	opts decodeOptions,
) (singleBoxDecodeOutput, bool) {
	minDim := computeMinItemDim(ordered)
	st := newDecodeState(c, r, len(ordered), minDim)
	st.sameModelVerticalOnly = opts.sameModelVerticalOnly
	if opts.expScoreWeight > 0 {
		st.expScoreWeight = opts.expScoreWeight
	}
	unplaced := make([]expandedItem, 0)
	rejects := make(map[string]*rejectStats)
	candBudget := adaptiveCandidateBudget(len(ordered))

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

	for i := 0; i < len(ordered); i++ {
		if i&15 == 0 && ctx.Err() != nil {
			return singleBoxDecodeOutput{}, false
		}
		it := ordered[i]
		if len(it.Orientations) == 0 {
			unplaced = append(unplaced, it)
			continue
		}

		// 快速载重剪枝（E11）
		if st.maxWeightG > 0 && it.WeightG != nil && st.totalWeightG+*it.WeightG > st.maxWeightG {
			recordReject(it.Code, model.ReasonOverweight)
			unplaced = append(unplaced, it)
			continue
		}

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

		bestFound := false
		bestScore := -math.MaxFloat64
		var bestPt Point3i
		var bestCand orientCandidate
		var bestLinks []supLink
		var bestLoad map[int]float64

		for oi := 0; oi < len(it.Orientations); oi++ {
			cand := it.Orientations[(prefIdx+oi)%len(it.Orientations)]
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
			if bestFound && oi == 0 && len(ordered) > 400 {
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

	return finalizeSingleBoxOutput(c, r, st, unplaced, rejects, maxItemsPerStep), true
}

func finalizeSingleBoxOutput(
	c model.ContainerType,
	r model.RuleConfig,
	st *decodeState,
	unplaced []expandedItem,
	rejects map[string]*rejectStats,
	maxItemsPerStep int,
) singleBoxDecodeOutput {
	placements, stepCount, err := assignSeqAndSteps(st.idx.boxes, maxItemsPerStep, c.LengthMm, r.ToleranceMm)
	if err != nil {
		// 自由参考模式允许忽略直推路径顺序，按由底到顶、由里到外生成自然参考序号
		if r.RelaxedLayout {
			sorted := make([]placedBox, len(st.idx.boxes))
			copy(sorted, st.idx.boxes)
			sort.SliceStable(sorted, func(i, j int) bool {
				if sorted[i].z != sorted[j].z {
					return sorted[i].z < sorted[j].z
				}
				if sorted[i].x != sorted[j].x {
					return sorted[i].x < sorted[j].x
				}
				if sorted[i].y != sorted[j].y {
					return sorted[i].y < sorted[j].y
				}
				if sorted[i].item.Code != sorted[j].item.Code {
					return sorted[i].item.Code < sorted[j].item.Code
				}
				return sorted[i].item.ItemNo < sorted[j].item.ItemNo
			})
			placements, stepCount, _ = assignSeqAndSteps(sorted, maxItemsPerStep, 0, r.ToleranceMm)
		} else {
			// 理论上逐步 E08/E12 构造不会成环；兜底按原放置顺序输出以交由独立校验器拦截
			placements, stepCount, _ = assignSeqAndSteps(st.idx.boxes, maxItemsPerStep, 0, r.ToleranceMm)
		}
	}

	mustPlaced := 0
	var topWasted int64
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
	}

	cogOff := 0.0
	if !st.hasUnknownWt && st.knownWeightG > 0 && c.LengthMm > 0 && c.WidthMm > 0 {
		cx := st.sumWX / float64(st.knownWeightG)
		cy := st.sumWY / float64(st.knownWeightG)
		cogOff = absFloat(cx-float64(c.LengthMm)/2.0)/float64(c.LengthMm) +
			absFloat(cy-float64(c.WidthMm)/2.0)/float64(c.WidthMm)
	}

	boxesCopy := make([]placedBox, len(st.idx.boxes))
	copy(boxesCopy, st.idx.boxes)

	return singleBoxDecodeOutput{
		placements:   placements,
		boxes:        boxesCopy,
		unplaced:     unplaced,
		rejections:   rejects,
		stepCount:    stepCount,
		totalVolMm3:  st.totalVolMm3,
		totalWeightG: st.totalWeightG,
		totalValMin:  st.totalValMin,
		mustPlaced:   mustPlaced,
		topWastedVol: topWasted,
		cogOffset:    cogOff,
		hasUnknownWt: st.hasUnknownWt,
	}
}
