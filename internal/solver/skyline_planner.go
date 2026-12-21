package solver

import (
	"context"
	"fmt"
	"math"
	"math/rand"
	"sort"
	"strings"

	"container-packing/internal/model"
)

// codeQueue 保持同一产品编码的待装件队列，确保同型号优先垂直堆叠且不丢失单件身份。
type codeQueue struct {
	code  string
	items []expandedItem
	head  int
}

func (q *codeQueue) rem() int {
	if q.head >= len(q.items) {
		return 0
	}
	return len(q.items) - q.head
}

// geometryGroup 表示几何尺寸与物理属性完全一致的货物分组（docs/08 §5.1 & §8.3）。
// 空间规划可按几何组共享库存，但展开落位时严格按 ItemCode 优先同码垂直堆叠。
type geometryGroup struct {
	id         int
	key        string
	sample     expandedItem
	queues     []codeQueue
	totalRem   int
	maxLayers  int // 任一合法朝向下的最大安全堆叠层数
	bestStackH int // 最高安全堆叠总高
	minFootMm2 int64
	unitVolMm3 int64
	isShort    bool // 满安全层数后顶部仍留有 >= minItemH 的可用净高
}

func (g *geometryGroup) clone() *geometryGroup {
	qs := make([]codeQueue, len(g.queues))
	copy(qs, g.queues)
	cp := *g
	cp.queues = qs
	return &cp
}

// peekColumn 预取一根垂直货柱（layers 件），优先全部来自同一 ItemCode。
func (g *geometryGroup) peekColumn(layers int) []expandedItem {
	if layers <= 0 || g.totalRem <= 0 {
		return nil
	}
	if layers > g.totalRem {
		layers = g.totalRem
	}
	// 1. 优先寻找剩余件数 >= layers 的单一产品编码队列
	for i := range g.queues {
		if g.queues[i].rem() >= layers {
			start := g.queues[i].head
			out := make([]expandedItem, layers)
			copy(out, g.queues[i].items[start:start+layers])
			return out
		}
	}
	// 2. 边界跨编码补齐（单次切换最多影响 1 根货柱）
	out := make([]expandedItem, 0, layers)
	need := layers
	for i := range g.queues {
		r := g.queues[i].rem()
		if r <= 0 {
			continue
		}
		take := minInt(r, need)
		start := g.queues[i].head
		out = append(out, g.queues[i].items[start:start+take]...)
		need -= take
		if need == 0 {
			break
		}
	}
	return out
}

// takeColumn 实际扣减一根垂直货柱（layers 件），规则与 peekColumn 完全一致。
func (g *geometryGroup) takeColumn(layers int) []expandedItem {
	if layers <= 0 || g.totalRem <= 0 {
		return nil
	}
	if layers > g.totalRem {
		layers = g.totalRem
	}
	for i := range g.queues {
		if g.queues[i].rem() >= layers {
			start := g.queues[i].head
			g.queues[i].head += layers
			g.totalRem -= layers
			out := make([]expandedItem, layers)
			copy(out, g.queues[i].items[start:start+layers])
			return out
		}
	}
	out := make([]expandedItem, 0, layers)
	need := layers
	for i := range g.queues {
		r := g.queues[i].rem()
		if r <= 0 {
			continue
		}
		take := minInt(r, need)
		start := g.queues[i].head
		g.queues[i].head += take
		g.totalRem -= take
		out = append(out, g.queues[i].items[start:start+take]...)
		need -= take
		if need == 0 {
			break
		}
	}
	return out
}

// peekColumnSameCode 严格从单一 ItemCode 队列预取垂直货柱（绝不跨编码拼接）。
func (g *geometryGroup) peekColumnSameCode(layers int) []expandedItem {
	if layers <= 0 || g.totalRem <= 0 {
		return nil
	}
	bestIdx := -1
	bestRem := 0
	for i := range g.queues {
		r := g.queues[i].rem()
		if r >= layers {
			start := g.queues[i].head
			out := make([]expandedItem, layers)
			copy(out, g.queues[i].items[start:start+layers])
			return out
		}
		if r > bestRem {
			bestRem = r
			bestIdx = i
		}
	}
	if bestIdx < 0 || bestRem <= 0 {
		return nil
	}
	start := g.queues[bestIdx].head
	out := make([]expandedItem, bestRem)
	copy(out, g.queues[bestIdx].items[start:start+bestRem])
	return out
}

// takeColumnSameCode 严格从单一 ItemCode 队列扣减垂直货柱（与 peekColumnSameCode 一致）。
func (g *geometryGroup) takeColumnSameCode(layers int) []expandedItem {
	if layers <= 0 || g.totalRem <= 0 {
		return nil
	}
	bestIdx := -1
	bestRem := 0
	for i := range g.queues {
		r := g.queues[i].rem()
		if r >= layers {
			start := g.queues[i].head
			g.queues[i].head += layers
			g.totalRem -= layers
			out := make([]expandedItem, layers)
			copy(out, g.queues[i].items[start:start+layers])
			return out
		}
		if r > bestRem {
			bestRem = r
			bestIdx = i
		}
	}
	if bestIdx < 0 || bestRem <= 0 {
		return nil
	}
	take := minInt(bestRem, layers)
	start := g.queues[bestIdx].head
	g.queues[bestIdx].head += take
	g.totalRem -= take
	out := make([]expandedItem, take)
	copy(out, g.queues[bestIdx].items[start:start+take])
	return out
}

func (g *geometryGroup) remainingItems() []expandedItem {
	if g.totalRem <= 0 {
		return nil
	}
	out := make([]expandedItem, 0, g.totalRem)
	for i := range g.queues {
		if g.queues[i].head < len(g.queues[i].items) {
			out = append(out, g.queues[i].items[g.queues[i].head:]...)
		}
	}
	return out
}

func geometryGroupKey(it expandedItem, includeValue bool) string {
	var b strings.Builder
	fmt.Fprintf(&b, "%dx%dx%d|%s|%s|", it.OrigL, it.OrigW, it.OrigH, it.LevelTag, it.Priority)
	if it.WeightG != nil {
		fmt.Fprintf(&b, "W%d|", *it.WeightG)
	} else {
		b.WriteString("Wnil|")
	}
	if it.MaxLoadG != nil {
		fmt.Fprintf(&b, "M%d|", *it.MaxLoadG)
	} else {
		b.WriteString("Mnil|")
	}
	if includeValue {
		if it.ValueMinor != nil {
			fmt.Fprintf(&b, "V%d|", *it.ValueMinor)
		} else {
			b.WriteString("Vnil|")
		}
	}
	os := make([]string, len(it.Orientations))
	for i, o := range it.Orientations {
		os[i] = string(o.Orient)
	}
	sort.Strings(os)
	b.WriteString(strings.Join(os, ","))
	return b.String()
}

func buildGeometryGroups(ordered []expandedItem, bounds effectiveBounds, objective string) ([]*geometryGroup, int) {
	availH := bounds.maxZ - bounds.minZ
	includeVal := objective == "VALUE"
	byKey := make(map[string]*geometryGroup, 16)
	groups := make([]*geometryGroup, 0, 16)
	codeMap := make(map[string]map[string]int, 16)

	minH := math.MaxInt
	for _, it := range ordered {
		for _, o := range it.Orientations {
			if o.H > 0 && o.H < minH {
				minH = o.H
			}
		}
		k := geometryGroupKey(it, includeVal)
		g := byKey[k]
		if g == nil {
			g = &geometryGroup{
				id:         len(groups),
				key:        k,
				sample:     it,
				minFootMm2: math.MaxInt64,
				unitVolMm3: int64(it.OrigL) * int64(it.OrigW) * int64(it.OrigH),
			}
			byKey[k] = g
			groups = append(groups, g)
			codeMap[k] = make(map[string]int, 4)
		}
		qi, ok := codeMap[k][it.Code]
		if !ok {
			qi = len(g.queues)
			codeMap[k][it.Code] = qi
			g.queues = append(g.queues, codeQueue{code: it.Code})
		}
		g.queues[qi].items = append(g.queues[qi].items, it)
		g.totalRem++
	}
	if minH == math.MaxInt {
		minH = 1
	}

	for _, g := range groups {
		// 组内按单码件数降序排列，保证大批量编码优先形成完整同码货柱
		sort.SliceStable(g.queues, func(i, j int) bool {
			if len(g.queues[i].items) != len(g.queues[j].items) {
				return len(g.queues[i].items) > len(g.queues[j].items)
			}
			return g.queues[i].code < g.queues[j].code
		})
		for _, cand := range g.sample.Orientations {
			fp := int64(cand.L) * int64(cand.W)
			if fp > 0 && fp < g.minFootMm2 {
				g.minFootMm2 = fp
			}
			ml := computeSafeVerticalLayers(g.sample, cand, availH, g.totalRem)
			if ml > g.maxLayers {
				g.maxLayers = ml
			}
			if ml*cand.H > g.bestStackH {
				g.bestStackH = ml * cand.H
			}
		}
		if g.minFootMm2 == math.MaxInt64 {
			g.minFootMm2 = 1
		}
		if g.sample.LevelTag != model.LevelTop && g.bestStackH > 0 && availH-g.bestStackH >= minH {
			g.isShort = true
		}
	}
	return groups, minH
}

