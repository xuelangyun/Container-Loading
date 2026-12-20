package solver

import (
	"fmt"
	"sort"
	"strings"

	"container-packing/internal/model"
)

// BlockKind 定义 docs/08 §6.8 中的 8 类货块类型。
type BlockKind string

const (
	BlockSingleModel      BlockKind = "SINGLE_MODEL"
	BlockMixedOrientation BlockKind = "MIXED_ORIENTATION"
	BlockMixedModel       BlockKind = "MIXED_MODEL"
	BlockFullWidth        BlockKind = "FULL_WIDTH"
	BlockVerticalStack    BlockKind = "VERTICAL_STACK"
	BlockCompositeRow     BlockKind = "COMPOSITE_ROW"
	BlockPartialStack     BlockKind = "PARTIAL_STACK"
	BlockResidualFill     BlockKind = "RESIDUAL_FILL"
)

// StackCandidate 表示垂直货柱候选（docs/08 §6.4）。
// 货柱仅用于优化搜索，最终必须逐件展开并通过独立物理校验。
type StackCandidate struct {
	ID               string
	ModelCode        string
	Orient           orientCandidate
	L                int
	W                int
	H                int
	Layers           int
	ItemIDs          []string
	WeightKnown      bool
	KnownWeightGrams int64
}

// computeSafeVerticalLayers 在严格遵守箱门有效高度、TOP 禁压、内部承压上限与库存的前提下，
// 计算同型号货物可形成的最大安全垂直层数（REAL-TEST-011 / docs/08 §6.4）。
func computeSafeVerticalLayers(sample expandedItem, cand orientCandidate, availH int, stock int) int {
	if cand.H <= 0 || availH < cand.H || stock <= 0 {
		return 0
	}
	maxLayers := availH / cand.H
	if maxLayers < 1 {
		return 0
	}
	// TOP 货物顶面禁压，垂直层数固定为 1
	if sample.LevelTag == model.LevelTop {
		maxLayers = 1
	}
	// 承压上限检查（E07）：底层件承受上方 (layers-1) 件的累计重量
	if maxLayers > 1 && sample.MaxLoadG != nil {
		if sample.WeightG != nil && *sample.WeightG > 0 {
			byLoad := int(*sample.MaxLoadG/(*sample.WeightG)) + 1
			if byLoad < 1 {
				byLoad = 1
			}
			if byLoad < maxLayers {
				maxLayers = byLoad
			}
		} else if *sample.MaxLoadG == 0 {
			maxLayers = 1
		}
	}
	if stock < maxLayers {
		maxLayers = stock
	}
	return maxLayers
}

// BuildStackCandidates 为同一型号库存生成 1..maxLayers 的垂直货柱候选（高柱优先）。
func BuildStackCandidates(items []expandedItem, bounds effectiveBounds) []StackCandidate {
	if len(items) == 0 {
		return nil
	}
	availL := bounds.maxX - bounds.minX
	availW := bounds.maxY - bounds.minY
	availH := bounds.maxZ - bounds.minZ
	if availL <= 0 || availW <= 0 || availH <= 0 {
		return nil
	}

	sample := items[0]
	out := make([]StackCandidate, 0, len(sample.Orientations)*3)
	for _, cand := range sample.Orientations {
		if cand.L > availL || cand.W > availW || cand.H > availH {
			continue
		}
		maxL := computeSafeVerticalLayers(sample, cand, availH, len(items))
		for layers := maxL; layers >= 1; layers-- {
			ids := make([]string, layers)
			wtKnown := true
			var wtSum int64
			for k := 0; k < layers; k++ {
				ids[k] = model.FormatItemUID(items[k].Code, items[k].ItemNo)
				if items[k].WeightG == nil {
					wtKnown = false
				} else {
					wtSum += *items[k].WeightG
				}
			}
			out = append(out, StackCandidate{
				ID:               fmt.Sprintf("STK-%s-%s-%d", sample.Code, cand.Orient, layers),
				ModelCode:        sample.Code,
				Orient:           cand,
				L:                cand.L,
				W:                cand.W,
				H:                cand.H * layers,
				Layers:           layers,
				ItemIDs:          ids,
				WeightKnown:      wtKnown,
				KnownWeightGrams: wtSum,
			})
		}
	}
	return out
}

