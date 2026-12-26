package solver

import (
	"context"
	"errors"
	"fmt"
	"math/rand"
	"sort"
	"strings"
	"sync"
	"time"

	"container-packing/internal/model"
	"container-packing/internal/validator"
)

type individual struct {
	keys      []float64 // 前 n 个为排序键，后 n 个为朝向键
	cand      multiBoxCandidate
	evaluated bool
}

// adaptiveConfig 根据 §30 自适应调度生成的本次求解运行配置。
type adaptiveConfig struct {
	popSize           int
	maxGen            int
	stagnationLimit   int
	enableLocalSearch bool
}

func selectAdaptiveConfig(n int, skuCount int, params model.SolveParams) adaptiveConfig {
	popSize := params.PopulationSize
	maxGen := params.MaxGenerations
	enableLS := true

	switch {
	case n <= 30:
		if popSize <= 0 {
			popSize = 24
		}
		if maxGen <= 0 {
			maxGen = 50
		}
	case n <= 200:
		if popSize <= 0 {
			popSize = 24
		}
		if maxGen <= 0 {
			maxGen = 60
		}
	case n <= 1000:
		if popSize <= 0 {
			popSize = 16
		}
		if maxGen <= 0 {
			maxGen = 35
		}
	default:
		if popSize <= 0 {
			popSize = 10
		}
		if maxGen <= 0 {
			maxGen = 15
		}
		if n > 5000 && skuCount <= 20 {
			enableLS = false
		}
	}

	return adaptiveConfig{
		popSize:           popSize,
		maxGen:            maxGen,
		stagnationLimit:   12,
		enableLocalSearch: enableLS,
	}
}