// skylineSeg 表示集装箱底面沿 Y 方向的一段已推进前沿 [y1, y2) @ x。
type skylineSeg struct {
	y1 int
	y2 int
	x  int
}

func cloneSkyline(segs []skylineSeg) []skylineSeg {
	cp := make([]skylineSeg, len(segs))
	copy(cp, segs)
	return cp
}

// advanceSkyline 将区间 [ay1, ay2) 的前沿推进到 >= newX，并自动合并相邻等 X 区间。
func advanceSkyline(segs []skylineSeg, ay1, ay2, newX int) []skylineSeg {
	out := make([]skylineSeg, 0, len(segs)+2)
	for _, s := range segs {
		if s.y2 <= ay1 || s.y1 >= ay2 {
			out = append(out, s)
			continue
		}
		if s.y1 < ay1 {
			out = append(out, skylineSeg{y1: s.y1, y2: ay1, x: s.x})
		}
		midY1 := maxInt(s.y1, ay1)
		midY2 := minInt(s.y2, ay2)
		mx := s.x
		if newX > mx {
			mx = newX
		}
		out = append(out, skylineSeg{y1: midY1, y2: midY2, x: mx})
		if s.y2 > ay2 {
			out = append(out, skylineSeg{y1: ay2, y2: s.y2, x: s.x})
		}
	}
	return mergeSkyline(out)
}

func mergeSkyline(segs []skylineSeg) []skylineSeg {
	if len(segs) <= 1 {
		return segs
	}
	out := make([]skylineSeg, 0, len(segs))
	out = append(out, segs[0])
	for i := 1; i < len(segs); i++ {
		last := &out[len(out)-1]
		if last.x == segs[i].x && last.y2 == segs[i].y1 {
			last.y2 = segs[i].y2
		} else {
			out = append(out, segs[i])
		}
	}
	return out
}

// raiseSkylineSegment 当最深段放不下任何货物时，将其前沿抬升至较低的相邻段并合并。
func raiseSkylineSegment(segs []skylineSeg, idx int) ([]skylineSeg, bool) {
	if len(segs) <= 1 {
		return segs, false
	}
	targetX := math.MaxInt
	if idx > 0 && segs[idx-1].x > segs[idx].x && segs[idx-1].x < targetX {
		targetX = segs[idx-1].x
	}
	if idx+1 < len(segs) && segs[idx+1].x > segs[idx].x && segs[idx+1].x < targetX {
		targetX = segs[idx+1].x
	}
	if targetX == math.MaxInt {
		// 若相邻段 X 相同，找全局大于当前 X 的最小值
		for _, s := range segs {
			if s.x > segs[idx].x && s.x < targetX {
				targetX = s.x
			}
		}
	}
	if targetX == math.MaxInt {
		return segs, false
	}
	cp := cloneSkyline(segs)
	cp[idx].x = targetX
	return mergeSkyline(cp), true
}

// skylinePolicy 控制单次多车道天际线 + 整宽组合 + 顶面回填求解的通用策略参数（无任何案例硬编码）。
type skylinePolicy struct {
	name                 string
	groupWeight          []float64 // 各几何组的优先级权重 [0, 1]
	shortFloorCap        int       // 短柱组（满安全层后顶部可叠放他件）允许占用的最大底面柱数，<=0 不限
	deferShortGroups     bool      // 优先排满 3 层满高组，短柱组延后到满高组放不下时再填充
	fullWidthBlocksFirst bool      // 阶段 0 先沿整宽放置满宽规则块（宽度>=92%），保持箱宽前沿齐平
	immediateTopCap      bool      // 短柱落地后是否立即用兼容中小件封顶
	preferMaxCount       bool      // 评分是否侧重单位底面件数密度（兼顾高件数与高体积）
	allowLaneSplit       bool      // 是否允许非断头台多车道交错推进
	topCapPreferVol      bool      // 顶面封顶优先体积还是优先件数
	maxBlockRows         int       // 单型号满宽块单次最大连续排数（0=不限）
	sameModelOnly        bool      // 严格同型号垂直堆叠：杜绝跨型号上下混摞
	freeMix              bool      // 极限利用率混摞模式：弱化同型号惩罚并允许多轮顶面封顶
}