// WidthSlot 表示整宽组合中沿 Y 方向的一组同型号同朝向垂直货柱列。
type WidthSlot struct {
	Code      string
	Orient    orientCandidate
	Cols      int // Y 方向并排列数
	Layers    int // Z 方向垂直层数（受门高/承压/库存约束）
	MaxLayers int // 理论最大垂直层数（无库存折减时）
	LevelTag  model.LevelTag
	Priority  model.Priority
}

func (s WidthSlot) WidthMm() int  { return s.Orient.W * s.Cols }
func (s WidthSlot) HeightMm() int { return s.Orient.H * s.Layers }
func (s WidthSlot) ItemsPerRow() int {
	return s.Cols * s.Layers
}

// WidthPattern 表示一条充分利用集装箱有效宽度的横向组合方案（docs/08 §6.6）。
type WidthPattern struct {
	Kind      BlockKind
	Slots     []WidthSlot
	UsedWidth int
	RemWidth  int
	WidthUtil float64
	MaxDepth  int
	MinDepth  int
	AvgHeight float64
	Score     float64
}

// patternOption 为 DFS 枚举用的单个 (型号, 朝向) 候选条目。
type patternOption struct {
	skuIdx     int
	code       string
	orient     orientCandidate
	maxLayers  int
	stock      int
	levelTag   model.LevelTag
	priority   model.Priority
	valueMinor int64
	unitVol    int64
}

// WidthPatternGenerator 使用有界 DFS + 分支限界与缓存生成高质量整宽组合（docs/08 §6.6）。
type WidthPatternGenerator struct {
	cache map[string][]WidthPattern
}

func NewWidthPatternGenerator() *WidthPatternGenerator {
	return &WidthPatternGenerator{
		cache: make(map[string][]WidthPattern, 32),
	}
}

// PatternProfile 控制整宽组合评分偏好，用于构造多样化的混合候选解。
type PatternProfile int

const (
	ProfileWidthBalanced PatternProfile = iota // 均衡：高箱宽利用 + 纵深对齐 + 同型号集中
	ProfileSingleModel                         // 强偏同型号大块 / 同型号混向
	ProfileDepthFlush                          // 强偏纵深一致与高度满载
)