// Solve 是 v2.4 智能装箱算法求解器统一入口：
// 组合输入预处理 + S01-S08 多策略贪心 + EP/EMS 混合候选空间 + 事务型同类成块 +
// BRKGA 进化搜索 + 局部搜索/空间回填/MUST 保护 + 多箱重平衡/末箱消除 + 依赖图拓扑排序 + 独立校验门禁。
func Solve(ctx context.Context, req SolveRequest) (*SolveResult, error) {
	startTime := time.Now()

	params := req.Params
	if params.Mode == "" {
		params.Mode = "SINGLE"
	}
	if params.Objective == "" {
		params.Objective = "VOLUME"
	}
	if params.Mode == "SINGLE" || params.MaxContainers < 1 {
		params.MaxContainers = 1
	}
	if params.BudgetMode == "" {
		params.BudgetMode = "TIME"
	}
	if params.TimeBudgetSec <= 0 {
		params.TimeBudgetSec = 10
	}
	if params.MaxItemsPerStep <= 0 {
		params.MaxItemsPerStep = req.Rules.MaxItemsPerStep
		if params.MaxItemsPerStep <= 0 {
			params.MaxItemsPerStep = 12
		}
	}

	if strings.EqualFold(strings.TrimSpace(req.Container.LoadingMode), "TOP") {
		return nil, errors.New("UNSUPPORTED_FEATURE: 当前版本暂不支持顶部吊入(TOP)装载方式")
	}
	if strings.EqualFold(params.Objective, "VALUE") {
		for _, it := range req.Items {
			if it.Quantity > 0 && it.Value == nil && it.ValueMinor == nil {
				return nil, fmt.Errorf("MISSING_ITEM_VALUE: 货物 %s 缺少价值，无法执行价值优先求解", it.Code)
			}
		}
	}

	// 1. 预处理与展开（§9）
	expanded, impossible := preprocessItems(req.Container, req.Rules, req.Items)
	n := len(expanded)
	multiBox := params.Mode == "MULTI" && params.MaxContainers > 1
	baseSeed := parseSeed(params.Seed)

	// 统计不同 SKU 数量与原始属性索引，用于自适应调度与局部搜索还原（§30.6）
	origByCode := make(map[string]expandedItem, 32)
	for _, it := range expanded {
		if _, ok := origByCode[it.Code]; !ok {
			origByCode[it.Code] = it
		}
	}
	cfg := selectAdaptiveConfig(n, len(origByCode), params)

	// 全部必然不可装时直接返回空方案（合法且数量守恒）
	if n == 0 {
		rep, _ := validator.ValidateSolutionSet(req.Container, req.Rules, req.Items, nil, impossible, false, false)
		return buildFinalResult(req, nil, impossible, rep, "COMPLETED", false, 0, 0, time.Since(startTime).Milliseconds()), nil
	}

	// 2. S01–S08 确定性多策略启发式初始解（§20，保证 Anytime 尽快产出高质量合法解）
	strategies := buildHeuristicOrders(expanded, req.Container, params.Objective, baseSeed)
	var bestCand *multiBoxCandidate
	evalCount := 0
	stopReason := "COMPLETED"

	maxEvals := params.MaxEvaluations
	if params.BudgetMode == "EVALUATIONS" && maxEvals <= 0 {
		maxEvals = 100
	}
	deadline := startTime.Add(time.Duration(params.TimeBudgetSec) * time.Second)

	budgetExceeded := func() (bool, string) {
		if ctx.Err() != nil {
			return true, "CANCELED"
		}
		if params.BudgetMode == "EVALUATIONS" {
			if evalCount >= maxEvals {
				return true, "EVALUATION_LIMIT"
			}
			return false, ""
		}
		if time.Now().After(deadline) {
			return true, "TIME_LIMIT"
		}
		return false, ""
	}

	emitProgress := func(gen int, isBest bool) {
		if req.OnProgress == nil || bestCand == nil {
			return
		}
		util := 0.0
		if len(bestCand.plans) > 0 && req.Container.VolumeMm3() > 0 {
			util = float64(bestCand.totalVol) / float64(int64(len(bestCand.plans))*req.Container.VolumeMm3())
		}
		req.OnProgress(ProgressEvent{
			ElapsedMs:       time.Since(startTime).Milliseconds(),
			Generation:      gen,
			Evaluations:     evalCount,
			BestUtilization: util,
			PlacedCount:     bestCand.metrics.placedCount,
			Containers:      len(bestCand.plans),
			IsNewBest:       isBest,
		})
	}

	var bestCount *multiBoxCandidate
	var bestBalanced *multiBoxCandidate
	var bestSameModel *multiBoxCandidate

	// 追踪四类备选方案桶（最终自动去重）：
	// - bestCand (MAX_UTIL)：允许混摞，追求单箱/整单最高体积利用率（或最高货值）
	// - bestCount (MAX_COUNT)：件数优先，追求单箱/整单装入最多件数
	// - bestBalanced (BALANCED)：同型号垂直堆叠为主（>=85% 同型号接触率）+ 局部顶面混填
	// - bestSameModel (SAME_MODEL)：严格同型号垂直堆叠（100% 同型号接触率）
	recordCandidate := func(cand multiBoxCandidate, gen int, allowBalanced, allowSameModel bool) {
		if !cand.metrics.valid {
			return
		}
		if bestCand == nil || isBetterSolution(cand.metrics, bestCand.metrics, params.Objective, multiBox) {
			cCopy := cand
			bestCand = &cCopy
			emitProgress(gen, true)
		}
		if bestCount == nil || isBetterCountSolution(cand.metrics, bestCount.metrics, multiBox) {
			cCopy := cand
			bestCount = &cCopy
		}
		if allowBalanced && (cand.metrics.sameModelStackRate >= 0.85 || !hasVerticalStackContact(cand.plans, req.Rules.ToleranceMm)) {
			if bestBalanced == nil || isBetterSolution(cand.metrics, bestBalanced.metrics, params.Objective, multiBox) {
				cCopy := cand
				bestBalanced = &cCopy
			}
		}
		if allowSameModel && (cand.metrics.sameModelStackRate >= 0.999 || !hasVerticalStackContact(cand.plans, req.Rules.ToleranceMm)) {
			if bestSameModel == nil || isBetterSolution(cand.metrics, bestSameModel.metrics, params.Objective, multiBox) {
				cCopy := cand
				bestSameModel = &cCopy
			}
		}
	}

	// 2A. 2D 天际线多车道垂直货柱 + 整宽组合 + 平整顶面封顶（docs/08 §6.6–6.10 HYBRID 策略，与 S01-S08 并列择优）
	heuristicRank := make([]individual, 0, len(strategies)+16)
	multiSKU := len(origByCode) >= 2
	if params.BlockBuild {
		bounds := computeEffectiveBounds(req.Container, req.Rules)
		refGroups, _ := buildGeometryGroups(strategies[0], bounds, params.Objective)
		skyBudget := 28
		if params.BudgetMode == "EVALUATIONS" {
			skyBudget = maxInt(6, minInt(28, maxEvals/2))
		}
		skyPolicies := buildSkylinePolicies(refGroups, bounds, params.Objective, baseSeed, skyBudget)
		for _, pol := range skyPolicies {
			if exceeded, reason := budgetExceeded(); exceeded {
				stopReason = reason
				break
			}
			cand, ok := decodeSkylineColumnMultiBox(ctx, req.Container, req.Rules, strategies[0], params.Objective, pol, params.MaxContainers, params.MaxItemsPerStep)
			if !ok {
				stopReason = "CANCELED"
				break
			}
			evalCount++
			recordCandidate(cand, 0, true, false)
			if len(bestCand.unplaced) == 0 && len(bestCand.plans) == 1 && !multiSKU {
				stopReason = "COMPLETED"
				break
			}
		}

		// 2A-2. 多 SKU 订单同时生成「同型号堆叠优先（SAME_MODEL）」候选方案（严禁跨型号垂直混摞）
		if multiSKU && ctx.Err() == nil {
			sameBudget := 10
			if params.BudgetMode == "EVALUATIONS" {
				sameBudget = minInt(8, maxInt(6, maxEvals/3))
			}
			samePolicies := buildSameModelSkylinePolicies(refGroups, bounds, params.Objective, baseSeed, sameBudget)
			for _, pol := range samePolicies {
				if ctx.Err() != nil {
					stopReason = "CANCELED"
					break
				}
				if params.BudgetMode == "TIME" && time.Now().After(deadline) {
					break
				}
				cand, ok := decodeSkylineColumnMultiBox(ctx, req.Container, req.Rules, strategies[0], params.Objective, pol, params.MaxContainers, params.MaxItemsPerStep)
				if !ok {
					stopReason = "CANCELED"
					break
				}
				evalCount++
				recordCandidate(cand, 0, true, true)
			}
		}

		// 2A-3. 双车道（左贴左壁 + 右贴右壁）+ 箱门端整宽规则大块 + 顶层以小换大候选（贴近工业现场规整高件数排布）
		if multiSKU && ctx.Err() == nil {
			dualPolicies := buildDualLanePolicies(refGroups, bounds)
			for _, dpol := range dualPolicies {
				if ctx.Err() != nil {
					stopReason = "CANCELED"
					break
				}
				if params.BudgetMode == "TIME" && time.Now().After(deadline) {
					break
				}
				cand, ok := decodeDualLaneMultiBox(ctx, req.Container, req.Rules, strategies[0], params.Objective, dpol, params.MaxContainers, params.MaxItemsPerStep)
				if !ok {
					stopReason = "CANCELED"
					break
				}
				evalCount++
				recordCandidate(cand, 0, true, dpol.sameModelOnly)
			}
		}

		// 2A-4. 主动降层复合混叠货柱（kA+kB，如 2×710+2×570=2560mm<=2585mm，在严格门高约束下同样可显著提升装入量）
		if multiSKU && ctx.Err() == nil && (bestCand == nil || len(bestCand.unplaced) > 0) {
			compPairs := findCompositePairs(refGroups, bounds, req.Rules)
			for _, cp := range compPairs {
				for _, extraR := range []int{0, 1, 2} {
					if ctx.Err() != nil {
						stopReason = "CANCELED"
						break
					}
					if params.BudgetMode == "TIME" && time.Now().After(deadline) {
						break
					}
					cand, ok := decodeCompositeStackMultiBox(ctx, req.Container, req.Rules, strategies[0], params.Objective, cp, extraR, false, params.MaxContainers, params.MaxItemsPerStep)
					if !ok {
						stopReason = "CANCELED"
						break
					}
					evalCount++
					recordCandidate(cand, 0, true, false)
					if bestCand != nil && len(bestCand.unplaced) == 0 && len(bestCand.plans) == 1 {
						break
					}
				}
				if bestCand != nil && len(bestCand.unplaced) == 0 && len(bestCand.plans) == 1 {
					break
				}
			}
		}

		// 补充整宽组合直推候选（作为对照策略）
		if bestCand == nil || !(len(bestCand.unplaced) == 0 && len(bestCand.plans) == 1) {
			hybridProfiles := []PatternProfile{ProfileWidthBalanced, ProfileSingleModel, ProfileDepthFlush}
			for _, prof := range hybridProfiles {
				if exceeded, reason := budgetExceeded(); exceeded {
					stopReason = reason
					break
				}
				cand, ok := decodeHybridMultiBox(ctx, req.Container, req.Rules, strategies[0], params.Objective, prof, params.MaxContainers, params.MaxItemsPerStep)
				if !ok {
					stopReason = "CANCELED"
					break
				}
				evalCount++
				recordCandidate(cand, 0, true, false)
				if len(bestCand.unplaced) == 0 && len(bestCand.plans) == 1 {
					stopReason = "COMPLETED"
					break
				}
			}
		}
	}

	// 2B. 评估 S01-S08 启发式策略（若 2A 尚未单箱全部装完，继续探索）
	if bestCand == nil || !(len(bestCand.unplaced) == 0 && len(bestCand.plans) == 1) {
		for idx, ord := range strategies {
			if exceeded, reason := budgetExceeded(); exceeded {
				stopReason = reason
				break
			}
			// 对 S01/S02 同时允许低经验权重自由混摞，帮助单箱极限利用率探索
			opts := decodeOptions{}
			if multiSKU && idx == 0 {
				opts.expScoreWeight = 0.04
			}
			cand, ok := decodeMultiBoxWithOpts(ctx, req.Container, req.Rules, ord, nil, params.MaxContainers, params.BlockBuild, params.MaxItemsPerStep, opts)
			if !ok {
				stopReason = "CANCELED"
				break
			}
			evalCount++
			heuristicRank = append(heuristicRank, individual{
				keys:      encodeOrderToKeys(expanded, ord),
				cand:      cand,
				evaluated: true,
			})
			recordCandidate(cand, 0, true, false)
			if len(bestCand.unplaced) == 0 && len(bestCand.plans) == 1 {
				stopReason = "COMPLETED"
				break
			}
		}
	}

	// 2C. 若为多 SKU 且尚未找到 SAME_MODEL 候选（例如关闭了 BlockBuild），补跑一次同型号单件/同类解码
	if multiSKU && bestSameModel == nil && ctx.Err() == nil && len(strategies) > 0 {
		sameIdx := 0
		if len(strategies) > 3 {
			sameIdx = 3 // S04 同类优先
		}
		cand, ok := decodeMultiBoxWithOpts(
			ctx, req.Container, req.Rules, strategies[sameIdx], nil,
			params.MaxContainers, params.BlockBuild, params.MaxItemsPerStep,
			decodeOptions{sameModelVerticalOnly: true, expScoreWeight: 0.55},
		)
		if ok {
			evalCount++
			recordCandidate(cand, 0, true, true)
		}
	}

	// 3. BRKGA 遗传算法进化搜索（§23：融合启发式种子个体 + 随机个体）
	genDone := 0
	if bestCand != nil && !(len(bestCand.unplaced) == 0 && len(bestCand.plans) == 1) {
		if exceeded, reason := budgetExceeded(); !exceeded {
			popSize := cfg.popSize
			eliteCount := popSize / 5
			if eliteCount < 2 {
				eliteCount = 2
			}
			mutantCount := popSize / 6
			if mutantCount < 2 {
				mutantCount = 2
			}

			// 初始化确定性种群：注入前几个启发式解编码（§20.10）+ 确定性随机个体
			pop := make([]individual, popSize)
			seedInject := minInt(len(heuristicRank), eliteCount)
			sort.SliceStable(heuristicRank, func(i, j int) bool {
				return isBetterSolution(heuristicRank[i].cand.metrics, heuristicRank[j].cand.metrics, params.Objective, multiBox)
			})
			for i := 0; i < seedInject; i++ {
				pop[i] = heuristicRank[i]
			}
			for i := seedInject; i < popSize; i++ {
				rng := rand.New(rand.NewSource(deriveSeed(baseSeed, 0, i)))
				pop[i] = randomIndividual(rng, n)
			}

			stagnation := 0
			for gen := 1; gen <= cfg.maxGen; gen++ {
				if exceeded, reason := budgetExceeded(); exceeded {
					stopReason = reason
					break
				}
				genDone = gen

				// 计算本代待评估个体数（已评估的精英直接复用）
				pendingIdx := make([]int, 0, popSize)
				for i := 0; i < popSize; i++ {
					if !pop[i].evaluated {
						pendingIdx = append(pendingIdx, i)
					}
				}
				if params.BudgetMode == "EVALUATIONS" {
					rem := maxEvals - evalCount
					if rem <= 0 {
						stopReason = "EVALUATION_LIMIT"
						break
					}
					if len(pendingIdx) > rem {
						pendingIdx = pendingIdx[:rem]
					}
				}

				var wg sync.WaitGroup
				for _, idx := range pendingIdx {
					wg.Add(1)
					go func(i int) {
						defer wg.Done()
						if req.WorkerSemaphore != nil {
							select {
							case req.WorkerSemaphore <- struct{}{}:
								defer func() { <-req.WorkerSemaphore }()
							case <-ctx.Done():
								return
							}
						}
						ord, opref := decodeChromosome(expanded, pop[i].keys)
						cand, ok := decodeMultiBox(ctx, req.Container, req.Rules, ord, opref, params.MaxContainers, params.BlockBuild, params.MaxItemsPerStep)
						if ok {
							pop[i].cand = cand
							pop[i].evaluated = true
						}
					}(idx)
				}
				wg.Wait()

				if ctx.Err() != nil {
					stopReason = "CANCELED"
					break
				}

				improved := false
				for _, idx := range pendingIdx {
					if !pop[idx].evaluated {
						continue
					}
					evalCount++
					if isBetterSolution(pop[idx].cand.metrics, bestCand.metrics, params.Objective, multiBox) {
						cCopy := pop[idx].cand
						bestCand = &cCopy
						improved = true
					}
				}
				if improved {
					stagnation = 0
					emitProgress(gen, true)
				} else {
					stagnation++
					if gen%2 == 0 {
						emitProgress(gen, false)
					}
				}

				if len(bestCand.unplaced) == 0 && len(bestCand.plans) == 1 {
					stopReason = "COMPLETED"
					break
				}
				if stagnation >= cfg.stagnationLimit {
					stopReason = "STAGNATION"
					break
				}

				// 排序并生成下一代（精英保留 + 0.7 偏置交叉 + 随机变异）
				sort.SliceStable(pop, func(i, j int) bool {
					if !pop[i].evaluated {
						return false
					}
					if !pop[j].evaluated {
						return true
					}
					return isBetterSolution(pop[i].cand.metrics, pop[j].cand.metrics, params.Objective, multiBox)
				})

				nextPop := make([]individual, popSize)
				for i := 0; i < eliteCount && i < popSize; i++ {
					nextPop[i] = pop[i]
				}
				for i := eliteCount; i < popSize-mutantCount; i++ {
					rng := rand.New(rand.NewSource(deriveSeed(baseSeed, gen, i)))
					eIdx := rng.Intn(eliteCount)
					neIdx := eliteCount + rng.Intn(maxInt(1, popSize-eliteCount))
					if neIdx >= popSize {
						neIdx = popSize - 1
					}
					nextPop[i] = crossoverIndividual(rng, pop[eIdx], pop[neIdx], 0.7)
				}
				for i := popSize - mutantCount; i < popSize; i++ {
					rng := rand.New(rand.NewSource(deriveSeed(baseSeed, gen, i)))
					nextPop[i] = randomIndividual(rng, n)
				}
				pop = nextPop
			}
		} else {
			stopReason = reason
		}
	}

	if bestCand == nil {
		if ctx.Err() != nil {
			return nil, context.Canceled
		}
		return nil, errors.New("未生成任何合法装箱候选方案")
	}

	// 4. 局部搜索、剩余空间回填与 MUST 替换优化（§24 & §28.4）
	if cfg.enableLocalSearch && ctx.Err() == nil && len(bestCand.unplaced) > 0 {
		lsImproved := improveCandidateLocalSearch(ctx, req.Container, req.Rules, *bestCand, origByCode, params.Objective, params.MaxItemsPerStep, multiBox)
		if isBetterSolution(lsImproved.metrics, bestCand.metrics, params.Objective, multiBox) {
			bestCand = &lsImproved
			emitProgress(genDone, true)
		}
	}

	// 5. 独立 Validator 最终门禁校验（§35 / D23：主方案及所有备选方案均须独立通过校验，非法候选不得输出）
	partial := stopReason == "CANCELED" || (stopReason == "TIME_LIMIT" && len(bestCand.unplaced) > 0)

	validateAndBuildAltWithRules := func(
		code, label string,
		cand *multiBoxCandidate,
		evalRules model.RuleConfig,
		evalImpossible []model.UnplacedItem,
		relaxed bool,
	) (*AlternativeSolution, error) {
		if cand == nil {
			return nil, nil
		}
		cloned := cloneMultiBoxCandidate(*cand)
		for i := range cloned.plans {
			cloned.plans[i].Rules = evalRules
		}
		unplacedList := buildUnplacedSummary(evalImpossible, cloned.unplaced, cloned.rejections, params.MaxContainers, len(cloned.plans), stopReason)
		setReport, planReports := validator.ValidateSolutionSet(
			req.Container, evalRules, req.Items, cloned.plans, unplacedList, partial, false,
		)
		if !setReport.Valid {
			return nil, fmt.Errorf("求解结果未通过独立校验门禁（%d 个错误）", setReport.ErrorCount)
		}
		for i := range cloned.plans {
			if planReports[i].Summary != nil {
				cloned.plans[i].Summary = *planReports[i].Summary
			}
			cloned.plans[i].Issues = planReports[i].Issues
		}
		var totalPlaced, totalUnplaced, mustUnplaced int
		var totalVol, totalWtG, totalValM int64
		for _, pl := range cloned.plans {
			totalPlaced += len(pl.Placements)
			for _, p := range pl.Placements {
				totalVol += int64(p.L) * int64(p.W) * int64(p.H)
				if p.WeightG != nil {
					totalWtG += *p.WeightG
				}
				if p.ValueMinor != nil {
					totalValM += *p.ValueMinor
				}
			}
		}
		for _, u := range unplacedList {
			totalUnplaced += u.Quantity
			if u.Priority == model.PriorityMust {
				mustUnplaced += u.Quantity
			}
		}
		totalUtil := 0.0
		if len(cloned.plans) > 0 && req.Container.VolumeMm3() > 0 {
			totalUtil = float64(totalVol) / float64(int64(len(cloned.plans))*req.Container.VolumeMm3())
		}
		var rulesCopy *model.RuleConfig
		if relaxed {
			rc := evalRules
			rulesCopy = &rc
		}
		return &AlternativeSolution{
			StrategyCode:       code,
			StrategyLabel:      label,
			Relaxed:            relaxed,
			Rules:              rulesCopy,
			SameModelStackRate: cloned.metrics.sameModelStackRate,
			HasVerticalStack:   hasVerticalStackContact(cloned.plans, evalRules.ToleranceMm),
			Plans:              cloned.plans,
			Unplaced:           unplacedList,
			Report:             setReport,
			TotalPlaced:        totalPlaced,
			TotalUnplaced:      totalUnplaced,
			MustUnplaced:       mustUnplaced,
			TotalUtil:          totalUtil,
			TotalWeightG:       totalWtG,
			TotalValueMinor:    totalValM,
		}, nil
	}
	validateAndBuildAlt := func(code, label string, cand *multiBoxCandidate) (*AlternativeSolution, error) {
		return validateAndBuildAltWithRules(code, label, cand, req.Rules, impossible, req.Rules.RelaxedLayout)
	}

	primaryAlt, err := validateAndBuildAlt("MAX_UTIL", "极限利用率（允许混摞）", bestCand)
	if err != nil {
		return nil, err
	}
	if primaryAlt.HasVerticalStack && primaryAlt.SameModelStackRate >= 0.995 {
		primaryAlt.StrategyLabel = "最高利用率（全同型号堆叠）"
	} else if !primaryAlt.HasVerticalStack {
		primaryAlt.StrategyLabel = "最高利用率"
	}

	alternatives := []AlternativeSolution{*primaryAlt}
	isEquivalentAlt := func(a, b AlternativeSolution) bool {
		if len(a.Plans) != len(b.Plans) || a.TotalPlaced != b.TotalPlaced {
			return false
		}
		if absFloat(a.TotalUtil-b.TotalUtil) > 1e-4 {
			return false
		}
		if a.HasVerticalStack != b.HasVerticalStack {
			return false
		}
		return absFloat(a.SameModelStackRate-b.SameModelStackRate) < 0.02
	}
	tryAppendAlt := func(code, label string, cand *multiBoxCandidate) {
		if cand == nil {
			return
		}
		alt, altErr := validateAndBuildAlt(code, label, cand)
		if altErr != nil || alt == nil {
			return
		}
		for _, exist := range alternatives {
			if isEquivalentAlt(exist, *alt) {
				return
			}
		}
		alternatives = append(alternatives, *alt)
	}

	if multiSKU {
		tryAppendAlt("SAME_MODEL", "同型号堆叠优先（规整好装）", bestSameModel)
		tryAppendAlt("BALANCED", "平衡推荐（同型号为主）", bestBalanced)
		if bestCount != nil && bestCount.metrics.placedCount > primaryAlt.TotalPlaced {
			tryAppendAlt("MAX_COUNT", "件数优先（最多装入）", bestCount)
		}
	}

	// 追加「自由极限参考（不限顺序/忽略门高/允许跨列搭接>=30%）」备选方案（同时评估体积最优与件数优先）：
	// 仅当存在未装货物或多箱仍有压箱/提升空间，且自由参考方案确实比主方案装得更多或利用率高 >= 0.5% 时输出。
	if !req.Rules.RelaxedLayout && ctx.Err() == nil && (primaryAlt.TotalUnplaced > 0 || (multiBox && len(primaryAlt.Plans) > 1)) {
		freeBudget := 1600 * time.Millisecond
		if params.BudgetMode == "TIME" {
			rem := time.Until(deadline)
			if rem > 500*time.Millisecond && rem < freeBudget {
				freeBudget = rem
			} else if rem <= 500*time.Millisecond {
				freeBudget = 500 * time.Millisecond
			}
		}
		freeVolCand, freeCntCand, relaxedRules, freeImpossible := solveFreeLayoutCandidate(ctx, req, baseSeed, freeBudget)
		var addedFreeVol *AlternativeSolution
		if freeVolCand != nil {
			freeAlt, freeErr := validateAndBuildAltWithRules(
				"FREE_LAYOUT",
				"自由极限参考（不限顺序/忽略门高）",
				freeVolCand,
				relaxedRules,
				freeImpossible,
				true,
			)
			if freeErr == nil && freeAlt != nil {
				betterCount := freeAlt.TotalPlaced > primaryAlt.TotalPlaced
				betterUtil := freeAlt.TotalUtil > primaryAlt.TotalUtil+0.005
				fewerBoxes := multiBox && freeAlt.TotalPlaced >= primaryAlt.TotalPlaced && len(freeAlt.Plans) < len(primaryAlt.Plans)
				if betterCount || betterUtil || fewerBoxes {
					alternatives = append(alternatives, *freeAlt)
					addedFreeVol = freeAlt
				}
			}
		}
		if freeCntCand != nil {
			freeCntAlt, freeErr := validateAndBuildAltWithRules(
				"FREE_LAYOUT_COUNT",
				"自由极限参考（件数优先）",
				freeCntCand,
				relaxedRules,
				freeImpossible,
				true,
			)
			if freeErr == nil && freeCntAlt != nil {
				bestStrictCnt := primaryAlt.TotalPlaced
				for _, exist := range alternatives {
					if !exist.Relaxed && exist.TotalPlaced > bestStrictCnt {
						bestStrictCnt = exist.TotalPlaced
					}
				}
				moreThanVol := addedFreeVol == nil || freeCntAlt.TotalPlaced > addedFreeVol.TotalPlaced
				moreThanStrict := freeCntAlt.TotalPlaced > bestStrictCnt
				if moreThanVol && moreThanStrict {
					alternatives = append(alternatives, *freeCntAlt)
				}
			}
		}
	}

	finalRes := buildFinalResult(req, primaryAlt.Plans, primaryAlt.Unplaced, primaryAlt.Report, stopReason, partial, genDone, evalCount, time.Since(startTime).Milliseconds())
	finalRes.Alternatives = alternatives
	return finalRes, nil
}