// buildSkylinePolicies 为任意订单构造一组多样化、确定性的几何组级天际线策略。
func buildSkylinePolicies(
	groups []*geometryGroup,
	bounds effectiveBounds,
	objective string,
	baseSeed int64,
	budget int,
) []skylinePolicy {
	k := len(groups)
	if k == 0 {
		return nil
	}
	availH := float64(maxInt(1, bounds.maxZ-bounds.minZ))

	makeWeights := func(scoreFn func(g *geometryGroup) float64) []float64 {
		scores := make([]float64, k)
		minS, maxS := math.MaxFloat64, -math.MaxFloat64
		for i, g := range groups {
			s := scoreFn(g)
			scores[i] = s
			if s < minS {
				minS = s
			}
			if s > maxS {
				maxS = s
			}
		}
		w := make([]float64, k)
		span := maxS - minS
		for i := range scores {
			if span > 1e-9 {
				w[i] = (scores[i] - minS) / span
			} else {
				w[i] = 0.5
			}
		}
		return w
	}

	// 1. 满高柱优先（单位底面有效高度最高优先：3层满高组先排，减少低柱空顶）
	wHeightEff := makeWeights(func(g *geometryGroup) float64 {
		bonus := 0.0
		if g.sample.Priority == model.PriorityMust {
			bonus = 10.0
		}
		return bonus + float64(g.bestStackH)/availH
	})
	// 2. 件数密度优先（单位底面可装件数最多优先）
	wCountDensity := makeWeights(func(g *geometryGroup) float64 {
		bonus := 0.0
		if g.sample.Priority == model.PriorityMust {
			bonus = 10.0
		}
		return bonus + float64(g.maxLayers)*1e6/float64(maxInt64(1, g.minFootMm2))
	})
	// 3. 大批量规则块优先（总货量/总底面积大者优先形成整块）
	wBulkFirst := makeWeights(func(g *geometryGroup) float64 {
		bonus := 0.0
		if g.sample.Priority == model.PriorityMust {
			bonus = 1e12
		}
		return bonus + float64(g.totalRem)*float64(g.unitVolMm3)
	})
	// 4. 短柱前置+立即封顶（先放可封顶的2层大件，马上用兼容中小件盖满第3层，总高逼近门高！）
	wShortFirst := makeWeights(func(g *geometryGroup) float64 {
		bonus := 0.0
		if g.sample.Priority == model.PriorityMust {
			bonus = 10.0
		}
		if g.isShort {
			return bonus + 2.0 + float64(g.unitVolMm3)/1e9
		}
		return bonus + float64(g.bestStackH)/availH
	})
	// 5. 高体积单件优先 / 高价值密度优先
	wVolOrVal := makeWeights(func(g *geometryGroup) float64 {
		bonus := 0.0
		if g.sample.Priority == model.PriorityMust {
			bonus = 1e12
		}
		if objective == "VALUE" && g.sample.ValueMinor != nil {
			return bonus + float64(*g.sample.ValueMinor)*1e9/float64(maxInt64(1, g.unitVolMm3))
		}
		return bonus + float64(g.bestStackH)/availH*0.7 + float64(g.unitVolMm3)/1e9*0.3
	})

	// 检测是否存在短柱组，以便为短柱配额提供通用的探索档位
	hasShort := false
	maxShortCols := 0
	for _, g := range groups {
		if g.isShort {
			hasShort = true
			cols := (g.totalRem + maxInt(1, g.maxLayers) - 1) / maxInt(1, g.maxLayers)
			if cols > maxShortCols {
				maxShortCols = cols
			}
		}
	}

	policies := []skylinePolicy{
		{name: "short_imm_vol", groupWeight: wShortFirst, immediateTopCap: true, allowLaneSplit: true, topCapPreferVol: true},
		{name: "height_def", groupWeight: wHeightEff, immediateTopCap: false, allowLaneSplit: true, topCapPreferVol: true},
		{name: "height_imm", groupWeight: wHeightEff, immediateTopCap: true, allowLaneSplit: true, topCapPreferVol: true},
		{name: "fw_count_imm_bal", groupWeight: wCountDensity, fullWidthBlocksFirst: true, deferShortGroups: true, immediateTopCap: true, preferMaxCount: true, allowLaneSplit: true, topCapPreferVol: false},
		{name: "fw_short_imm_cnt_mix", groupWeight: wShortFirst, fullWidthBlocksFirst: true, immediateTopCap: true, preferMaxCount: true, allowLaneSplit: true, topCapPreferVol: false, freeMix: true},
		{name: "short_imm_vol_mix", groupWeight: wShortFirst, immediateTopCap: true, allowLaneSplit: true, topCapPreferVol: true, freeMix: true},
		{name: "count_imm_mix", groupWeight: wCountDensity, immediateTopCap: true, preferMaxCount: true, allowLaneSplit: true, topCapPreferVol: false, freeMix: true},
		{name: "vol_imm", groupWeight: wVolOrVal, immediateTopCap: true, allowLaneSplit: true, topCapPreferVol: true},
		{name: "bulk_imm", groupWeight: wBulkFirst, immediateTopCap: true, allowLaneSplit: true, topCapPreferVol: true},
		{name: "fw_height_imm_bal", groupWeight: wHeightEff, fullWidthBlocksFirst: true, deferShortGroups: true, immediateTopCap: true, allowLaneSplit: true, topCapPreferVol: true},
		{name: "fw_short_imm_vol_mix", groupWeight: wShortFirst, fullWidthBlocksFirst: true, immediateTopCap: true, allowLaneSplit: true, topCapPreferVol: true, freeMix: true},
		{name: "height_fullwidth", groupWeight: wHeightEff, fullWidthBlocksFirst: true, immediateTopCap: true, allowLaneSplit: false, topCapPreferVol: true},
	}

	// 若存在短柱组，自动增加几个通用比例配额档位（35%/50%/65%/80% 柱数上限 + 立即封顶），寻找最佳 2层/3层 平衡点
	if hasShort && maxShortCols >= 3 {
		for _, ratio := range []float64{0.35, 0.50, 0.65, 0.80} {
			capCols := int(math.Round(float64(maxShortCols) * ratio))
			if capCols < 1 {
				capCols = 1
			}
			policies = append(policies,
				skylinePolicy{
					name:                 fmt.Sprintf("fw_shortcap_%d_imm_cnt", capCols),
					groupWeight:          wCountDensity,
					shortFloorCap:        capCols,
					fullWidthBlocksFirst: true,
					immediateTopCap:      true,
					preferMaxCount:       true,
					allowLaneSplit:       true,
					topCapPreferVol:      false,
					freeMix:              true,
				},
				skylinePolicy{
					name:            fmt.Sprintf("shortcap_%d_imm_mix", capCols),
					groupWeight:     wShortFirst,
					shortFloorCap:   capCols,
					immediateTopCap: true,
					allowLaneSplit:  true,
					topCapPreferVol: true,
					freeMix:         true,
				},
			)
		}
	}

	// 若预算充足，补充确定性随机几何组权重扰动（小维度 K 组空间搜索，远比 N 件打散高效且保持规整）
	rng := rand.New(rand.NewSource(deriveSeed(baseSeed, 2501, k)))
	for len(policies) < budget {
		rw := make([]float64, k)
		for i, g := range groups {
			v := rng.Float64()
			if g.sample.Priority == model.PriorityMust {
				v += 5.0
			}
			rw[i] = v
		}
		capCols := 0
		if hasShort && maxShortCols >= 3 && rng.Intn(2) == 0 {
			capCols = 1 + rng.Intn(maxShortCols)
		}
		policies = append(policies, skylinePolicy{
			name:                 fmt.Sprintf("rand_grp_%d", len(policies)),
			groupWeight:          rw,
			shortFloorCap:        capCols,
			deferShortGroups:     rng.Intn(3) == 0,
			fullWidthBlocksFirst: rng.Intn(2) == 0,
			immediateTopCap:      rng.Intn(4) != 0,
			preferMaxCount:       rng.Intn(2) == 0,
			allowLaneSplit:       rng.Intn(5) != 0,
			topCapPreferVol:      rng.Intn(2) == 0,
			freeMix:              rng.Intn(2) == 0,
		})
	}
	if len(policies) > budget {
		policies = policies[:budget]
	}
	return policies
}