// Generate 生成满足有效边界（含 DOOR 门宽/门高净空）与剩余库存约束的整宽组合列表（按得分降序）。
func (g *WidthPatternGenerator) Generate(
	skuItems map[string][]expandedItem,
	skuOrder []string,
	availL, availW, availH int,
	objective string,
	profile PatternProfile,
	maxResults int,
) []WidthPattern {
	if availL <= 0 || availW <= 0 || availH <= 0 || len(skuOrder) == 0 {
		return nil
	}
	if maxResults <= 0 {
		maxResults = 24
	}

	// 1. 构造合法 (Code, Orient) 选项列表并生成缓存键
	type skuMeta struct {
		code  string
		stock int
	}
	activeSKUs := make([]skuMeta, 0, len(skuOrder))
	opts := make([]patternOption, 0, len(skuOrder)*2)
	var keyBuf strings.Builder
	fmt.Fprintf(&keyBuf, "%d:%d:%d:%s:%d|", availL, availW, availH, objective, profile)

	for _, code := range skuOrder {
		list := skuItems[code]
		if len(list) == 0 {
			continue
		}
		sample := list[0]
		skuIdx := len(activeSKUs)
		validForSKU := 0
		for _, cand := range sample.Orientations {
			if cand.L > availL || cand.W > availW || cand.H > availH {
				continue
			}
			// 高度与承压上限（先按不限库存算理论层数，再按库存封顶）
			maxL := computeSafeVerticalLayers(sample, cand, availH, len(list))
			if maxL < 1 {
				continue
			}
			var valM int64
			if sample.ValueMinor != nil {
				valM = *sample.ValueMinor
			}
			opts = append(opts, patternOption{
				skuIdx:     skuIdx,
				code:       code,
				orient:     cand,
				maxLayers:  maxL,
				stock:      len(list),
				levelTag:   sample.LevelTag,
				priority:   sample.Priority,
				valueMinor: valM,
				unitVol:    int64(cand.L) * int64(cand.W) * int64(cand.H),
			})
			validForSKU++
		}
		if validForSKU > 0 {
			activeSKUs = append(activeSKUs, skuMeta{code: code, stock: len(list)})
			// 缓存键按库存上限分段（超过单排+满层需求后，额外库存不影响单排宽度组合结构）
			cappedStock := len(list)
			if cappedStock > 32 {
				cappedStock = 32
			}
			fmt.Fprintf(&keyBuf, "%s=%d,", code, cappedStock)
		}
	}
	if len(opts) == 0 {
		return nil
	}

	cacheKey := keyBuf.String()
	if cached, ok := g.cache[cacheKey]; ok {
		out := make([]WidthPattern, len(cached))
		copy(out, cached)
		return out
	}

	// 限制参与组合枚举的选项数量，防止超多 SKU 时组合爆炸
	sort.SliceStable(opts, func(i, j int) bool {
		a, b := opts[i], opts[j]
		if (a.priority == model.PriorityMust) != (b.priority == model.PriorityMust) {
			return a.priority == model.PriorityMust
		}
		// 大批量或大底面积优先参与整宽组合
		sa := int64(a.stock) * a.unitVol
		sb := int64(b.stock) * b.unitVol
		if sa != sb {
			return sa > sb
		}
		if a.orient.W != b.orient.W {
			return a.orient.W > b.orient.W
		}
		if a.code != b.code {
			return a.code < b.code
		}
		return a.orient.Orient < b.orient.Orient
	})
	if len(opts) > 24 {
		opts = opts[:24]
	}

	// 按宽度降序排列以加速剪枝，同时计算后缀最小宽度
	sort.SliceStable(opts, func(i, j int) bool {
		if opts[i].orient.W != opts[j].orient.W {
			return opts[i].orient.W > opts[j].orient.W
		}
		if opts[i].code != opts[j].code {
			return opts[i].code < opts[j].code
		}
		return opts[i].orient.Orient < opts[j].orient.Orient
	})

	minWidthFrom := make([]int, len(opts)+1)
	minWidthFrom[len(opts)] = availW + 1
	for i := len(opts) - 1; i >= 0; i-- {
		minWidthFrom[i] = minInt(opts[i].orient.W, minWidthFrom[i+1])
	}

	remStock := make([]int, len(activeSKUs))
	for i, m := range activeSKUs {
		remStock[i] = m.stock
	}

	// 2. 有界 DFS 枚举最多 3 个 slot 的整宽组合（支持单型号、同型号混向、多型号混排）
	const maxDistinctSlots = 3
	const maxNodesVisited = 6000
	nodesVisited := 0

	rawPatterns := make([]WidthPattern, 0, 64)
	curSlots := make([]WidthSlot, 0, maxDistinctSlots)

	recordPattern := func(usedW int) {
		if len(curSlots) == 0 || usedW <= 0 {
			return
		}
		widthUtil := float64(usedW) / float64(availW)
		// 仅保留宽度利用率 >= 0.70 的组合，或单列大件（避免遗漏极宽货物）
		if widthUtil < 0.70 && !(len(curSlots) == 1 && curSlots[0].Cols == 1 && usedW*2 >= availW) {
			return
		}
		pat := buildScoredWidthPattern(curSlots, usedW, availW, availH, objective, profile)
		rawPatterns = append(rawPatterns, pat)
	}

	var dfs func(startIdx int, usedW int)
	dfs = func(startIdx int, usedW int) {
		nodesVisited++
		if nodesVisited > maxNodesVisited {
			return
		}
		remW := availW - usedW
		if len(curSlots) > 0 {
			// 如果剩余宽度已放不下任何更小选项，或者已达到槽位上限，记录当前组合
			if remW < minWidthFrom[startIdx] || len(curSlots) >= maxDistinctSlots {
				recordPattern(usedW)
				return
			}
			// 已经达到较高宽度利用率时也作为一个完整候选记录
			if float64(usedW)/float64(availW) >= 0.85 {
				recordPattern(usedW)
			}
		}

		for idx := startIdx; idx < len(opts); idx++ {
			if nodesVisited > maxNodesVisited {
				return
			}
			op := opts[idx]
			if op.orient.W > remW {
				continue
			}
			stock := remStock[op.skuIdx]
			if stock <= 0 {
				continue
			}
			maxColsByW := remW / op.orient.W
			maxCols := minInt(maxColsByW, stock)
			if maxCols < 1 {
				continue
			}

			// 从最大列数向 1 枚举，优先探索紧凑满宽方案
			for cols := maxCols; cols >= 1; cols-- {
				// 计算该槽位可用层数（优先尽量堆满安全层数）
				layers := minInt(op.maxLayers, stock/cols)
				if layers < 1 {
					layers = 1
				}
				consume := cols * layers
				if consume > stock {
					consume = cols
					layers = 1
				}

				remStock[op.skuIdx] -= consume
				curSlots = append(curSlots, WidthSlot{
					Code:      op.code,
					Orient:    op.orient,
					Cols:      cols,
					Layers:    layers,
					MaxLayers: op.maxLayers,
					LevelTag:  op.levelTag,
					Priority:  op.priority,
				})

				dfs(idx+1, usedW+cols*op.orient.W)

				curSlots = curSlots[:len(curSlots)-1]
				remStock[op.skuIdx] += consume
			}
		}
	}

	dfs(0, 0)

	// 若未找到 >= 70% 宽度的组合，兜底添加每个选项的单型号最大列组合
	if len(rawPatterns) == 0 {
		for _, op := range opts {
			cols := minInt(availW/op.orient.W, op.stock)
			if cols < 1 {
				continue
			}
			layers := minInt(op.maxLayers, op.stock/cols)
			if layers < 1 {
				layers = 1
			}
			slot := WidthSlot{
				Code:      op.code,
				Orient:    op.orient,
				Cols:      cols,
				Layers:    layers,
				MaxLayers: op.maxLayers,
				LevelTag:  op.levelTag,
				Priority:  op.priority,
			}
			rawPatterns = append(rawPatterns, buildScoredWidthPattern([]WidthSlot{slot}, cols*op.orient.W, availW, availH, objective, profile))
		}
	}

	// 按评分降序排列并去重
	sort.SliceStable(rawPatterns, func(i, j int) bool {
		if absFloat(rawPatterns[i].Score-rawPatterns[j].Score) > 1e-6 {
			return rawPatterns[i].Score > rawPatterns[j].Score
		}
		if rawPatterns[i].UsedWidth != rawPatterns[j].UsedWidth {
			return rawPatterns[i].UsedWidth > rawPatterns[j].UsedWidth
		}
		return len(rawPatterns[i].Slots) < len(rawPatterns[j].Slots)
	})

	seenSig := make(map[string]struct{}, maxResults)
	deduped := make([]WidthPattern, 0, minInt(len(rawPatterns), maxResults))
	for _, pat := range rawPatterns {
		sig := patternSignature(pat.Slots)
		if _, exists := seenSig[sig]; exists {
			continue
		}
		seenSig[sig] = struct{}{}
		deduped = append(deduped, pat)
		if len(deduped) >= maxResults {
			break
		}
	}

	if len(g.cache) < 256 {
		cp := make([]WidthPattern, len(deduped))
		copy(cp, deduped)
		g.cache[cacheKey] = cp
	}
	return deduped
}

