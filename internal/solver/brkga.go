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

	// 2A. 2D 天际线多车道垂直货柱 + 整宽组合 + 平整顶面封顶（docs/08 §6.6–6.10 HYBRID 策略，与 S01-S08 并列择优）
	heuristicRank := make([]individual, 0, len(strategies)+16)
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
			if bestCand == nil || isBetterSolution(cand.metrics, bestCand.metrics, params.Objective, multiBox) {
				cCopy := cand
				bestCand = &cCopy
				emitProgress(0, true)
			}
			if len(bestCand.unplaced) == 0 && len(bestCand.plans) == 1 {
				stopReason = "COMPLETED"
				break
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
				if bestCand == nil || isBetterSolution(cand.metrics, bestCand.metrics, params.Objective, multiBox) {
					cCopy := cand
					bestCand = &cCopy
					emitProgress(0, true)
				}
				if len(bestCand.unplaced) == 0 && len(bestCand.plans) == 1 {
					stopReason = "COMPLETED"
					break
				}
			}
		}
	}

	// 2B. 评估 S01-S08 启发式策略（若 2A 尚未单箱全部装完，继续探索）
	if bestCand == nil || !(len(bestCand.unplaced) == 0 && len(bestCand.plans) == 1) {
		for _, ord := range strategies {
			if exceeded, reason := budgetExceeded(); exceeded {
				stopReason = reason
				break
			}
			cand, ok := decodeMultiBox(ctx, req.Container, req.Rules, ord, nil, params.MaxContainers, params.BlockBuild, params.MaxItemsPerStep)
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
			if bestCand == nil || isBetterSolution(cand.metrics, bestCand.metrics, params.Objective, multiBox) {
				cCopy := cand
				bestCand = &cCopy
				emitProgress(0, true)
			}
			if len(bestCand.unplaced) == 0 && len(bestCand.plans) == 1 {
				stopReason = "COMPLETED"
				break
			}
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

	// 5. 独立 Validator 最终门禁校验（§35 / D23：非法候选不得输出）
	unplacedList := buildUnplacedSummary(impossible, bestCand.unplaced, bestCand.rejections, params.MaxContainers, len(bestCand.plans), stopReason)
	partial := stopReason == "CANCELED" || (stopReason == "TIME_LIMIT" && len(bestCand.unplaced) > 0)

	setReport, planReports := validator.ValidateSolutionSet(
		req.Container, req.Rules, req.Items, bestCand.plans, unplacedList, partial, false,
	)
	if !setReport.Valid {
		return nil, fmt.Errorf("求解结果未通过独立校验门禁（%d 个错误）", setReport.ErrorCount)
	}

	for i := range bestCand.plans {
		if planReports[i].Summary != nil {
			bestCand.plans[i].Summary = *planReports[i].Summary
		}
		bestCand.plans[i].Issues = planReports[i].Issues
	}

	return buildFinalResult(req, bestCand.plans, unplacedList, setReport, stopReason, partial, genDone, evalCount, time.Since(startTime).Milliseconds()), nil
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