// buildSameModelSkylinePolicies 构造面向严格同型号垂直堆叠的专用策略集合（SAME_MODEL 备选方案专用）：
// 优先排布 3 层满高整宽规则块，延后 2 层未封顶短柱，并结合多车道齐平与天际线拉平恢复整宽。
func buildSameModelSkylinePolicies(
	groups []*geometryGroup,
	bounds effectiveBounds,
	objective string,
	baseSeed int64,
	budget int,
) []skylinePolicy {
	k := len(groups)
	if k == 0 || budget <= 0 {
		return nil
	}
	availH := float64(maxInt(1, bounds.maxZ-bounds.minZ))

	makeWeights := func(scoreFn func(g *geometryGroup) float64) []float64 {
		scores := make([]float64, k)
		minS, maxS := math.MaxFloat64, -math.MaxFloat64
		for i, g := range groups {
			s := scoreFn(g)
			scores[i] = s
			if s < minS {
				minS = s
			}
			if s > maxS {
				maxS = s
			}
		}
		w := make([]float64, k)
		span := maxS - minS
		for i := range scores {
			if span > 1e-9 {
				w[i] = (scores[i] - minS) / span
			} else {
				w[i] = 0.5
			}
		}
		return w
	}

	// 满高柱优先（未封顶短柱显著降权）
	wFullH := makeWeights(func(g *geometryGroup) float64 {
		bonus := 0.0
		if g.sample.Priority == model.PriorityMust {
			bonus = 10.0
		}
		if g.isShort {
			return bonus + float64(g.bestStackH)/availH*0.25
		}
		return bonus + 1.0 + float64(g.bestStackH)/availH
	})
	// 满高 + 件数密度优先
	wFullCount := makeWeights(func(g *geometryGroup) float64 {
		bonus := 0.0
		if g.sample.Priority == model.PriorityMust {
			bonus = 10.0
		}
		if g.isShort {
			return bonus + 0.1
		}
		return bonus + 1.0 + float64(g.maxLayers)*1e6/float64(maxInt64(1, g.minFootMm2))
	})
	// 满高 + 单件体积/价值密度优先（箱内举升开启后 6 号 3 层=2655mm 也会成为满高高体积主力）
	wFullVol := makeWeights(func(g *geometryGroup) float64 {
		bonus := 0.0
		if g.sample.Priority == model.PriorityMust {
			bonus = 1e12
		}
		if objective == "VALUE" && g.sample.ValueMinor != nil {
			return bonus + float64(*g.sample.ValueMinor)*1e9/float64(maxInt64(1, g.unitVolMm3))
		}
		shortFactor := 1.0
		if g.isShort {
			shortFactor = 0.35
		}
		return bonus + shortFactor*(float64(g.bestStackH)/availH*0.75+float64(g.unitVolMm3)/1e9*0.25)
	})

	policies := []skylinePolicy{
		{name: "same_fw_fullh_vol", groupWeight: wFullVol, fullWidthBlocksFirst: true, deferShortGroups: true, allowLaneSplit: true, sameModelOnly: true},
		{name: "same_fw_fullh_h", groupWeight: wFullH, fullWidthBlocksFirst: true, deferShortGroups: true, allowLaneSplit: true, sameModelOnly: true},
		{name: "same_fw_fullh_cnt", groupWeight: wFullCount, fullWidthBlocksFirst: true, deferShortGroups: true, preferMaxCount: true, allowLaneSplit: true, sameModelOnly: true},
		{name: "same_fw_nosplit_h", groupWeight: wFullH, fullWidthBlocksFirst: true, deferShortGroups: true, allowLaneSplit: false, sameModelOnly: true},
		{name: "same_lanes_fullh_h", groupWeight: wFullH, fullWidthBlocksFirst: false, deferShortGroups: true, allowLaneSplit: true, sameModelOnly: true},
		{name: "same_lanes_fullh_cnt", groupWeight: wFullCount, fullWidthBlocksFirst: false, deferShortGroups: true, preferMaxCount: true, allowLaneSplit: true, sameModelOnly: true},
		{name: "same_fw_all_vol", groupWeight: wFullVol, fullWidthBlocksFirst: true, deferShortGroups: false, allowLaneSplit: true, sameModelOnly: true},
	}

	rng := rand.New(rand.NewSource(deriveSeed(baseSeed, 7701, k)))
	for len(policies) < budget {
		rw := make([]float64, k)
		for i, g := range groups {
			v := rng.Float64()
			if g.sample.Priority == model.PriorityMust {
				v += 5.0
			}
			if g.isShort {
				v *= 0.25
			}
			rw[i] = v
		}
		policies = append(policies, skylinePolicy{
			name:                 fmt.Sprintf("same_rand_%d", len(policies)),
			groupWeight:          rw,
			fullWidthBlocksFirst: rng.Intn(3) != 0,
			deferShortGroups:     rng.Intn(4) != 0,
			preferMaxCount:       rng.Intn(2) == 0,
			allowLaneSplit:       rng.Intn(4) != 0,
			sameModelOnly:        true,
		})
	}
	if len(policies) > budget {
		policies = policies[:budget]
	}
	return policies
}

// groupSlot 表示天际线动作中某几何组沿 Y 的一段通道配置。
type groupSlot struct {
	groupID int
	orient  orientCandidate
	cols    int
	layers  int
	rows    int
	startY  int
}

type skylineAction struct {
	slots         []groupSlot
	usedW         int
	score         float64
	createdShortZ int // 若产生可封顶短柱，记录其顶面 Z
}

// groupWidthComplementScore 评估在剩余宽度 remW 中，其他可用几何组能填满的比例 [0, 1]。
func groupWidthComplementScore(groups []*geometryGroup, excludeGroup int, remW, availL, availH int) float64 {
	if remW <= 0 {
		return 1.0
	}
	bestFill := 0
	// 单组补齐
	for _, g := range groups {
		if g.totalRem <= 0 {
			continue
		}
		for _, o := range g.sample.Orientations {
			if o.L > availL || o.W > remW || o.H > availH {
				continue
			}
			maxC := minInt(remW/o.W, g.totalRem)
			if maxC > 0 && maxC*o.W > bestFill {
				bestFill = maxC * o.W
			}
			// 两两互补检查（例如 620 + 760 = 1380 填 1420）
			if maxC >= 1 {
				rem2 := remW - o.W
				if rem2 > 0 {
					for _, g2 := range groups {
						if g2.totalRem <= 0 || (g2.id == g.id && g2.totalRem < 2) {
							continue
						}
						for _, o2 := range g2.sample.Orientations {
							if o2.L > availL || o2.W > rem2 || o2.H > availH {
								continue
							}
							c2 := minInt(rem2/o2.W, g2.totalRem)
							if c2 > 0 && o.W+c2*o2.W > bestFill {
								bestFill = o.W + c2*o2.W
							}
						}
					}
				}
			}
		}
	}
	_ = excludeGroup
	return float64(bestFill) / float64(remW)
}

// bestTopCapGainHeight 计算某短柱顶面（剩余净高 headH）上，当前库存中兼容货物能补充的最高安全高度。
func bestTopCapGainHeight(groups []*geometryGroup, headH, deckW int) int {
	if headH <= 0 || deckW <= 0 {
		return 0
	}
	bestH := 0
	for _, g := range groups {
		if g.totalRem <= 0 {
			continue
		}
		for _, o := range g.sample.Orientations {
			if o.H <= headH && o.W <= deckW && o.H > bestH {
				bestH = o.H
			}
		}
	}
	return bestH
}