func hasVerticalStackContact(plans []model.Plan, tol int) bool {
	if tol < 0 {
		tol = 0
	}
	for _, pl := range plans {
		for _, p := range pl.Placements {
			if p.Z > tol {
				return true
			}
		}
	}
	return false
}

func buildFinalResult(
	req SolveRequest,
	plans []model.Plan,
	unplaced []model.UnplacedItem,
	report model.ValidationReport,
	stopReason string,
	partial bool,
	gens, evals int,
	elapsedMs int64,
) *SolveResult {
	var totalPlaced, totalUnplaced, mustUnplaced int
	var totalVol, totalWtG, totalValM int64
	for _, pl := range plans {
		totalPlaced += len(pl.Placements)
		for _, p := range pl.Placements {
			totalVol += int64(p.L) * int64(p.W) * int64(p.H)
			if p.WeightG != nil {
				totalWtG += *p.WeightG
			}
			if p.ValueMinor != nil {
				totalValM += *p.ValueMinor
			}
		}
	}
	for _, u := range unplaced {
		totalUnplaced += u.Quantity
		if u.Priority == model.PriorityMust {
			mustUnplaced += u.Quantity
		}
	}
	totalUtil := 0.0
	if len(plans) > 0 && req.Container.VolumeMm3() > 0 {
		totalUtil = float64(totalVol) / float64(int64(len(plans))*req.Container.VolumeMm3())
	}

	return &SolveResult{
		Plans:           plans,
		Unplaced:        unplaced,
		Report:          report,
		StopReason:      stopReason,
		PartialResult:   partial,
		Generations:     gens,
		Evaluations:     evals,
		ElapsedMs:       elapsedMs,
		TotalPlaced:     totalPlaced,
		TotalUnplaced:   totalUnplaced,
		MustUnplaced:    mustUnplaced,
		TotalUtil:       totalUtil,
		TotalWeightG:    totalWtG,
		TotalValueMinor: totalValM,
	}
}

