package solver

import (
	"context"
	"math"
	"sort"

	"container-packing/internal/model"
)

// laneSpan 记录左车道或右车道沿 X 方向占用的一段区间与宽度。
type laneSpan struct {
	x1 int
	x2 int
	w  int
}

func maxSpanWidthInRange(spans []laneSpan, x1, x2 int) int {
	maxW := 0
	for _, sp := range spans {
		if sp.x2 > x1 && sp.x1 < x2 {
			if sp.w > maxW {
				maxW = sp.w
			}
		}
	}
	return maxW
}

// fwLane 描述整宽块内沿 Y 方向的一组同朝向列道（单向整宽块含 1 条列道，0°/90° 混向整宽超块含 2 条列道）。
type fwLane struct {
	orient orientCandidate
	cols   int
	rows   int // 单个重复单元沿 X 的排数（单向块为 1，混向超块按纵深齐平配比取值 1..6）
	startY int
}

// reservedFullWidthBlock 表示预留在箱门端的整宽单型号规则大块（支持单向整宽或 0°/90° 混向整宽超块）。
type reservedFullWidthBlock struct {
	groupID   int
	layers    int
	reps      int
	unitDepth int
	depthMm   int
	lanes     []fwLane
	isMixed   bool
}

// dualLanePolicy 控制双车道（左贴左壁 + 右贴右壁）+ 箱门端整宽规则块 + 顶层以小换大的通用参数。
type dualLanePolicy struct {
	name             string
	reserveFWBlocks  bool // 将满宽规则块预留至箱门端（先排深处双车道，再排门口整宽块）
	trimFWGroupID    int  // >=0 时仅对该指定满宽组少预留 1 排，将其尾数+1排释放给双车道配对（-1=不缩减）
	preferCount      bool // 优先高件数密度与齐套完成
	sameModelOnly    bool // 严格 100% 同型号垂直堆叠
	enableTopSwap    bool // 允许在顶层做通用“以小换大”局部替换（如 2 换 4）
	leftTargetMaxW   int  // 左车道宽度引导上限（0 表示自动按容器宽 45% 估算）
	leftOrderMode    int  // 0: 适中宽度+多柱优先, 1: 窄宽+高件数密度优先, 2: 总量降序优先
	rightPreferExact bool // 右车道优先宽利用率最高组合（含 2 槽位互补如 620+760）
	allowAsymLeft    bool // 允许左车道突破 50% 宽度上限（最高至 82%），支持大件+窄件非对称配宽
	allowShortLeft   bool // 允许短柱（如 2 层大件）在左车道低惩罚优先落位
}

// findBestMixedOrientFWBlock 为同一几何组枚举 0°/90° 混向整宽超块（a*W_a + b*W_b <= availW，宽利用率>=90% 且纵深齐平）。
func findBestMixedOrientFWBlock(
	g *geometryGroup,
	availW, availH, availLTotal int,
	preferCount bool,
) (reservedFullWidthBlock, float64, float64, bool) {
	if g == nil || g.totalRem <= 0 || len(g.sample.Orientations) < 2 {
		return reservedFullWidthBlock{}, 0, 0, false
	}
	var bestBlk reservedFullWidthBlock
	bestScore := -1.0
	bestWUtil := 0.0
	found := false

	orients := g.sample.Orientations
	for i := 0; i < len(orients); i++ {
		oA := orients[i]
		if oA.L <= 0 || oA.W <= 0 || oA.H <= 0 || oA.W > availW || oA.H > availH || oA.L > availLTotal {
			continue
		}
		for j := i + 1; j < len(orients); j++ {
			oB := orients[j]
			if oB.L <= 0 || oB.W <= 0 || oB.H <= 0 || oB.W > availW || oB.H > availH || oB.L > availLTotal {
				continue
			}
			// 混向整宽超块要求同高度（水平 0°/90° 旋转）且宽度不同
			if oA.H != oB.H || oA.W == oB.W {
				continue
			}
			mlA := computeSafeVerticalLayers(g.sample, oA, availH, g.totalRem)
			mlB := computeSafeVerticalLayers(g.sample, oB, availH, g.totalRem)
			ml := minInt(mlA, mlB)
			if ml < 2 {
				continue
			}
			maxCA := (availW - oB.W) / oA.W
			for cA := 1; cA <= maxCA; cA++ {
				remW := availW - cA*oA.W
				cB := remW / oB.W
				if cB < 1 {
					continue
				}
				usedW := cA*oA.W + cB*oB.W
				wUtil := float64(usedW) / float64(availW)
				if wUtil < 0.90 {
					continue
				}
				// 枚举小排数对 (rA, rB) 使两段纵深高度齐平，形成规整矩形超块
				for rA := 1; rA <= 6; rA++ {
					dA := rA * oA.L
					if dA > availLTotal {
						break
					}
					for rB := 1; rB <= 6; rB++ {
						dB := rB * oB.L
						if dB > availLTotal {
							break
						}
						unitDepth := maxInt(dA, dB)
						depthMatch := float64(minInt(dA, dB)) / float64(maxInt(1, unitDepth))
						if depthMatch < 0.88 {
							continue
						}
						unitItems := (cA*rA + cB*rB) * ml
						if unitItems <= 0 || g.totalRem < unitItems {
							continue
						}
						reps := minInt(g.totalRem/unitItems, availLTotal/unitDepth)
						if reps < 1 {
							continue
						}
						coverage := float64(reps*unitItems) / float64(g.totalRem)
						if coverage < 0.55 {
							continue
						}
						// 实际二维面积利用率 = 总底面积 / (availW * unitDepth)
						areaUtil := float64(cA*rA*oA.L*oA.W+cB*rB*oB.L*oB.W) / float64(maxInt(1, availW*unitDepth))
						hUtil := float64(ml*oA.H) / float64(availH)
						sc := areaUtil*0.48 + hUtil*0.28 + coverage*0.20 + depthMatch*0.10
						if preferCount {
							cntDens := float64(ml) * 300000.0 / float64(maxInt64(1, int64(oA.L)*int64(oA.W)))
							sc += 0.28 * math.Min(1.5, cntDens)
						}
						if g.sample.Priority == model.PriorityMust {
							sc += 2.0
						}
						// 在利用率相近时优先更紧凑的重复单元（留给其他货物更多灵活空间）
						sc -= 0.015 * float64(unitDepth) / float64(maxInt(1, availLTotal))
						if !found || sc > bestScore {
							found = true
							bestScore = sc
							bestWUtil = wUtil
							bestBlk = reservedFullWidthBlock{
								groupID:   g.id,
								layers:    ml,
								reps:      reps,
								unitDepth: unitDepth,
								depthMm:   reps * unitDepth,
								lanes: []fwLane{
									{orient: oA, cols: cA, rows: rA, startY: 0},
									{orient: oB, cols: cB, rows: rB, startY: cA * oA.W},
								},
								isMixed: true,
							}
						}
					}
				}
			}
		}
	}
	return bestBlk, bestScore, bestWUtil, found
}