// pickSkylineAction 在当前最低前沿段 seg 上选择最优的整宽组合或单车道垂直货柱块。
func pickSkylineAction(
	segs []skylineSeg,
	segIdx int,
	groups []*geometryGroup,
	shortUsedCols []int,
	bounds effectiveBounds,
	minItemW int,
	minItemH int,
	pol skylinePolicy,
) *skylineAction {
	seg := segs[segIdx]
	segW := seg.y2 - seg.y1
	availL := bounds.maxX - seg.x
	availH := bounds.maxZ - bounds.minZ
	if segW < minItemW || availL <= 0 || availH <= 0 {
		return nil
	}

	// 计算相邻段前沿 X（用于齐平奖励，引导交错车道自动汇合）
	neighborX := -1
	if segIdx > 0 && segs[segIdx-1].x > seg.x {
		neighborX = segs[segIdx-1].x
	}
	if segIdx+1 < len(segs) && segs[segIdx+1].x > seg.x {
		if neighborX < 0 || segs[segIdx+1].x < neighborX {
			neighborX = segs[segIdx+1].x
		}
	}

	var best *skylineAction
	consider := func(act skylineAction) {
		if best == nil || act.score > best.score {
			cp := act
			best = &cp
		}
	}

	// 过滤出当前段可放置的 (group, orient) 选项
	type grpOpt struct {
		g         *geometryGroup
		o         orientCandidate
		maxLayers int
		availCols int // 受库存与 shortFloorCap 约束的最大可放底面柱数
	}
	opts := make([]grpOpt, 0, len(groups)*2)
	for _, g := range groups {
		if g.totalRem <= 0 {
			continue
		}
		for _, o := range g.sample.Orientations {
			if o.L > availL || o.W > segW || o.H > availH {
				continue
			}
			ml := computeSafeVerticalLayers(g.sample, o, availH, g.totalRem)
			if ml < 1 {
				continue
			}
			availCols := g.totalRem / ml
			if availCols < 1 {
				availCols = 1
			}
			if g.isShort && pol.shortFloorCap > 0 {
				remCap := pol.shortFloorCap - shortUsedCols[g.id]
				if remCap <= 0 {
					continue
				}
				if remCap < availCols {
					availCols = remCap
				}
			}
			opts = append(opts, grpOpt{g: g, o: o, maxLayers: ml, availCols: availCols})
		}
	}
	if len(opts) == 0 {
		return nil
	}
	// 当策略要求延后短柱组（如 3 层满高同型号优先）且当前段存在可放的满高组时，先过滤掉未封顶短柱组
	if pol.deferShortGroups {
		hasNonShort := false
		for _, op := range opts {
			if !op.g.isShort {
				hasNonShort = true
				break
			}
		}
		if hasNonShort {
			filtered := make([]grpOpt, 0, len(opts))
			for _, op := range opts {
				if !op.g.isShort {
					filtered = append(filtered, op)
				}
			}
			opts = filtered
		}
	}

	effHeightScore := func(g *geometryGroup, o orientCandidate, ml int, slotW int) float64 {
		sh := ml * o.H
		if g.isShort && pol.immediateTopCap && availH-sh >= minItemH {
			gain := bestTopCapGainHeight(groups, availH-sh, slotW)
			if gain > 0 {
				sh += gain
			}
		}
		r := float64(sh) / float64(availH)
		if r > 1.0 {
			r = 1.0
		}
		return r
	}

	flushScore := func(endX int) float64 {
		if endX == bounds.maxX || bounds.maxX-endX <= 180 {
			return 0.16
		}
		if neighborX > 0 {
			diff := absInt(endX - neighborX)
			if diff <= 120 {
				return 0.22 * (1.0 - float64(diff)/150.0)
			}
			if diff <= 300 {
				return 0.08
			}
		}
		return 0
	}

	// ---- 动作类 1：单几何组车道条 / 满宽规则块 ----
	for _, op := range opts {
		maxColsByW := segW / op.o.W
		maxCols := minInt(maxColsByW, op.availCols)
		if maxCols < 1 {
			continue
		}

		// 枚举列数（满宽最大列 + 若允许车道拆分则也试 1 列或最大列-1）
		colTrials := []int{maxCols}
		if pol.allowLaneSplit && maxCols > 1 {
			colTrials = append(colTrials, 1)
			if maxCols > 2 {
				colTrials = append(colTrials, maxCols-1)
			}
		}

		for _, cols := range colTrials {
			usedW := cols * op.o.W
			remW := segW - usedW
			wUtil := float64(usedW) / float64(segW)

			// 若未铺满当前段且剩余宽度足够放他件，评估宽度互补度
			effWUtil := wUtil
			if remW >= minItemW {
				if !pol.allowLaneSplit {
					continue
				}
				comp := groupWidthComplementScore(groups, op.g.id, remW, availL, availH)
				if comp < 0.80 {
					continue
				}
				effWUtil = float64(usedW)/float64(segW) + comp*float64(remW)/float64(segW)
			}

			maxRowsByX := availL / op.o.L
			maxRowsByCols := maxInt(1, op.availCols/cols)
			maxRows := minInt(maxRowsByX, maxRowsByCols)
			if pol.maxBlockRows > 0 && maxRows > pol.maxBlockRows {
				maxRows = pol.maxBlockRows
			}
			if maxRows < 1 {
				maxRows = 1
			}

			// 候选排数：全量块、1排、2排、以及对齐相邻段的排数
			rowSet := make([]int, 0, 5)
			addRow := func(rv int) {
				if rv < 1 || rv > maxRows {
					return
				}
				for _, e := range rowSet {
					if e == rv {
						return
					}
				}
				rowSet = append(rowSet, rv)
			}
			if remW < minItemW {
				// 占满整段时优先整块推进（如 4×5×3）
				addRow(maxRows)
			}
			addRow(1)
			if maxRows >= 2 {
				addRow(2)
			}
			if neighborX > seg.x {
				rFloor := (neighborX - seg.x) / op.o.L
				addRow(rFloor)
				addRow(rFloor + 1)
			}
			// 若是短柱组，也尝试整批 2~5 排以形成平整大顶面供 Layer-3 网格铺装
			if op.g.isShort && maxRows >= 3 {
				addRow(minInt(maxRows, 5))
			}

			hScore := effHeightScore(op.g, op.o, op.maxLayers, usedW)
			gw := 0.5
			if op.g.id < len(pol.groupWeight) {
				gw = pol.groupWeight[op.g.id]
			}
			cntDens := float64(op.maxLayers) * 300000.0 / float64(maxInt64(1, int64(op.o.L)*int64(op.o.W)))
			if cntDens > 1.5 {
				cntDens = 1.5
			}

			for _, rows := range rowSet {
				endX := seg.x + rows*op.o.L
				// 左侧贴壁放置（若紧贴右壁也对称，统一从 seg.y1 起铺）
				fullSegBonus := 0.0
				if remW < minItemW {
					fullSegBonus = 0.14
				}
				regBonus := 0.0
				if rows >= 2 {
					regBonus = 0.06
				}
				sc := 0.42*effWUtil +
					0.36*hScore +
					0.24*gw +
					fullSegBonus +
					regBonus +
					flushScore(endX)
				if pol.preferMaxCount {
					sc += 0.18 * cntDens
				}
				if op.g.sample.Priority == model.PriorityMust {
					sc += 0.80
				}

				shortZ := 0
				if op.g.isShort {
					shortZ = bounds.minZ + op.maxLayers*op.o.H
				}
				consider(skylineAction{
					slots: []groupSlot{{
						groupID: op.g.id,
						orient:  op.o,
						cols:    cols,
						layers:  op.maxLayers,
						rows:    rows,
						startY:  seg.y1,
					}},
					usedW:         usedW,
					score:         sc,
					createdShortZ: shortZ,
				})
			}
		}
	}

	// ---- 动作类 2：2 槽位 / 3 槽位 满段整宽组合（支持同组混向 920+660+660、异组混排 510+510+1260 / 920+620+760）----
	// 仅在段宽足够容纳 2 件时枚举
	if segW >= minItemW*2 {
		nOpts := len(opts)
		if nOpts > 18 {
			nOpts = 18
		}
		for i := 0; i < nOpts; i++ {
			op1 := opts[i]
			maxC1 := minInt(segW/op1.o.W, op1.availCols)
			for c1 := maxC1; c1 >= 1; c1-- {
				w1 := c1 * op1.o.W
				rem1 := segW - w1
				if rem1 < minItemW {
					continue
				}
				for j := i; j < nOpts; j++ {
					op2 := opts[j]
					if i == j && op2.o.Orient == op1.o.Orient {
						continue
					}
					remCols2 := op2.availCols
					if op2.g.id == op1.g.id {
						remCols2 -= c1
					}
					if remCols2 < 1 || op2.o.W > rem1 {
						continue
					}
					maxC2 := minInt(rem1/op2.o.W, remCols2)
					for c2 := maxC2; c2 >= 1; c2-- {
						w2 := c2 * op2.o.W
						used12 := w1 + w2
						rem2 := segW - used12

						// 评估 2 槽位组合
						if float64(used12)/float64(segW) >= 0.88 {
							// 纵深配比：若同组混向（如 920×660 + 660×920），自动配对相近深度排数（如 3×920≈2760 vs 4×660≈2640）
							r1, r2 := 1, 1
							if op1.g.id == op2.g.id {
								// 寻找使 r1*L1 与 r2*L2 最接近且库存足够的小排数对
								bestRatio := 0.0
								for t1 := 1; t1 <= 4; t1++ {
									if t1*op1.o.L > availL {
										break
									}
									t2 := int(math.Round(float64(t1*op1.o.L) / float64(op2.o.L)))
									if t2 < 1 {
										t2 = 1
									}
									if t2*op2.o.L > availL {
										continue
									}
									needCols := t1*c1 + t2*c2
									if needCols > op1.availCols {
										continue
									}
									d1, d2 := t1*op1.o.L, t2*op2.o.L
									ratio := float64(minInt(d1, d2)) / float64(maxInt(d1, d2))
									if ratio > bestRatio {
										bestRatio = ratio
										r1, r2 = t1, t2
									}
								}
							} else {
								// 异组混排：较短者可配 2 排以齐平较长者
								if op1.o.L*2 <= availL && op1.o.L*2 <= op2.o.L+150 && 2*c1 <= op1.availCols {
									r1 = 2
								} else if op2.o.L*2 <= availL && op2.o.L*2 <= op1.o.L+150 && 2*c2 <= op2.availCols {
									r2 = 2
								}
							}

							wUtil := float64(used12) / float64(segW)
							d1, d2 := r1*op1.o.L, r2*op2.o.L
							depthMatch := float64(minInt(d1, d2)) / float64(maxInt(1, maxInt(d1, d2)))
							h1 := effHeightScore(op1.g, op1.o, op1.maxLayers, w1)
							h2 := effHeightScore(op2.g, op2.o, op2.maxLayers, w2)
							avgH := (h1*float64(w1) + h2*float64(w2)) / float64(used12)
							gw1, gw2 := pol.groupWeight[op1.g.id], pol.groupWeight[op2.g.id]
							avgGW := (gw1*float64(w1) + gw2*float64(w2)) / float64(used12)
							sameGrpBonus := 0.0
							if op1.g.id == op2.g.id {
								sameGrpBonus = 0.14
							}
							sc := 0.44*wUtil + 0.34*avgH + 0.22*avgGW + 0.12*depthMatch + sameGrpBonus +
								0.5*(flushScore(seg.x+d1)+flushScore(seg.x+d2))
							if op1.g.sample.Priority == model.PriorityMust || op2.g.sample.Priority == model.PriorityMust {
								sc += 0.75
							}
							shortZ := 0
							if op1.g.isShort {
								shortZ = bounds.minZ + op1.maxLayers*op1.o.H
							} else if op2.g.isShort {
								shortZ = bounds.minZ + op2.maxLayers*op2.o.H
							}
							consider(skylineAction{
								slots: []groupSlot{
									{groupID: op1.g.id, orient: op1.o, cols: c1, layers: op1.maxLayers, rows: r1, startY: seg.y1},
									{groupID: op2.g.id, orient: op2.o, cols: c2, layers: op2.maxLayers, rows: r2, startY: seg.y1 + w1},
								},
								usedW:         used12,
								score:         sc,
								createdShortZ: shortZ,
							})
						}

						// 评估 3 槽位满宽组合（如 920 + 620 + 760 = 2300mm）
						if rem2 >= minItemW && c1 == 1 && c2 == 1 {
							for m := j + 1; m < nOpts; m++ {
								op3 := opts[m]
								if op3.o.W > rem2 {
									continue
								}
								remCols3 := op3.availCols
								if op3.g.id == op1.g.id {
									remCols3 -= c1
								}
								if op3.g.id == op2.g.id {
									remCols3 -= c2
								}
								if remCols3 < 1 {
									continue
								}
								c3 := minInt(rem2/op3.o.W, remCols3)
								if c3 < 1 {
									continue
								}
								used123 := used12 + c3*op3.o.W
								wUtil := float64(used123) / float64(segW)
								if wUtil < 0.92 {
									continue
								}
								minD := minInt(op1.o.L, minInt(op2.o.L, op3.o.L))
								maxD := maxInt(op1.o.L, maxInt(op2.o.L, op3.o.L))
								depthMatch := float64(minD) / float64(maxInt(1, maxD))
								w3 := c3 * op3.o.W
								h1 := effHeightScore(op1.g, op1.o, op1.maxLayers, w1)
								h2 := effHeightScore(op2.g, op2.o, op2.maxLayers, w2)
								h3 := effHeightScore(op3.g, op3.o, op3.maxLayers, w3)
								avgH := (h1*float64(w1) + h2*float64(w2) + h3*float64(w3)) / float64(used123)
								avgGW := (pol.groupWeight[op1.g.id]*float64(w1) + pol.groupWeight[op2.g.id]*float64(w2) + pol.groupWeight[op3.g.id]*float64(w3)) / float64(used123)
								sc := 0.46*wUtil + 0.34*avgH + 0.20*avgGW + 0.14*depthMatch
								if op1.g.sample.Priority == model.PriorityMust || op2.g.sample.Priority == model.PriorityMust || op3.g.sample.Priority == model.PriorityMust {
									sc += 0.75
								}
								shortZ := 0
								if op1.g.isShort {
									shortZ = bounds.minZ + op1.maxLayers*op1.o.H
								} else if op2.g.isShort {
									shortZ = bounds.minZ + op2.maxLayers*op2.o.H
								} else if op3.g.isShort {
									shortZ = bounds.minZ + op3.maxLayers*op3.o.H
								}
								consider(skylineAction{
									slots: []groupSlot{
										{groupID: op1.g.id, orient: op1.o, cols: c1, layers: op1.maxLayers, rows: 1, startY: seg.y1},
										{groupID: op2.g.id, orient: op2.o, cols: c2, layers: op2.maxLayers, rows: 1, startY: seg.y1 + w1},
										{groupID: op3.g.id, orient: op3.o, cols: c3, layers: op3.maxLayers, rows: 1, startY: seg.y1 + w1 + w2},
									},
									usedW:         used123,
									score:         sc,
									createdShortZ: shortZ,
								})
							}
						}
					}
				}
			}
		}
	}

	return best
}