func encodeOrderToKeys(base, ord []expandedItem) []float64 {
	n := len(base)
	keys := make([]float64, 2*n)
	posMap := make(map[string]int, n)
	for i, it := range ord {
		posMap[model.FormatItemUID(it.Code, it.ItemNo)] = i
	}
	for i, it := range base {
		pos := posMap[model.FormatItemUID(it.Code, it.ItemNo)]
		keys[i] = float64(pos) / float64(maxInt(1, n))
		keys[n+i] = 0.0
	}
	return keys
}

func deriveSeed(base int64, gen, idx int) int64 {
	u := uint64(base) ^ (uint64(gen+1) * 0x9e3779b97f4a7c15) ^ (uint64(idx+1) * 0xbf58476d1ce4e5b9)
	return int64(u)
}

func randomIndividual(rng *rand.Rand, n int) individual {
	keys := make([]float64, 2*n)
	for i := range keys {
		keys[i] = rng.Float64()
	}
	return individual{keys: keys}
}

func crossoverIndividual(rng *rand.Rand, elite, nonElite individual, eliteBias float64) individual {
	keys := make([]float64, len(elite.keys))
	for i := range keys {
		if rng.Float64() < eliteBias {
			keys[i] = elite.keys[i]
		} else {
			keys[i] = nonElite.keys[i]
		}
	}
	return individual{keys: keys}
}

func decodeChromosome(items []expandedItem, keys []float64) ([]expandedItem, []float64) {
	n := len(items)
	idxs := make([]int, n)
	for i := 0; i < n; i++ {
		idxs[i] = i
	}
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
	sort.SliceStable(idxs, func(i, j int) bool {
		a, b := items[idxs[i]], items[idxs[j]]
		if (a.Priority == model.PriorityMust) != (b.Priority == model.PriorityMust) {
			return a.Priority == model.PriorityMust
		}
		if levelRank(a.LevelTag) != levelRank(b.LevelTag) {
			return levelRank(a.LevelTag) < levelRank(b.LevelTag)
		}
		return keys[idxs[i]] < keys[idxs[j]]
	})

	ord := make([]expandedItem, n)
	opref := make([]float64, n)
	for i, idx := range idxs {
		ord[i] = items[idx]
		opref[i] = keys[n+idx]
	}
	return ord, opref
}