// buildDualLanePolicies 基于箱体有效宽与几何组分布动态生成一组通用双车道策略（零案例硬编码）。
func buildDualLanePolicies(groups []*geometryGroup, bounds effectiveBounds) []dualLanePolicy {
	availW := bounds.maxY - bounds.minY
	availH := bounds.maxZ - bounds.minZ
	if availW <= 0 || availH <= 0 || len(groups) == 0 {
		return nil
	}

	// 检测所有带未整除尾数的满宽规则块候选组（宽度利用率 >= 92% 且排数 >= 2 且库存不能被单排整除）
	partialFWGroupIDs := make([]int, 0, 3)
	for _, g := range groups {
		if g.totalRem <= 0 {
			continue
		}
		matched := false
		for _, o := range g.sample.Orientations {
			if o.W <= 0 || o.L <= 0 || o.H <= 0 || o.W > availW || o.H > availH {
				continue
			}
			cols := availW / o.W
			if cols < 2 || float64(cols*o.W)/float64(availW) < 0.92 {
				continue
			}
			ml := computeSafeVerticalLayers(g.sample, o, availH, g.totalRem)
			if ml < 2 {
				continue
			}
			perRow := cols * ml
			if g.totalRem/perRow >= 2 && g.totalRem%perRow != 0 {
				matched = true
				break
			}
		}
		if matched {
			partialFWGroupIDs = append(partialFWGroupIDs, g.id)
		}
	}

	// 从当前订单几何组自然提取合理的左车道目标宽分界（常规：箱宽的 30% ~ 50%）
	minLeft := int(float64(availW) * 0.30)
	maxLeft := int(float64(availW) * 0.50)
	candWidths := make([]int, 0, 8)
	addW := func(w int) {
		if w < minLeft || w > maxLeft {
			return
		}
		for _, e := range candWidths {
			if absInt(e-w) <= 30 {
				return
			}
		}
		candWidths = append(candWidths, w)
	}
	for _, g := range groups {
		for _, o := range g.sample.Orientations {
			addW(o.W)
			addW(o.W * 2)
		}
	}
	if len(candWidths) == 0 {
		candWidths = append(candWidths, int(float64(availW)*0.45))
	}
	sort.Ints(candWidths)
	if len(candWidths) > 4 {
		candWidths = candWidths[:4]
	}

	// 识别非对称大件左车道目标宽（50% < w <= 82%），仅当与箱内其他组/朝向可互补达到 >= 91% 箱宽时启用
	asymMaxLeft := int(float64(availW) * 0.82)
	asymWidths := make([]int, 0, 4)
	addAsymW := func(w int) {
		if w <= maxLeft || w > asymMaxLeft {
			return
		}
		remRW := availW - w
		bestComb := 0.0
		for _, g2 := range groups {
			if g2.totalRem <= 0 {
				continue
			}
			for _, o2 := range g2.sample.Orientations {
				if o2.W <= 0 || o2.W > remRW || o2.H > availH {
					continue
				}
				c2 := remRW / o2.W
				if c2 < 1 {
					continue
				}
				u := float64(w+c2*o2.W) / float64(availW)
				if u > bestComb {
					bestComb = u
				}
			}
		}
		if bestComb < 0.91 {
			return
		}
		for _, e := range asymWidths {
			if absInt(e-w) <= 30 {
				return
			}
		}
		asymWidths = append(asymWidths, w)
	}
	for _, g := range groups {
		if g.totalRem <= 0 {
			continue
		}
		for _, o := range g.sample.Orientations {
			addAsymW(o.W)
			if o.W*2 <= asymMaxLeft && g.totalRem >= 2 {
				addAsymW(o.W * 2)
			}
		}
	}
	sort.Ints(asymWidths)
	if len(asymWidths) > 3 {
		asymWidths = asymWidths[:3]
	}

	policies := make([]dualLanePolicy, 0, 32)
	for _, lw := range candWidths {
		policies = append(policies,
			dualLanePolicy{
				name:             "dual_cnt_swap",
				reserveFWBlocks:  true,
				trimFWGroupID:    -1,
				preferCount:      true,
				enableTopSwap:    true,
				leftTargetMaxW:   lw,
				leftOrderMode:    0,
				rightPreferExact: true,
			},
			dualLanePolicy{
				name:             "dual_cnt_narrow_swap",
				reserveFWBlocks:  true,
				trimFWGroupID:    -1,
				preferCount:      true,
				enableTopSwap:    true,
				leftTargetMaxW:   lw,
				leftOrderMode:    1,
				rightPreferExact: true,
			},
			dualLanePolicy{
				name:             "dual_vol_swap",
				reserveFWBlocks:  true,
				trimFWGroupID:    -1,
				preferCount:      false,
				enableTopSwap:    true,
				leftTargetMaxW:   lw,
				leftOrderMode:    2,
				rightPreferExact: true,
			},
			dualLanePolicy{
				name:             "dual_same_model",
				reserveFWBlocks:  true,
				trimFWGroupID:    -1,
				preferCount:      true,
				sameModelOnly:    true,
				enableTopSwap:    false,
				leftTargetMaxW:   lw,
				leftOrderMode:    0,
				rightPreferExact: true,
			},
		)
	}

	// 追加非对称宽配对策略（如 1260+1000、1280+970、1820+505 等大跨度异型配宽）
	for _, alw := range asymWidths {
		policies = append(policies,
			dualLanePolicy{
				name:             "dual_asym_vol",
				reserveFWBlocks:  true,
				trimFWGroupID:    -1,
				preferCount:      false,
				enableTopSwap:    true,
				leftTargetMaxW:   alw,
				leftOrderMode:    0,
				rightPreferExact: true,
				allowAsymLeft:    true,
				allowShortLeft:   true,
			},
			dualLanePolicy{
				name:             "dual_asym_cnt",
				reserveFWBlocks:  true,
				trimFWGroupID:    -1,
				preferCount:      true,
				enableTopSwap:    true,
				leftTargetMaxW:   alw,
				leftOrderMode:    0,
				rightPreferExact: true,
				allowAsymLeft:    true,
				allowShortLeft:   true,
			},
			dualLanePolicy{
				name:             "dual_asym_same",
				reserveFWBlocks:  true,
				trimFWGroupID:    -1,
				preferCount:      false,
				sameModelOnly:    true,
				enableTopSwap:    false,
				leftTargetMaxW:   alw,
				leftOrderMode:    0,
				rightPreferExact: true,
				allowAsymLeft:    true,
				allowShortLeft:   false,
			},
		)
	}

	// 针对每个带尾数的满宽块组，单独尝试“仅缩减该组 1 排”并以其自身朝向宽为左道目标宽的配对变体
	for _, gid := range partialFWGroupIDs {
		g := groups[gid]
		trimWidths := make([]int, 0, 2)
		for _, o := range g.sample.Orientations {
			if o.W >= minLeft && o.W <= maxLeft {
				trimWidths = append(trimWidths, o.W)
			}
		}
		if len(trimWidths) == 0 && len(candWidths) > 0 {
			trimWidths = append(trimWidths, candWidths[0])
		}
		for _, lw := range trimWidths {
			policies = append(policies,
				dualLanePolicy{
					name:             "dual_cnt_trim_one",
					reserveFWBlocks:  true,
					trimFWGroupID:    gid,
					preferCount:      true,
					enableTopSwap:    true,
					leftTargetMaxW:   lw,
					leftOrderMode:    0,
					rightPreferExact: true,
				},
				dualLanePolicy{
					name:             "dual_same_trim_one",
					reserveFWBlocks:  true,
					trimFWGroupID:    gid,
					preferCount:      true,
					sameModelOnly:    true,
					enableTopSwap:    false,
					leftTargetMaxW:   lw,
					leftOrderMode:    0,
					rightPreferExact: true,
				},
			)
		}
	}
	return policies
}