// flatDeck 表示某个同一高程 zTop 上的连续平整顶面矩形区域（供 Layer-3 局部替换与规整封顶）。
type flatDeck struct {
	x1, y1 int
	x2, y2 int
	z      int
}

func (d flatDeck) area() int64 {
	return int64(d.x2-d.x1) * int64(d.y2-d.y1)
}

// collectFlatTopDecks 扫描当前箱内已放货物的顶面，合并共面且相连的矩形，返回可供封顶的大平面列表。
func collectFlatTopDecks(st *decodeState, minItemH int, targetZ int) []flatDeck {
	bounds := st.bounds
	byZ := make(map[int][]flatDeck, 8)
	for i := range st.idx.boxes {
		b := &st.idx.boxes[i]
		if b.item.LevelTag == model.LevelTop {
			continue
		}
		topZ := b.z + b.h
		if topZ <= bounds.minZ || topZ+minItemH > bounds.maxZ {
			continue
		}
		if targetZ > 0 && topZ != targetZ {
			continue
		}
		// 跳过顶面已被其他货物完全覆盖的盒子
		covered := false
		for j := range st.idx.boxes {
			u := &st.idx.boxes[j]
			if u.z == topZ && u.x <= b.x && u.x+u.l >= b.x+b.l && u.y <= b.y && u.y+u.w >= b.y+b.w {
				covered = true
				break
			}
		}
		if covered {
			continue
		}
		byZ[topZ] = append(byZ[topZ], flatDeck{x1: b.x, y1: b.y, x2: b.x + b.l, y2: b.y + b.w, z: topZ})
	}

	decks := make([]flatDeck, 0, 16)
	for _, rects := range byZ {
		// 迭代合并共边矩形（先沿 X 再沿 Y，形成整块大顶面，如 5 件 6 号合并为 3550×1260）
		merged := true
		for merged {
			merged = false
			for i := 0; i < len(rects) && !merged; i++ {
				for j := i + 1; j < len(rects); j++ {
					a, b := rects[i], rects[j]
					if a.y1 == b.y1 && a.y2 == b.y2 && (a.x2 == b.x1 || b.x2 == a.x1) {
						rects[i] = flatDeck{x1: minInt(a.x1, b.x1), y1: a.y1, x2: maxInt(a.x2, b.x2), y2: a.y2, z: a.z}
						rects = append(rects[:j], rects[j+1:]...)
						merged = true
						break
					}
					if a.x1 == b.x1 && a.x2 == b.x2 && (a.y2 == b.y1 || b.y2 == a.y1) {
						rects[i] = flatDeck{x1: a.x1, y1: minInt(a.y1, b.y1), x2: a.x2, y2: maxInt(a.y2, b.y2), z: a.z}
						rects = append(rects[:j], rects[j+1:]...)
						merged = true
						break
					}
				}
			}
		}
		decks = append(decks, rects...)
	}

	// 按 Z 升序、面积降序排列
	sort.SliceStable(decks, func(i, j int) bool {
		if decks[i].z != decks[j].z {
			return decks[i].z < decks[j].z
		}
		return decks[i].area() > decks[j].area()
	})
	return decks
}