func patternSignature(slots []WidthSlot) string {
	parts := make([]string, len(slots))
	for i, s := range slots {
		parts[i] = fmt.Sprintf("%s:%s:%dx%d", s.Code, s.Orient.Orient, s.Cols, s.Layers)
	}
	sort.Strings(parts)
	return strings.Join(parts, "|")
}

func classifyPatternKind(slots []WidthSlot) BlockKind {
	if len(slots) == 0 {
		return BlockCompositeRow
	}
	codes := make(map[string]struct{}, len(slots))
	orients := make(map[model.Orientation]struct{}, len(slots))
	totalCols := 0
	for _, s := range slots {
		codes[s.Code] = struct{}{}
		orients[s.Orient.Orient] = struct{}{}
		totalCols += s.Cols
	}
	if len(codes) == 1 {
		if len(orients) > 1 {
			return BlockMixedOrientation
		}
		if totalCols == 1 && slots[0].Layers > 1 {
			return BlockVerticalStack
		}
		return BlockSingleModel
	}
	return BlockMixedModel
}

// buildScoredWidthPattern 综合评估整宽组合（docs/08 §6.6：不唯剩余宽度论）。
func buildScoredWidthPattern(
	slots []WidthSlot,
	usedW, availW, availH int,
	objective string,
	profile PatternProfile,
) WidthPattern {
	cp := make([]WidthSlot, len(slots))
	copy(cp, slots)

	// 排序槽位：大件/多列靠左，使混合排结构更规整稳定
	sort.SliceStable(cp, func(i, j int) bool {
		if cp[i].LevelTag != cp[j].LevelTag {
			if cp[i].LevelTag == model.LevelBottom {
				return true
			}
			if cp[j].LevelTag == model.LevelBottom {
				return false
			}
		}
		if cp[i].Orient.W*cp[i].Cols != cp[j].Orient.W*cp[j].Cols {
			return cp[i].Orient.W*cp[i].Cols > cp[j].Orient.W*cp[j].Cols
		}
		if cp[i].Code != cp[j].Code {
			return cp[i].Code < cp[j].Code
		}
		return cp[i].Orient.Orient < cp[j].Orient.Orient
	})

	minL, maxL := cp[0].Orient.L, cp[0].Orient.L
	minH, maxH := cp[0].HeightMm(), cp[0].HeightMm()
	var sumWeightedH float64
	var sumVertRatio float64
	mustItems := 0
	totalItems := 0
	hasTop := false
	hasNonTop := false
	distinctCodes := make(map[string]struct{}, len(cp))

	for _, s := range cp {
		distinctCodes[s.Code] = struct{}{}
		if s.Orient.L < minL {
			minL = s.Orient.L
		}
		if s.Orient.L > maxL {
			maxL = s.Orient.L
		}
		h := s.HeightMm()
		if h < minH {
			minH = h
		}
		if h > maxH {
			maxH = h
		}
		sumWeightedH += float64(h) * float64(s.WidthMm())
		if s.MaxLayers > 0 {
			sumVertRatio += float64(s.Layers) / float64(s.MaxLayers)
		} else {
			sumVertRatio += 1.0
		}
		cnt := s.ItemsPerRow()
		totalItems += cnt
		if s.Priority == model.PriorityMust {
			mustItems += cnt
		}
		if s.LevelTag == model.LevelTop {
			hasTop = true
		} else {
			hasNonTop = true
		}
	}

	widthUtil := float64(usedW) / float64(maxInt(1, availW))
	depthMatch := float64(minL) / float64(maxInt(1, maxL))
	heightMatch := float64(minH) / float64(maxInt(1, maxH))
	avgH := sumWeightedH / float64(maxInt(1, usedW))
	heightUtil := avgH / float64(maxInt(1, availH))
	if heightUtil > 1.0 {
		heightUtil = 1.0
	}
	vertFullness := sumVertRatio / float64(len(cp))

	concentration := 1.0
	switch len(distinctCodes) {
	case 1:
		concentration = 1.0
	case 2:
		concentration = 0.72
	default:
		concentration = 0.50
	}

	mustScore := 0.0
	if mustItems > 0 && totalItems > 0 {
		mustScore = 0.25 + 0.15*(float64(mustItems)/float64(totalItems))
	}

	topPenalty := 0.0
	if hasTop && hasNonTop {
		topPenalty = 0.08
	}

	// 按 profile 调整权重组合
	wWidth, wDepth, wHeight, wConc, wVert := 0.34, 0.18, 0.20, 0.16, 0.12
	switch profile {
	case ProfileSingleModel:
		wWidth, wDepth, wHeight, wConc, wVert = 0.28, 0.14, 0.18, 0.28, 0.12
	case ProfileDepthFlush:
		wWidth, wDepth, wHeight, wConc, wVert = 0.30, 0.28, 0.22, 0.10, 0.10
	}

	score := wWidth*widthUtil +
		wDepth*depthMatch +
		wHeight*(0.65*heightUtil+0.35*heightMatch) +
		wConc*concentration +
		wVert*vertFullness +
		mustScore -
		topPenalty

	if objective == "VALUE" && totalItems > 0 {
		score += 0.05 * widthUtil * heightUtil
	}

	return WidthPattern{
		Kind:      classifyPatternKind(cp),
		Slots:     cp,
		UsedWidth: usedW,
		RemWidth:  availW - usedW,
		WidthUtil: widthUtil,
		MaxDepth:  maxL,
		MinDepth:  minL,
		AvgHeight: avgH,
		Score:     score,
	}
}