// decodeDualLaneSingleContainer 实现通用「双车道（左贴左壁+右贴右壁）+ 整宽规则大块 + 顶面封顶 + 顶层以小换大」解码器。
func decodeDualLaneSingleContainer(
	ctx context.Context,
	c model.ContainerType,
	r model.RuleConfig,
	ordered []expandedItem,
	objective string,
	pol dualLanePolicy,
	maxItemsPerStep int,
) (singleBoxDecodeOutput, bool) {
	minDim := computeMinItemDim(ordered)
	st := newDecodeState(c, r, len(ordered), minDim)
	if pol.sameModelOnly {
		st.sameModelVerticalOnly = true
		st.expScoreWeight = 0.55
	} else if pol.preferCount {
		st.expScoreWeight = 0.25
	}
	rejects := make(map[string]*rejectStats)
	b := st.bounds
	availLTotal := b.maxX - b.minX
	availW := b.maxY - b.minY
	availH := b.maxZ - b.minZ

	groups, minItemH := buildGeometryGroups(ordered, b, objective)
	if len(groups) == 0 || availLTotal <= 0 || availW <= 0 || availH <= 0 {
		return finalizeSingleBoxOutput(c, r, st, nil, rejects, maxItemsPerStep), true
	}

	// 1. 识别并预留整宽单型号规则大块（宽度利用率 >= 92%、满安全层、库存足够铺满至少 1 整排）
	reservedBlocks := make([]reservedFullWidthBlock, 0, 4)
	reservedQty := make(map[int]int)
	reservedDepth := 0

	availForDual := func(g *geometryGroup) int {
		rem := g.totalRem - reservedQty[g.id]
		if rem < 0 {
			return 0
		}
		return rem
	}

	if pol.reserveFWBlocks {
		type fwCand struct {
			g        *geometryGroup
			blk      reservedFullWidthBlock
			itemCnt  int
			score    float64
		}
		fwCands := make([]fwCand, 0, len(groups))
		for _, g := range groups {
			if g.totalRem <= 0 || (pol.sameModelOnly && g.isShort) {
				continue
			}
			var bestO *fwCand
			bestSingleWUtil := 0.0
			for _, o := range g.sample.Orientations {
				if o.W <= 0 || o.L <= 0 || o.H <= 0 || o.W > availW || o.H > availH {
					continue
				}
				cols := availW / o.W
				if cols < 2 {
					continue
				}
				wUtil := float64(cols*o.W) / float64(availW)
				if wUtil > bestSingleWUtil {
					bestSingleWUtil = wUtil
				}
				if wUtil < 0.92 {
					continue
				}
				ml := computeSafeVerticalLayers(g.sample, o, availH, g.totalRem)
				if ml < 2 {
					continue
				}
				perRow := cols * ml
				rows := g.totalRem / perRow
				if rows < 1 {
					continue
				}
				// 要求该块能消耗掉该组绝大部分库存（>= 75%）且宽度足够高，确保规则大块意义
				coverage := float64(rows*perRow) / float64(g.totalRem)
				if coverage < 0.75 {
					continue
				}
				// 当指定仅对该满宽组缩减 1 排时，将其尾数+1排释放给双车道区与他组并排齐平
				if pol.trimFWGroupID == g.id && rows >= 2 && g.totalRem%perRow != 0 {
					rows--
				}
				cntDens := float64(ml) * 300000.0 / float64(maxInt64(1, int64(o.L)*int64(o.W)))
				hUtil := float64(ml*o.H) / float64(availH)
				sc := wUtil*0.45 + hUtil*0.30 + coverage*0.25
				if pol.preferCount {
					sc += 0.30 * math.Min(1.5, cntDens)
				}
				if g.sample.Priority == model.PriorityMust {
					sc += 2.0
				}
				if bestO == nil || sc > bestO.score {
					blk := reservedFullWidthBlock{
						groupID:   g.id,
						layers:    ml,
						reps:      rows,
						unitDepth: o.L,
						depthMm:   rows * o.L,
						lanes:     []fwLane{{orient: o, cols: cols, rows: 1, startY: 0}},
						isMixed:   false,
					}
					bestO = &fwCand{g: g, blk: blk, itemCnt: rows * perRow, score: sc}
				}
			}

			// 同型号 0°/90° 混向整宽超块（如 3×515+1×675=2220mm、2×640+1×1040=2320mm、3×485+2×430=2315mm）
			if mixBlk, mixSc, mixWUtil, ok := findBestMixedOrientFWBlock(g, availW, availH, availLTotal, pol.preferCount); ok {
				if mixWUtil >= 0.92 || mixWUtil > bestSingleWUtil+0.03 {
					unitItems := 0
					for _, ln := range mixBlk.lanes {
						unitItems += ln.cols * ln.rows * mixBlk.layers
					}
					if bestO == nil || mixSc > bestO.score+0.02 {
						bestO = &fwCand{g: g, blk: mixBlk, itemCnt: mixBlk.reps * unitItems, score: mixSc}
					}
				}
			}

			if bestO != nil {
				fwCands = append(fwCands, *bestO)
			}
		}
		sort.SliceStable(fwCands, func(i, j int) bool {
			if absFloat(fwCands[i].score-fwCands[j].score) > 1e-6 {
				return fwCands[i].score > fwCands[j].score
			}
			return fwCands[i].itemCnt > fwCands[j].itemCnt
		})
		for _, fc := range fwCands {
			remL := availLTotal - reservedDepth
			if remL < fc.blk.unitDepth {
				continue
			}
			blk := fc.blk
			maxReps := remL / blk.unitDepth
			if maxReps < blk.reps {
				if maxReps < 1 {
					continue
				}
				blk.reps = maxReps
				blk.depthMm = blk.reps * blk.unitDepth
			}
			unitItems := 0
			for _, ln := range blk.lanes {
				unitItems += ln.cols * ln.rows * blk.layers
			}
			reservedBlocks = append(reservedBlocks, blk)
			reservedQty[fc.g.id] += blk.reps * unitItems
			reservedDepth += blk.depthMm
		}
	}

	dualMaxX := b.maxX - reservedDepth
	leftTargetW := pol.leftTargetMaxW
	if leftTargetW <= 0 {
		leftTargetW = int(float64(availW) * 0.45)
	}
	// 左车道常规限制在 50% 以内；启用非对称配宽时放宽至 84%（支持 1260+1000、1280+970、1820+505 等大件+窄件配对）
	leftHardMaxW := minInt(int(float64(availW)*0.50), leftTargetW+120)
	if pol.allowAsymLeft {
		leftHardMaxW = minInt(int(float64(availW)*0.84), maxInt(leftHardMaxW, leftTargetW+120))
	}

	// 2. 构建左车道（紧贴 minY，从 b.minX 推进至 dualMaxX）
	leftSpans := make([]laneSpan, 0, 16)
	leftCurX := b.minX

	// 计算每个非预留组可用柱数（用于引导优先消耗完整多柱型号，避免把小批量留到无法凑排）
	for step := 0; step < 32 && leftCurX < dualMaxX; step++ {
		if ctx.Err() != nil {
			return singleBoxDecodeOutput{}, false
		}
		remL := dualMaxX - leftCurX
		type leftCand struct {
			g      *geometryGroup
			o      orientCandidate
			cols   int
			layers int
			rows   int
			usedW  int
			score  float64
		}
		var bestL *leftCand

		for _, g := range groups {
			remStock := availForDual(g)
			if remStock <= 0 {
				continue
			}
			if pol.sameModelOnly && g.isShort {
				continue
			}
			for _, o := range g.sample.Orientations {
				if o.L > remL || o.W > leftHardMaxW || o.H > availH {
					continue
				}
				ml := computeSafeVerticalLayers(g.sample, o, availH, remStock)
				if ml < 1 {
					continue
				}
				// 枚举 1 列或 2 列（如 1 列 920mm 或 2 列 510mm=1020mm）
				maxCols := minInt(leftHardMaxW/o.W, maxInt(1, (remStock+ml-1)/ml))
				for cols := 1; cols <= maxCols && cols <= 2; cols++ {
					usedW := cols * o.W
					// 检查右车道剩余宽度是否足够放其他待装件（互补性检查）
					remRightW := availW - usedW
					if remRightW < minDim {
						continue
					}
					comp := groupWidthComplementScore(groups, g.id, remRightW, remL, availH)
					if comp < 0.85 {
						continue
					}
					maxRowsByX := remL / o.L
					if maxRowsByX < 1 {
						continue
					}
					perRow := cols * ml
					fullRows := remStock / perRow
					tail := remStock % perRow
					maxRowsByStock := fullRows
					if (ml >= 2 && tail >= cols*(ml-1)) || (fullRows == 0 && tail >= cols) {
						maxRowsByStock++
					}
					if maxRowsByStock < 1 {
						continue
					}
					rows := minInt(maxRowsByX, maxRowsByStock)
					// 关键通用权衡：若该型号存货非常多（如 44 件 = 14+ 根柱），
					// 可以只让它在左车道占满合理纵深（留出部分给右车道 2 列混向，提高整宽利用率！）
					rowOptions := []int{rows}
					if cols == 1 && rows >= 6 {
						// 也评估把约 55%~65% 库存放左车道、留 35%~45% 给右车道双列混向的切分点
						splitR := int(math.Round(float64(rows) * 0.62))
						if splitR >= 3 && splitR < rows {
							rowOptions = append(rowOptions, splitR)
						}
					}
					for _, rv := range rowOptions {
						endX := leftCurX + rv*o.L
						hUtil := float64(ml*o.H) / float64(availH)
						wFit := 1.0 - math.Min(1.0, float64(absInt(usedW-leftTargetW))/float64(maxInt(1, leftTargetW)))
						lenFill := float64(rv*o.L) / float64(maxInt(1, remL))
						cntDens := float64(ml) * 300000.0 / float64(maxInt64(1, int64(o.L)*int64(o.W)))
						if cntDens > 1.5 {
							cntDens = 1.5
						}
						// 对宽于 target 的选项（如 1020 vs 920）在靠近末端时加分，优先匹配当前策略指定的目标宽度 lw
						orderBonus := 0.0
						if pol.leftOrderMode == 0 {
							if absInt(usedW-leftTargetW) <= 25 {
								orderBonus += 0.34
							} else if usedW <= leftTargetW+20 {
								orderBonus += 0.14
							}
							if rv >= 3 {
								orderBonus += 0.14
							}
							if pol.trimFWGroupID == g.id {
								orderBonus += 0.25
							}
						} else if pol.leftOrderMode == 1 {
							orderBonus += 0.20 * cntDens
						} else {
							orderBonus += 0.20 * float64(rv*perRow) / 30.0
						}
						// 接近 dualMaxX 齐平奖励
						flushBonus := 0.0
						if dualMaxX-endX <= 300 {
							flushBonus = 0.22
						}
						// 如果整批正好清完该组全部双车道可用库存，给予齐套奖励
						clearBonus := 0.0
						if rv*perRow >= remStock {
							clearBonus = 0.16
						}
						// 若短柱未封顶，在左车道适度降权，把短柱留给右车道形成平整大顶面（非对称大件模式降低惩罚）
						shortPenalty := 0.0
						if g.isShort {
							if pol.allowShortLeft {
								shortPenalty = 0.08
							} else {
								shortPenalty = 0.35
							}
						}

						sc := 0.30*comp +
							0.28*hUtil +
							0.20*wFit +
							0.12*lenFill +
							orderBonus +
							flushBonus +
							clearBonus -
							shortPenalty
						if pol.preferCount {
							sc += 0.12 * cntDens
						}
						if g.sample.Priority == model.PriorityMust {
							sc += 1.0
						}

						if bestL == nil || sc > bestL.score {
							bestL = &leftCand{g: g, o: o, cols: cols, layers: ml, rows: rv, usedW: usedW, score: sc}
						}
					}
				}
			}
		}
		if bestL == nil {
			break
		}

		// 实际提交左车道该段（紧贴 b.minY，不侵占门端预留库存）
		segStartX := leftCurX
		segMaxX := leftCurX
		for ix := 0; ix < bestL.rows && availForDual(bestL.g) > 0; ix++ {
			px := segStartX + ix*bestL.o.L
			for iy := 0; iy < bestL.cols && availForDual(bestL.g) > 0; iy++ {
				py := b.minY + iy*bestL.o.W
				needL := minInt(bestL.layers, availForDual(bestL.g))
				var colItems []expandedItem
				if pol.sameModelOnly {
					colItems = bestL.g.peekColumnSameCode(needL)
				} else {
					colItems = bestL.g.peekColumn(needL)
				}
				if len(colItems) == 0 {
					break
				}
				placedInCol := 0
				for iz, it := range colItems {
					pz := b.minZ + iz*bestL.o.H
					if !st.canPlaceAt(it, bestL.o, px, py, pz) {
						break
					}
					st.commitPlace(it, bestL.o, px, py, pz)
					placedInCol++
				}
				if placedInCol > 0 {
					if pol.sameModelOnly {
						_ = bestL.g.takeColumnSameCode(placedInCol)
					} else {
						_ = bestL.g.takeColumn(placedInCol)
					}
					if px+bestL.o.L > segMaxX {
						segMaxX = px + bestL.o.L
					}
				}
			}
		}
		if segMaxX <= leftCurX {
			break
		}
		leftSpans = append(leftSpans, laneSpan{x1: leftCurX, x2: segMaxX, w: bestL.usedW})
		leftCurX = segMaxX
	}

	// 3. 构建右车道（紧贴 b.maxY 向左延伸，根据 leftSpans 动态获取每段精确可用宽度！）
	rightCurX := b.minX
	for step := 0; step < 32 && rightCurX < dualMaxX; step++ {
		if ctx.Err() != nil {
			return singleBoxDecodeOutput{}, false
		}
		remL := dualMaxX - rightCurX

		type rightSlot struct {
			g      *geometryGroup
			o      orientCandidate
			cols   int
			layers int
			rows   int
			startY int
		}
		type rightAct struct {
			slots []rightSlot
			endX  int
			score float64
		}
		var bestR *rightAct

		considerR := func(act rightAct) {
			if bestR == nil || act.score > bestR.score {
				cp := act
				bestR = &cp
			}
		}

		// 3A. 单几何组右车道段（例如 2 列竖放 1 号 = 1320mm，或 3 列竖放 1 号 = 1515mm，或 1 列横放 6 号 = 1260mm）
		for _, g := range groups {
			remStock := availForDual(g)
			if remStock <= 0 {
				continue
			}
			for _, o := range g.sample.Orientations {
				if o.L > remL || o.H > availH {
					continue
				}
				ml := computeSafeVerticalLayers(g.sample, o, availH, remStock)
				if ml < 1 {
					continue
				}
				// 检查单排可用右宽
				lw1 := maxSpanWidthInRange(leftSpans, rightCurX, rightCurX+o.L)
				availRW1 := availW - lw1
				if o.W > availRW1 {
					continue
				}
				maxCols := minInt(availRW1/o.W, maxInt(1, (remStock+ml-1)/ml))
				for cols := maxCols; cols >= 1; cols-- {
					usedW := cols * o.W
					// 计算在保持贴右壁不与左车道冲突前提下的最大排数
					maxRowsByEnv := 0
					for rr := 1; rr <= remL/o.L; rr++ {
						lw := maxSpanWidthInRange(leftSpans, rightCurX, rightCurX+rr*o.L)
						if usedW <= availW-lw {
							maxRowsByEnv = rr
						} else {
							break
						}
					}
					if maxRowsByEnv < 1 {
						continue
					}
					perRow := cols * ml
					fullRows := remStock / perRow
					tail := remStock % perRow
					maxRowsByStock := fullRows
					if (ml >= 2 && tail >= cols*(ml-1)) || (fullRows == 0 && tail >= cols) {
						maxRowsByStock++
					}
					if maxRowsByStock < 1 {
						continue
					}
					rows := minInt(maxRowsByEnv, maxRowsByStock)
					wUtil := float64(usedW) / float64(maxInt(1, availRW1))
					if wUtil < 0.72 {
						continue
					}
					hUtil := float64(ml*o.H) / float64(availH)
					if g.isShort && !pol.sameModelOnly && availH-ml*o.H >= minItemH {
						gain := bestTopCapGainHeight(groups, availH-ml*o.H, usedW)
						hUtil = math.Min(1.0, float64(ml*o.H+gain)/float64(availH))
					}
					cntDens := float64(ml) * 300000.0 / float64(maxInt64(1, int64(o.L)*int64(o.W)))
					if cntDens > 1.5 {
						cntDens = 1.5
					}
					clearBonus := 0.0
					if rows*perRow >= remStock {
						clearBonus = 0.22
					}
					// 若该段耗尽后刚好贴近 dualMaxX，额外加分
					flushBonus := 0.0
					if dualMaxX-(rightCurX+rows*o.L) <= 220 {
						flushBonus = 0.16
					}
					// 对短柱或剩余量极大的大件适度延后，让可以清零库存的满高件先放（如 1 号先放完再放 6 号）
					deferPen := 0.0
					if pol.preferCount && rows*perRow < remStock && g.unitVolMm3 > 600_000_000 {
						deferPen = 0.18
					}
					sc := 0.42*wUtil + 0.30*hUtil + clearBonus + flushBonus - deferPen
					if pol.preferCount {
						sc += 0.22 * cntDens
					}
					if g.sample.Priority == model.PriorityMust {
						sc += 1.0
					}
					startY := b.maxY - usedW
					considerR(rightAct{
						slots: []rightSlot{{g: g, o: o, cols: cols, layers: ml, rows: rows, startY: startY}},
						endX:  rightCurX + rows*o.L,
						score: sc,
					})
				}
			}
		}

		// 3B. 双几何组并排右车道段（例如 5 号 620mm + 9 号 760mm = 1380mm 贴右壁填满 1432mm！）
		for i := 0; i < len(groups); i++ {
			g1 := groups[i]
			rem1 := availForDual(g1)
			if rem1 <= 0 {
				continue
			}
			for j := i + 1; j < len(groups); j++ {
				g2 := groups[j]
				rem2 := availForDual(g2)
				if rem2 <= 0 {
					continue
				}
				for _, o1 := range g1.sample.Orientations {
					if o1.L > remL || o1.H > availH {
						continue
					}
					ml1 := computeSafeVerticalLayers(g1.sample, o1, availH, rem1)
					if ml1 < 1 {
						continue
					}
					for _, o2 := range g2.sample.Orientations {
						if o2.L > remL || o2.H > availH {
							continue
						}
						ml2 := computeSafeVerticalLayers(g2.sample, o2, availH, rem2)
						if ml2 < 1 {
							continue
						}
						usedW := o1.W + o2.W
						maxSingleL := maxInt(o1.L, o2.L)
						lw := maxSpanWidthInRange(leftSpans, rightCurX, rightCurX+maxSingleL)
						availRW := availW - lw
						if usedW > availRW {
							continue
						}
						wUtil := float64(usedW) / float64(maxInt(1, availRW))
						if wUtil < 0.88 {
							continue
						}
						// 计算两者共同可推进的排数（使两列深度尽量一致且可清空其中一方库存）
						maxR1 := minInt(remL/o1.L, maxInt(1, rem1/ml1))
						maxR2 := minInt(remL/o2.L, maxInt(1, rem2/ml2))
						// 限制排数不超过右道包络约束
						r1, r2 := 1, 1
						bestPairScore := -1.0
						for tr1 := 1; tr1 <= maxR1 && tr1 <= 4; tr1++ {
							tr2 := int(math.Round(float64(tr1*o1.L) / float64(o2.L)))
							if tr2 < 1 {
								tr2 = 1
							}
							if tr2 > maxR2 {
								tr2 = maxR2
							}
							endX := rightCurX + maxInt(tr1*o1.L, tr2*o2.L)
							if endX > dualMaxX {
								continue
							}
							lwAll := maxSpanWidthInRange(leftSpans, rightCurX, endX)
							if usedW > availW-lwAll {
								continue
							}
							d1, d2 := tr1*o1.L, tr2*o2.L
							dm := float64(minInt(d1, d2)) / float64(maxInt(1, maxInt(d1, d2)))
							clr := 0.0
							if tr1*ml1 >= rem1 {
								clr += 0.15
							}
							if tr2*ml2 >= rem2 {
								clr += 0.15
							}
							ps := dm + clr
							if ps > bestPairScore {
								bestPairScore = ps
								r1, r2 = tr1, tr2
							}
						}
						if bestPairScore < 0 {
							continue
						}
						d1, d2 := r1*o1.L, r2*o2.L
						depthMatch := float64(minInt(d1, d2)) / float64(maxInt(1, maxInt(d1, d2)))
						h1 := float64(ml1*o1.H) / float64(availH)
						h2 := float64(ml2*o2.H) / float64(availH)
						avgH := (h1*float64(o1.W) + h2*float64(o2.W)) / float64(usedW)
						cntDens1 := float64(ml1) * 300000.0 / float64(maxInt64(1, int64(o1.L)*int64(o1.W)))
						cntDens2 := float64(ml2) * 300000.0 / float64(maxInt64(1, int64(o2.L)*int64(o2.W)))
						avgDens := math.Min(1.5, 0.5*(cntDens1+cntDens2))
						clearBonus := 0.0
						if r1*ml1 >= rem1 {
							clearBonus += 0.18
						}
						if r2*ml2 >= rem2 {
							clearBonus += 0.18
						}
						sc := 0.46*wUtil + 0.28*avgH + 0.16*depthMatch + clearBonus
						if pol.preferCount {
							sc += 0.24 * avgDens
						}
						if pol.rightPreferExact && wUtil >= 0.94 {
							sc += 0.12
						}
						if g1.sample.Priority == model.PriorityMust || g2.sample.Priority == model.PriorityMust {
							sc += 1.0
						}
						// 贴右壁摆放
						startY1 := b.maxY - usedW
						startY2 := startY1 + o1.W
						considerR(rightAct{
							slots: []rightSlot{
								{g: g1, o: o1, cols: 1, layers: ml1, rows: r1, startY: startY1},
								{g: g2, o: o2, cols: 1, layers: ml2, rows: r2, startY: startY2},
							},
							endX:  rightCurX + maxInt(d1, d2),
							score: sc,
						})
					}
				}
			}
		}

		if bestR == nil {
			break
		}

		segMaxX := rightCurX
		for _, sl := range bestR.slots {
			for ix := 0; ix < sl.rows && availForDual(sl.g) > 0; ix++ {
				px := rightCurX + ix*sl.o.L
				for iy := 0; iy < sl.cols && availForDual(sl.g) > 0; iy++ {
					py := sl.startY + iy*sl.o.W
					needL := minInt(sl.layers, availForDual(sl.g))
					var colItems []expandedItem
					if pol.sameModelOnly {
						colItems = sl.g.peekColumnSameCode(needL)
					} else {
						colItems = sl.g.peekColumn(needL)
					}
					if len(colItems) == 0 {
						break
					}
					placedInCol := 0
					for iz, it := range colItems {
						pz := b.minZ + iz*sl.o.H
						if !st.canPlaceAt(it, sl.o, px, py, pz) {
							break
						}
						st.commitPlace(it, sl.o, px, py, pz)
						placedInCol++
					}
					if placedInCol > 0 {
						if pol.sameModelOnly {
							_ = sl.g.takeColumnSameCode(placedInCol)
						} else {
							_ = sl.g.takeColumn(placedInCol)
						}
						if px+sl.o.L > segMaxX {
							segMaxX = px + sl.o.L
						}
					}
				}
			}
		}
		if segMaxX <= rightCurX {
			break
		}
		rightCurX = segMaxX
	}

	// 4. 在箱门端（紧接左右车道前沿 max(leftCurX, rightCurX)）依次放入预留的整宽规则大块（支持单向与 0°/90° 混向超块）
	fwCurX := maxInt(leftCurX, rightCurX)
	for _, blk := range reservedBlocks {
		g := groups[blk.groupID]
		if g.totalRem <= 0 || blk.unitDepth <= 0 || fwCurX+blk.unitDepth > b.maxX {
			continue
		}
		maxRepsFit := (b.maxX - fwCurX) / blk.unitDepth
		reps := minInt(blk.reps, maxRepsFit)
		for rep := 0; rep < reps && g.totalRem > 0; rep++ {
			repStartX := fwCurX
			repMaxX := fwCurX
			for _, ln := range blk.lanes {
				for ix := 0; ix < ln.rows && g.totalRem > 0; ix++ {
					px := repStartX + ix*ln.orient.L
					if px+ln.orient.L > b.maxX {
						break
					}
					for iy := 0; iy < ln.cols && g.totalRem > 0; iy++ {
						py := b.minY + ln.startY + iy*ln.orient.W
						if py+ln.orient.W > b.maxY {
							break
						}
						needL := minInt(blk.layers, g.totalRem)
						var colItems []expandedItem
						if pol.sameModelOnly {
							colItems = g.peekColumnSameCode(needL)
						} else {
							colItems = g.peekColumn(needL)
						}
						if len(colItems) == 0 {
							break
						}
						placedInCol := 0
						for iz, it := range colItems {
							pz := b.minZ + iz*ln.orient.H
							if !st.canPlaceAt(it, ln.orient, px, py, pz) {
								break
							}
							st.commitPlace(it, ln.orient, px, py, pz)
							placedInCol++
						}
						if placedInCol > 0 {
							if pol.sameModelOnly {
								_ = g.takeColumnSameCode(placedInCol)
							} else {
								_ = g.takeColumn(placedInCol)
							}
							if px+ln.orient.L > repMaxX {
								repMaxX = px + ln.orient.L
							}
						}
					}
				}
			}
			if repMaxX <= fwCurX {
				break
			}
			fwCurX = repMaxX
		}
	}

	// 5. 平整顶面封顶（针对 2 层短柱未满高顶面，如 2585mm 门高模式下在 2 层 6 号顶面放 4 件 5 号）
	if !pol.sameModelOnly {
		for round := 0; round < 3; round++ {
			if fillFlatTopDecks(st, groups, minItemH, 0, !pol.preferCount) == 0 {
				break
			}
		}
	}

	// 6. 剩余空间 3D EP/EMS 自由回填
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
		if pol.preferCount {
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
	}

	// 7. 顶层局部「以小换大」替换（docs/08 §6.10：如第 3 层用 4 件未装小件替换 2 件顶层大件，净增装入件数）
	if pol.enableTopSwap && !pol.sameModelOnly && len(unplaced) > 0 {
		st, unplaced = tryTopLayerSmallForLargeSwap(c, r, st, unplaced, minDim)
	}

	return finalizeSingleBoxOutput(c, r, st, unplaced, rejects, maxItemsPerStep), true
}