// fillFlatTopDecks 在平整顶面（如 2 层 6 号顶面 Z=1770mm）上以规整 2D 网格自动铺装兼容剩余货物（docs/08 §6.10）。
// 每件均严格执行 st.canPlaceAt（确保门高 E09、100% 支撑 E03、承压 E07、可达性 E08 与重心 E10）。
func fillFlatTopDecks(
	st *decodeState,
	groups []*geometryGroup,
	minItemH int,
	targetZ int,
	preferVol bool,
) int {
	decks := collectFlatTopDecks(st, minItemH, targetZ)
	if len(decks) == 0 {
		return 0
	}
	placedTotal := 0
	bounds := st.bounds

	for _, dk := range decks {
		curX := dk.x1
		deckW := dk.y2 - dk.y1
		remH := bounds.maxZ - dk.z
		if deckW <= 0 || remH < minItemH {
			continue
		}

		// 在该顶面沿 X 方向由深及浅循环铺装规整网格（支持不同中小件接力铺满同一块大顶面）
		for guard := 0; guard < 16 && curX < dk.x2; guard++ {
			availL := dk.x2 - curX
			type deckCand struct {
				g      *geometryGroup
				o      orientCandidate
				nx, ny int
				score  float64
			}
			var bestC *deckCand

			for _, g := range groups {
				if g.totalRem <= 0 || g.sample.LevelTag == model.LevelBottom {
					continue
				}
				for _, o := range g.sample.Orientations {
					if o.H > remH || o.L > availL || o.W > deckW {
						continue
					}
					maxNY := deckW / o.W
					maxNX := availL / o.L
					if maxNY < 1 || maxNX < 1 {
						continue
					}
					ny := minInt(maxNY, g.totalRem)
					nx := minInt(maxNX, maxInt(1, g.totalRem/ny))
					cnt := minInt(nx*ny, g.totalRem)
					if cnt < 1 {
						continue
					}
					// 模拟验证第一件是否合法（快速过滤承压/层级/遮挡）
					peek := g.peekColumn(1)
					if len(peek) == 0 || !st.canPlaceAt(peek[0], o, curX, dk.y1, dk.z) {
						continue
					}
					// 计算顶面覆盖率与体积/件数得分
					stripArea := float64(nx*o.L) * float64(deckW)
					usedArea := float64(cnt) * float64(o.L*o.W)
					areaFill := usedArea / math.Max(1, stripArea)
					heightFill := float64(o.H) / float64(remH)
					var sc float64
					if preferVol {
						sc = 0.55*areaFill*heightFill + 0.30*areaFill + 0.15*heightFill
					} else {
						sc = 0.45*areaFill + 0.35*(float64(cnt)/math.Max(1, float64(nx*o.L)/1000.0)) + 0.20*heightFill
					}
					if g.sample.Priority == model.PriorityMust {
						sc += 1.0
					}
					if bestC == nil || sc > bestC.score {
						bestC = &deckCand{g: g, o: o, nx: nx, ny: ny, score: sc}
					}
				}
			}
			if bestC == nil {
				break
			}

			// 实际逐件提交（X 从深到浅、Y 从左到右）
			placedInStrip := 0
			maxEndX := curX
			for ix := 0; ix < bestC.nx && bestC.g.totalRem > 0; ix++ {
				px := curX + ix*bestC.o.L
				for iy := 0; iy < bestC.ny && bestC.g.totalRem > 0; iy++ {
					py := dk.y1 + iy*bestC.o.W
					peek := bestC.g.peekColumn(1)
					if len(peek) == 0 {
						break
					}
					if st.canPlaceAt(peek[0], bestC.o, px, py, dk.z) {
						taken := bestC.g.takeColumn(1)
						st.commitPlace(taken[0], bestC.o, px, py, dk.z)
						placedInStrip++
						placedTotal++
						if px+bestC.o.L > maxEndX {
							maxEndX = px + bestC.o.L
						}
					}
				}
			}
			if placedInStrip == 0 {
				break
			}
			curX = maxEndX
		}
	}
	return placedTotal
}

