package solver

import (
	"context"
	"errors"
	"fmt"
	"math/rand"
	"sort"
	"sync"
	"time"

	"container-packing/internal/model"
	"container-packing/internal/validator"
)

type individual struct {
	keys       []float64 // 前 n 个为排序键，后 n 个为朝向键
	cand       multiBoxCandidate
	evaluated  bool
}

// Solve 是 v2.0 求解器统一入口：
// 支持 VOLUME/VALUE 目标、SINGLE/MULTI 模式、TIME/EVALUATIONS 确定性预算模式，
// 并在返回前强制通过独立 Validator 门禁校验（D23）。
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
	popSize := params.PopulationSize
	if popSize <= 0 {
		popSize = 24
	}
	maxGen := params.MaxGenerations
	if maxGen <= 0 {
		maxGen = 60
	}

	// 1. 预处理与展开
	expanded, impossible := preprocessItems(req.Container, req.Rules, req.Items)
	n := len(expanded)
	multiBox := params.Mode == "MULTI" && params.MaxContainers > 1
	baseSeed := parseSeed(params.Seed)

	// 全部必然不可装时直接返回空方案（合法且数量守恒）
	if n == 0 {
		rep, _ := validator.ValidateSolutionSet(req.Container, req.Rules, req.Items, nil, impossible, false, false)
		return buildFinalResult(req, nil, impossible, rep, "OPTIMAL", false, 0, 0, time.Since(startTime).Milliseconds()), nil
	}

	// 2. 确定性多策略启发式初始解（保证即使在极短时间预算下也能产出高质量合法解）
	strategies := buildHeuristicOrders(expanded, params.Objective)
	var bestCand *multiBoxCandidate
	evalCount := 0
	stopReason := "OPTIMAL"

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
				return true, "MAX_EVALUATIONS"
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

	// 先评估确定性启发式策略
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
		if bestCand == nil || isBetterSolution(cand.metrics, bestCand.metrics, params.Objective, multiBox) {
			cCopy := cand
			bestCand = &cCopy
			emitProgress(0, true)
		}
		// 如果已经全部装入且单箱或理论最优箱数，提前收敛
		if len(bestCand.unplaced) == 0 && len(bestCand.plans) == 1 {
			stopReason = "OPTIMAL"
			break
		}
	}

	// 3. BRKGA 进化搜索（仅在未达到全部单箱装满且仍有预算时执行）
	genDone := 0
	if bestCand != nil && !(len(bestCand.unplaced) == 0 && len(bestCand.plans) == 1) {
		if exceeded, reason := budgetExceeded(); !exceeded {
			// 大规模算例缩减种群以控制每代耗时
			if n > 800 && popSize > 12 {
				popSize = 12
			}
			eliteCount := popSize / 5
			if eliteCount < 2 {
				eliteCount = 2
			}
			mutantCount := popSize / 6
			if mutantCount < 2 {
				mutantCount = 2
			}

			// 初始化确定性种群（每个个体由 seed + gen + idx 唯一决定）
			pop := make([]individual, popSize)
			for i := 0; i < popSize; i++ {
				rng := rand.New(rand.NewSource(deriveSeed(baseSeed, 0, i)))
				pop[i] = randomIndividual(rng, n)
			}

			stagnation := 0
			for gen := 1; gen <= maxGen; gen++ {
				if exceeded, reason := budgetExceeded(); exceeded {
					stopReason = reason
					break
				}
				genDone = gen

				// 并行评估本代所有个体（确定性解码，结果按个体下标归并）
				evalThisGen := popSize
				if params.BudgetMode == "EVALUATIONS" && evalCount+evalThisGen > maxEvals {
					evalThisGen = maxEvals - evalCount
				}
				if evalThisGen <= 0 {
					stopReason = "MAX_EVALUATIONS"
					break
				}

				var wg sync.WaitGroup
				for i := 0; i < evalThisGen; i++ {
					if pop[i].evaluated {
						continue
					}
					wg.Add(1)
					go func(idx int) {
						defer wg.Done()
						if req.WorkerSemaphore != nil {
							select {
							case req.WorkerSemaphore <- struct{}{}:
								defer func() { <-req.WorkerSemaphore }()
							case <-ctx.Done():
								return
							}
						}
						ord, opref := decodeChromosome(expanded, pop[idx].keys)
						cand, ok := decodeMultiBox(ctx, req.Container, req.Rules, ord, opref, params.MaxContainers, params.BlockBuild, params.MaxItemsPerStep)
						if ok {
							pop[idx].cand = cand
							pop[idx].evaluated = true
						}
					}(i)
				}
				wg.Wait()

				if ctx.Err() != nil {
					stopReason = "CANCELED"
					break
				}

				improved := false
				for i := 0; i < evalThisGen; i++ {
					if !pop[i].evaluated {
						continue
					}
					evalCount++
					if isBetterSolution(pop[i].cand.metrics, bestCand.metrics, params.Objective, multiBox) {
						cCopy := pop[i].cand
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
					stopReason = "OPTIMAL"
					break
				}
				if stagnation >= 12 {
					stopReason = "STAGNATION"
					break
				}

				// 排序并生成下一代（精英保留 + 偏置交叉 + 变异）
				sort.SliceStable(pop[:evalThisGen], func(i, j int) bool {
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

	// 4. 独立 Validator 最终门禁校验（D23：非法候选不得输出）
	unplacedList := buildUnplacedSummary(impossible, bestCand.unplaced, params.MaxContainers, len(bestCand.plans), stopReason)
	partial := stopReason == "CANCELED" || (stopReason == "TIME_LIMIT" && len(bestCand.unplaced) > 0)

	setReport, planReports := validator.ValidateSolutionSet(
		req.Container, req.Rules, req.Items, bestCand.plans, unplacedList, partial, false,
	)
	if !setReport.Valid {
		return nil, fmt.Errorf("求解结果未通过独立校验门禁（%d 个错误）", setReport.ErrorCount)
	}

	// 填充每个箱的权威校验统计摘要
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

// buildHeuristicOrders 生成 3 组确定性业务启发式初始排序（MUST -> BOTTOM -> ANY -> TOP，按体积/价值/重量排序）。
func buildHeuristicOrders(items []expandedItem, objective string) [][]expandedItem {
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
	prioRank := func(p model.Priority) int {
		if p == model.PriorityMust {
			return 0
		}
		return 1
	}

	makeCopy := func() []expandedItem {
		cp := make([]expandedItem, len(items))
		copy(cp, items)
		return cp
	}

	// 策略1：优先级 -> 层级 -> 体积降序（同种货物聚在一起利于成块）
	s1 := makeCopy()
	sort.SliceStable(s1, func(i, j int) bool {
		a, b := s1[i], s1[j]
		if prioRank(a.Priority) != prioRank(b.Priority) {
			return prioRank(a.Priority) < prioRank(b.Priority)
		}
		if levelRank(a.LevelTag) != levelRank(b.LevelTag) {
			return levelRank(a.LevelTag) < levelRank(b.LevelTag)
		}
		if objective == "VALUE" {
			va, vb := int64(0), int64(0)
			if a.ValueMinor != nil {
				va = *a.ValueMinor
			}
			if b.ValueMinor != nil {
				vb = *b.ValueMinor
			}
			if va != vb {
				return va > vb
			}
		}
		volA := int64(a.OrigL) * int64(a.OrigW) * int64(a.OrigH)
		volB := int64(b.OrigL) * int64(b.OrigW) * int64(b.OrigH)
		if volA != volB {
			return volA > volB
		}
		if a.Code != b.Code {
			return a.Code < b.Code
		}
		return a.ItemNo < b.ItemNo
	})

	// 策略2：优先级 -> 层级 -> 底面积降序 -> 重量降序
	s2 := makeCopy()
	sort.SliceStable(s2, func(i, j int) bool {
		a, b := s2[i], s2[j]
		if prioRank(a.Priority) != prioRank(b.Priority) {
			return prioRank(a.Priority) < prioRank(b.Priority)
		}
		if levelRank(a.LevelTag) != levelRank(b.LevelTag) {
			return levelRank(a.LevelTag) < levelRank(b.LevelTag)
		}
		areaA := int64(a.OrigL) * int64(a.OrigW)
		areaB := int64(b.OrigL) * int64(b.OrigW)
		if areaA != areaB {
			return areaA > areaB
		}
		wa, wb := int64(0), int64(0)
		if a.WeightG != nil {
			wa = *a.WeightG
		}
		if b.WeightG != nil {
			wb = *b.WeightG
		}
		if wa != wb {
			return wa > wb
		}
		return a.ItemNo < b.ItemNo
	})

	// 策略3：按货物类型分组（优先最大边降序）
	s3 := makeCopy()
	sort.SliceStable(s3, func(i, j int) bool {
		a, b := s3[i], s3[j]
		if prioRank(a.Priority) != prioRank(b.Priority) {
			return prioRank(a.Priority) < prioRank(b.Priority)
		}
		if levelRank(a.LevelTag) != levelRank(b.LevelTag) {
			return levelRank(a.LevelTag) < levelRank(b.LevelTag)
		}
		maxA := maxInt(a.OrigL, maxInt(a.OrigW, a.OrigH))
		maxB := maxInt(b.OrigL, maxInt(b.OrigW, b.OrigH))
		if maxA != maxB {
			return maxA > maxB
		}
		return a.ItemNo < b.ItemNo
	})

	return [][]expandedItem{s1, s2, s3}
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
		// 保持 MUST 优先、BOTTOM 优先、TOP 靠后的宏观顺序，局部由随机键微调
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