// tryTopLayerSmallForLargeSwap 通用顶层局部替换（docs/08 §6.10）：
// 寻找上方无压货且同高程共面相连的顶层大件条带，若移除 k 件（k=1..3）后可在其平整下方顶面上
// 合法装入 m > k 件未装中小件（严格校验 E01–E12），则提交替换以提升装入件数与订单齐套度。
func tryTopLayerSmallForLargeSwap(
	c model.ContainerType,
	r model.RuleConfig,
	st *decodeState,
	unplaced []expandedItem,
	minDim int,
) (*decodeState, []expandedItem) {
	if len(unplaced) < 2 || len(st.idx.boxes) == 0 {
		return st, unplaced
	}

	// 将未装件按几何尺寸与编码分桶，优先尝试底面积较小的未装中小件
	byCode := make(map[string][]expandedItem)
	codeList := make([]string, 0, 8)
	for _, it := range unplaced {
		if _, ok := byCode[it.Code]; !ok {
			codeList = append(codeList, it.Code)
		}
		byCode[it.Code] = append(byCode[it.Code], it)
	}
	sort.SliceStable(codeList, func(i, j int) bool {
		a, b := byCode[codeList[i]][0], byCode[codeList[j]][0]
		fa := int64(a.OrigL) * int64(a.OrigW)
		fb := int64(b.OrigL) * int64(b.OrigW)
		if fa != fb {
			return fa < fb
		}
		return a.Code < b.Code
	})

	curState := st
	curUnplaced := unplaced

	for round := 0; round < 3; round++ {
		improved := false

		// 找出所有顶层叶节点（上方没有任何盒子接触，且 z > 0，非 MUST）
		boxes := curState.idx.boxes
		isLeaf := make([]bool, len(boxes))
		for i := range boxes {
			b := &boxes[i]
			if b.z <= curState.bounds.minZ || b.item.Priority == model.PriorityMust {
				continue
			}
			covered := false
			topZ := b.z + b.h
			for j := range boxes {
				if i == j {
					continue
				}
				u := &boxes[j]
				if u.z >= topZ-curState.rules.ToleranceMm &&
					u.x < b.x+b.l && u.x+u.l > b.x &&
					u.y < b.y+b.w && u.y+u.w > b.y {
					covered = true
					break
				}
			}
			isLeaf[i] = !covered
		}

		// 按 (z, y, w) 将共面且沿 X 连续的顶层叶节点分组
		type stripKey struct {
			z, y, w int
		}
		strips := make(map[stripKey][]int)
		for i, ok := range isLeaf {
			if !ok {
				continue
			}
			k := stripKey{z: boxes[i].z, y: boxes[i].y, w: boxes[i].w}
			strips[k] = append(strips[k], i)
		}

		for sk, idxs := range strips {
			if improved {
				break
			}
			sort.Slice(idxs, func(i, j int) bool { return boxes[idxs[i]].x < boxes[idxs[j]].x })

			// 检查从条带任意位置取 k=1..3 个相邻大件，能否换入更多未装中小件
			for startPos := 0; startPos < len(idxs) && !improved; startPos++ {
				for k := 1; k <= 3 && startPos+k <= len(idxs) && !improved; k++ {
					// 验证这 k 个盒子沿 X 紧密相连
					contiguous := true
					for m := 1; m < k; m++ {
						prev := boxes[idxs[startPos+m-1]]
						cur := boxes[idxs[startPos+m]]
						if prev.x+prev.l != cur.x {
							contiguous = false
							break
						}
					}
					if !contiguous {
						continue
					}
					zoneX1 := boxes[idxs[startPos]].x
					zoneX2 := boxes[idxs[startPos+k-1]].x + boxes[idxs[startPos+k-1]].l
					zoneY1 := sk.y
					zoneY2 := sk.y + sk.w
					zoneL := zoneX2 - zoneX1
					zoneW := zoneY2 - zoneY1
					remH := curState.bounds.maxZ - sk.z

					// 在未装中小件里寻找能在这块平整区域上放入 > k 件的候选
					for _, code := range codeList {
						remList := make([]expandedItem, 0)
						for _, u := range curUnplaced {
							if u.Code == code {
								remList = append(remList, u)
							}
						}
						if len(remList) <= k {
							continue
						}
						sample := remList[0]
						var bestOrient *orientCandidate
						bestNX, bestNY := 0, 0
						for _, o := range sample.Orientations {
							if o.H > remH || o.L > zoneL || o.W > zoneW {
								continue
							}
							nx := zoneL / o.L
							ny := zoneW / o.W
							canFit := minInt(nx*ny, len(remList))
							if canFit > k && canFit > bestNX*bestNY {
								oc := o
								bestOrient = &oc
								bestNX, bestNY = nx, ny
							}
						}
						if bestOrient == nil {
							continue
						}

						// 事务性重建 decodeState：先放所有下层支撑与更深处盒子 -> 放入新替换中小件 -> 再放靠箱门侧剩余盒子，
						// 确保靠箱底侧的局部 2 换 4 替换不会被前侧同层盒子误触发 E08 阻挡。
						removeSet := make(map[int]bool, k)
						removedItems := make([]expandedItem, 0, k)
						for m := 0; m < k; m++ {
							idx := idxs[startPos+m]
							removeSet[idx] = true
							removedItems = append(removedItems, boxes[idx].item)
						}

						beforeBoxes := make([]placedBox, 0, len(boxes))
						afterBoxes := make([]placedBox, 0, len(boxes)/4)
						for i := range boxes {
							if removeSet[i] {
								continue
							}
							b := boxes[i]
							// 与替换区域在 Y 方向有重叠、处于同层或更高层、且更靠近箱门(x >= zoneX2)的盒子延后装入
							if b.z+b.h > sk.z && b.x >= zoneX2 && b.y < zoneY2 && b.y+b.w > zoneY1 {
								afterBoxes = append(afterBoxes, b)
							} else {
								beforeBoxes = append(beforeBoxes, b)
							}
						}
						sortBoxesForReplay := func(list []placedBox) {
							sort.SliceStable(list, func(i, j int) bool {
								if list[i].x != list[j].x {
									return list[i].x < list[j].x
								}
								if list[i].z != list[j].z {
									return list[i].z < list[j].z
								}
								return list[i].y < list[j].y
							})
						}
						sortBoxesForReplay(beforeBoxes)
						sortBoxesForReplay(afterBoxes)

						trial := newDecodeState(c, r, len(boxes)+bestNX*bestNY, minDim)
						rebuildOK := true
						for _, b := range beforeBoxes {
							cand := orientCandidate{Orient: b.orient, L: b.l, W: b.w, H: b.h}
							if !trial.canPlaceAt(b.item, cand, b.x, b.y, b.z) {
								rebuildOK = false
								break
							}
							trial.commitPlace(b.item, cand, b.x, b.y, b.z)
						}
						if !rebuildOK {
							continue
						}

						placedNew := 0
						usedUIDs := make(map[string]bool, bestNX*bestNY)
						for ix := 0; ix < bestNX && placedNew < len(remList); ix++ {
							px := zoneX1 + ix*bestOrient.L
							for iy := 0; iy < bestNY && placedNew < len(remList); iy++ {
								py := zoneY1 + iy*bestOrient.W
								it := remList[placedNew]
								if trial.canPlaceAt(it, *bestOrient, px, py, sk.z) {
									trial.commitPlace(it, *bestOrient, px, py, sk.z)
									usedUIDs[model.FormatItemUID(it.Code, it.ItemNo)] = true
									placedNew++
								}
							}
						}

						if placedNew > k {
							// 继续放回靠近箱门侧的剩余盒子，校验全部 E01–E12 可达与支撑
							for _, b := range afterBoxes {
								cand := orientCandidate{Orient: b.orient, L: b.l, W: b.w, H: b.h}
								if !trial.canPlaceAt(b.item, cand, b.x, b.y, b.z) {
									rebuildOK = false
									break
								}
								trial.commitPlace(b.item, cand, b.x, b.y, b.z)
							}
							if !rebuildOK {
								continue
							}
							// 净增装入件数，正式接受替换！
							nextUnplaced := make([]expandedItem, 0, len(curUnplaced)-placedNew+k)
							for _, u := range curUnplaced {
								if !usedUIDs[model.FormatItemUID(u.Code, u.ItemNo)] {
									nextUnplaced = append(nextUnplaced, u)
								}
							}
							nextUnplaced = append(nextUnplaced, removedItems...)
							curState = trial
							curUnplaced = nextUnplaced
							improved = true
							break
						}
					}
				}
			}
		}

		if !improved {
			break
		}
	}

	return curState, curUnplaced
}

// decodeDualLaneMultiBox 支持单箱与多箱的双车道+整宽块+顶层以小换大解码器。
func decodeDualLaneMultiBox(
	ctx context.Context,
	c model.ContainerType,
	r model.RuleConfig,
	ordered []expandedItem,
	objective string,
	pol dualLanePolicy,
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
		out, ok := decodeDualLaneSingleContainer(ctx, c, r, remaining, objective, pol, maxItemsPerStep)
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