// decodeSkylineColumnSingleContainer 实现通用的 2D-天际线多车道垂直货柱 + 整宽组合 + 平整顶面封顶 + 剩余 3D 回填解码器。
func decodeSkylineColumnSingleContainer(
	ctx context.Context,
	c model.ContainerType,
	r model.RuleConfig,
	ordered []expandedItem,
	objective string,
	pol skylinePolicy,
	maxItemsPerStep int,
) (singleBoxDecodeOutput, bool) {
	minDim := computeMinItemDim(ordered)
	st := newDecodeState(c, r, len(ordered), minDim)
	if pol.sameModelOnly {
		st.sameModelVerticalOnly = true
		st.expScoreWeight = 0.55
	} else if pol.freeMix {
		st.expScoreWeight = 0.04
	}
	rejects := make(map[string]*rejectStats)
	b := st.bounds

	groups, minItemH := buildGeometryGroups(ordered, b, objective)
	if len(groups) == 0 {
		return finalizeSingleBoxOutput(c, r, st, nil, rejects, maxItemsPerStep), true
	}

	minItemW := math.MaxInt
	for _, g := range groups {
		for _, o := range g.sample.Orientations {
			if o.W > 0 && o.W < minItemW {
				minItemW = o.W
			}
		}
	}
	if minItemW == math.MaxInt {
		minItemW = minDim
	}

	segs := []skylineSeg{{y1: b.minY, y2: b.maxY, x: b.minX}}
	shortUsedCols := make([]int, len(groups))

	// 阶段 0（可选）：先在整箱全宽平直前沿上铺放满宽单型号规则大块（宽度利用率 >= 92%），
	// 保持箱宽不碎片化，给后续双车道/多型号混排留出最大完整矩形长度。
	if pol.fullWidthBlocksFirst {
		availW := b.maxY - b.minY
		availH := b.maxZ - b.minZ
		type fwBlock struct {
			g      *geometryGroup
			o      orientCandidate
			cols   int
			layers int
			rows   int
			score  float64
		}
		for guard := 0; guard < len(groups); guard++ {
			curX := segs[0].x
			availL := b.maxX - curX
			if availL < minDim {
				break
			}
			var bestFW *fwBlock
			for _, g := range groups {
				if g.totalRem <= 0 {
					continue
				}
				if pol.deferShortGroups && g.isShort {
					continue
				}
				if g.isShort && pol.shortFloorCap > 0 && shortUsedCols[g.id] >= pol.shortFloorCap {
					continue
				}
				for _, o := range g.sample.Orientations {
					if o.L > availL || o.W > availW || o.H > availH {
						continue
					}
					cols := availW / o.W
					if cols < 2 {
						continue
					}
					wUtil := float64(cols*o.W) / float64(availW)
					if wUtil < 0.92 {
						continue
					}
					ml := computeSafeVerticalLayers(g.sample, o, availH, g.totalRem)
					if ml < 1 {
						continue
					}
					perRow := cols * ml
					if g.totalRem < perRow {
						continue
					}
					maxRowsByStock := g.totalRem / perRow
					maxRowsByX := availL / o.L
					rows := minInt(maxRowsByStock, maxRowsByX)
					if rows < 1 {
						continue
					}
					if g.isShort && pol.shortFloorCap > 0 {
						remCap := pol.shortFloorCap - shortUsedCols[g.id]
						if remCap < cols {
							continue
						}
						rows = minInt(rows, remCap/cols)
					}
					if rows < 1 {
						continue
					}
					gw := 0.5
					if g.id < len(pol.groupWeight) {
						gw = pol.groupWeight[g.id]
					}
					hUtil := float64(ml*o.H) / float64(availH)
					cntDens := float64(ml) * 300000.0 / float64(maxInt64(1, int64(o.L)*int64(o.W)))
					sc := 0.45*wUtil + 0.35*hUtil + 0.25*gw
					if pol.preferMaxCount {
						sc += 0.25 * math.Min(1.5, cntDens)
					}
					if g.sample.Priority == model.PriorityMust {
						sc += 1.0
					}
					if bestFW == nil || sc > bestFW.score {
						bestFW = &fwBlock{g: g, o: o, cols: cols, layers: ml, rows: rows, score: sc}
					}
				}
			}
			if bestFW == nil {
				break
			}
			maxXEnd := curX
			placedAny := false
			for ix := 0; ix < bestFW.rows && bestFW.g.totalRem > 0; ix++ {
				px := curX + ix*bestFW.o.L
				for iy := 0; iy < bestFW.cols && bestFW.g.totalRem > 0; iy++ {
					py := b.minY + iy*bestFW.o.W
					var colItems []expandedItem
					if pol.sameModelOnly {
						colItems = bestFW.g.peekColumnSameCode(bestFW.layers)
					} else {
						colItems = bestFW.g.peekColumn(bestFW.layers)
					}
					if len(colItems) == 0 {
						break
					}
					placedInCol := 0
					for iz, it := range colItems {
						pz := b.minZ + iz*bestFW.o.H
						if !st.canPlaceAt(it, bestFW.o, px, py, pz) {
							break
						}
						st.commitPlace(it, bestFW.o, px, py, pz)
						placedInCol++
					}
					if placedInCol > 0 {
						if pol.sameModelOnly {
							_ = bestFW.g.takeColumnSameCode(placedInCol)
						} else {
							_ = bestFW.g.takeColumn(placedInCol)
						}
						placedAny = true
						if bestFW.g.isShort {
							shortUsedCols[bestFW.g.id]++
						}
						if px+bestFW.o.L > maxXEnd {
							maxXEnd = px + bestFW.o.L
						}
					}
				}
			}
			if !placedAny || maxXEnd <= curX {
				break
			}
			segs = []skylineSeg{{y1: b.minY, y2: b.maxY, x: maxXEnd}}
		}
	}

	// 阶段 1：沿 2D 天际线多车道放置整宽组合 / 垂直货柱块（无断头台横向浪费；小步差支持拉平恢复整宽）
	for step := 0; step < 128 && len(segs) > 0; step++ {
		if step&7 == 0 && ctx.Err() != nil {
			return singleBoxDecodeOutput{}, false
		}
		// 若多车道前沿高度差很小（<= 220mm）且剩余库存中存在可铺满全宽（>=92%）的大块，主动拉平前沿以防长期窄道浪费
		if len(segs) > 1 {
			minSX, maxSX := segs[0].x, segs[0].x
			for _, s := range segs[1:] {
				if s.x < minSX {
					minSX = s.x
				}
				if s.x > maxSX {
					maxSX = s.x
				}
			}
			fullW := b.maxY - b.minY
			availH := b.maxZ - b.minZ
			if maxSX > minSX && maxSX-minSX <= 220 && b.maxX-maxSX >= minDim {
				hasWaitingFullWidth := false
				for _, g := range groups {
					if g.totalRem <= 0 || (pol.deferShortGroups && g.isShort) {
						continue
					}
					for _, o := range g.sample.Orientations {
						if o.L > b.maxX-maxSX || o.W > fullW || o.H > availH {
							continue
						}
						cols := fullW / o.W
						ml := computeSafeVerticalLayers(g.sample, o, availH, g.totalRem)
						if cols >= 2 && float64(cols*o.W)/float64(fullW) >= 0.92 && ml >= 1 && g.totalRem >= cols*ml {
							hasWaitingFullWidth = true
							break
						}
					}
					if hasWaitingFullWidth {
						break
					}
				}
				if hasWaitingFullWidth {
					segs = []skylineSeg{{y1: b.minY, y2: b.maxY, x: maxSX}}
				}
			}
		}

		// 选择最深（X 最小）的天际线段，天然满足 E08 箱门可达性
		bestSegIdx := 0
		for i := 1; i < len(segs); i++ {
			if segs[i].x < segs[bestSegIdx].x {
				bestSegIdx = i
			}
		}
		if segs[bestSegIdx].x >= b.maxX {
			break
		}

		act := pickSkylineAction(segs, bestSegIdx, groups, shortUsedCols, b, minItemW, minItemH, pol)
		if act == nil {
			var ok bool
			segs, ok = raiseSkylineSegment(segs, bestSegIdx)
			if !ok {
				break
			}
			continue
		}

		segX := segs[bestSegIdx].x
		placedAny := false
		// 逐槽位逐列逐层事务落位（每根货柱内部按同 ItemCode 垂直堆叠）
		for _, sl := range act.slots {
			g := groups[sl.groupID]
			slotMaxX := segX
			for ix := 0; ix < sl.rows && g.totalRem > 0; ix++ {
				px := segX + ix*sl.orient.L
				if px+sl.orient.L > b.maxX {
					break
				}
				for iy := 0; iy < sl.cols && g.totalRem > 0; iy++ {
					py := sl.startY + iy*sl.orient.W
					if py+sl.orient.W > b.maxY {
						break
					}
					if g.isShort && pol.shortFloorCap > 0 && shortUsedCols[g.id] >= pol.shortFloorCap {
						break
					}
					needLayers := minInt(sl.layers, g.totalRem)
					var colItems []expandedItem
					if pol.sameModelOnly {
						colItems = g.peekColumnSameCode(needLayers)
					} else {
						colItems = g.peekColumn(needLayers)
					}
					if len(colItems) == 0 {
						break
					}

					// 逐层向下到上放置该根垂直货柱（支持在承压/门高不足时自动降低层数）
					placedInCol := 0
					for iz, it := range colItems {
						pz := b.minZ + iz*sl.orient.H
						if !st.canPlaceAt(it, sl.orient, px, py, pz) {
							break
						}
						st.commitPlace(it, sl.orient, px, py, pz)
						placedInCol++
					}
					if placedInCol > 0 {
						if pol.sameModelOnly {
							_ = g.takeColumnSameCode(placedInCol)
						} else {
							_ = g.takeColumn(placedInCol)
						}
						placedAny = true
						if g.isShort {
							shortUsedCols[g.id]++
						}
						if px+sl.orient.L > slotMaxX {
							slotMaxX = px + sl.orient.L
						}
					}
				}
			}
			if slotMaxX > segX {
				segs = advanceSkyline(segs, sl.startY, sl.startY+sl.cols*sl.orient.W, slotMaxX)
			}
		}

		if !placedAny {
			var ok bool
			segs, ok = raiseSkylineSegment(segs, bestSegIdx)
			if !ok {
				break
			}
			continue
		}

		// 若本步落位生成了可封顶的短柱平面且启用立即封顶（非严格同型号模式），立刻用兼容中小件填满第 3 层
		if !pol.sameModelOnly && pol.immediateTopCap && act.createdShortZ > 0 {
			fillFlatTopDecks(st, groups, minItemH, act.createdShortZ, pol.topCapPreferVol)
		}
	}

	// 阶段 2：统一扫描并铺满所有剩余平整顶面（Layer-3 局部替换与封顶；严格同型号模式不跨型号封顶）
	if !pol.sameModelOnly {
		rounds := 1
		if pol.freeMix {
			rounds = 3
		}
		for round := 0; round < rounds; round++ {
			if fillFlatTopDecks(st, groups, minItemH, 0, pol.topCapPreferVol) == 0 {
				break
			}
		}
	}

	// 阶段 3：剩余空间 3D EP/EMS + 实际装箱经验评分自由回填
	remItems := make([]expandedItem, 0)
	for _, g := range groups {
		remItems = append(remItems, g.remainingItems()...)
	}
	sort.SliceStable(remItems, func(i, j int) bool {
		a, b := remItems[i], remItems[j]
		if (a.Priority == model.PriorityMust) != (b.Priority == model.PriorityMust) {
			return a.Priority == model.PriorityMust
		}
		va := int64(a.OrigL) * int64(a.OrigW) * int64(a.OrigH)
		vb := int64(b.OrigL) * int64(b.OrigW) * int64(b.OrigH)
		if pol.preferMaxCount {
			if va != vb {
				return va < vb
			}
		} else {
			if va != vb {
				return va > vb
			}
		}
		if a.Code != b.Code {
			return a.Code < b.Code
		}
		return a.ItemNo < b.ItemNo
	})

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

// decodeSkylineColumnMultiBox 支持单箱与多箱的天际线垂直货柱+顶面封顶解码器。
func decodeSkylineColumnMultiBox(
	ctx context.Context,
	c model.ContainerType,
	r model.RuleConfig,
	ordered []expandedItem,
	objective string,
	pol skylinePolicy,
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
		out, ok := decodeSkylineColumnSingleContainer(ctx, c, r, remaining, objective, pol, maxItemsPerStep)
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

	return recomputeMultiBoxCandidate(c, r, plans, remaining, mergedRej), true
}

func absInt(v int) int {
	if v < 0 {
		return -v
	}
	return v
}
