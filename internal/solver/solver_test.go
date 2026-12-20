package solver

import (
	"context"
	"encoding/json"
	"errors"
	"math"
	"os"
	"path/filepath"
	"testing"
	"time"

	"container-packing/internal/model"
	"container-packing/internal/validator"
)

func f64ptr(v float64) *float64 { return &v }
func i64ptr(v int64) *int64     { return &v }

func TestSolverAppendixE1FullContainer(t *testing.T) {
	c := model.ContainerType{
		Name: "TEST-2000", LengthMm: 2000, WidthMm: 1000, HeightMm: 1000,
		DoorWidthMm: 1000, DoorHeightMm: 1000, MaxWeightKg: 1000, LoadingMode: "DOOR",
	}
	items := []model.OrderItem{
		{
			Code: "A", Name: "标准箱", LengthMm: 1000, WidthMm: 1000, HeightMm: 500,
			Quantity: 4, WeightKg: f64ptr(50), MaxLoadKg: f64ptr(100),
			LevelTag: model.LevelAny, Orientations: []model.Orientation{model.OrientXYZ}, Priority: model.PriorityNormal,
		},
	}
	res, err := Solve(context.Background(), SolveRequest{
		Container: c,
		Rules:     model.DefaultRuleConfig(),
		Items:     items,
		Params: model.SolveParams{
			Mode: "SINGLE", Objective: "VOLUME", MaxContainers: 1,
			BudgetMode: "EVALUATIONS", MaxEvaluations: 20, Seed: "20260101", BlockBuild: true, MaxItemsPerStep: 12,
		},
	})
	if err != nil {
		t.Fatalf("Solve failed: %v", err)
	}
	if !res.Report.Valid {
		t.Fatalf("expected valid report, got issues=%+v", res.Report.Issues)
	}
	if res.TotalPlaced != 4 || res.TotalUnplaced != 0 {
		t.Fatalf("expected 4 placed / 0 unplaced, got %d / %d", res.TotalPlaced, res.TotalUnplaced)
	}
	if res.TotalUtil < 0.999 {
		t.Fatalf("expected 100%% utilization, got %.4f", res.TotalUtil)
	}
}

func TestSolverAppendixE2TopOnGround(t *testing.T) {
	c := model.ContainerType{
		Name: "TEST-1000", LengthMm: 1000, WidthMm: 1000, HeightMm: 1000,
		DoorWidthMm: 1000, DoorHeightMm: 1000, MaxWeightKg: 1000, LoadingMode: "DOOR",
	}
	items := []model.OrderItem{
		{
			Code: "A", Name: "易碎品", LengthMm: 1000, WidthMm: 1000, HeightMm: 500,
			Quantity: 2, WeightKg: f64ptr(10), LevelTag: model.LevelTop,
			Orientations: []model.Orientation{model.OrientXYZ}, Priority: model.PriorityNormal,
		},
	}
	res, err := Solve(context.Background(), SolveRequest{
		Container: c,
		Rules:     model.DefaultRuleConfig(),
		Items:     items,
		Params: model.SolveParams{
			Mode: "SINGLE", Objective: "VOLUME", MaxContainers: 1,
			BudgetMode: "EVALUATIONS", MaxEvaluations: 10, Seed: "42",
		},
	})
	if err != nil {
		t.Fatalf("Solve failed: %v", err)
	}
	if !res.Report.Valid || res.TotalPlaced != 1 || res.TotalUnplaced != 1 {
		t.Fatalf("expected valid 1 placed / 1 unplaced, got valid=%v placed=%d unplaced=%d", res.Report.Valid, res.TotalPlaced, res.TotalUnplaced)
	}
}

func TestSolverStandardSixItemsSection42(t *testing.T) {
	// §42.1 标准六件货物
	c := model.ContainerType{
		Name: "STD-6", LengthMm: 3000, WidthMm: 2000, HeightMm: 1500,
		DoorWidthMm: 2000, DoorHeightMm: 1500, MaxWeightKg: 1000, LoadingMode: "DOOR",
	}
	items := []model.OrderItem{
		{
			Code: "A", Name: "底箱", LengthMm: 1000, WidthMm: 1000, HeightMm: 500,
			Quantity: 4, WeightKg: f64ptr(50), MaxLoadKg: f64ptr(200),
			LevelTag: model.LevelBottom, Orientations: []model.Orientation{model.OrientXYZ}, Priority: model.PriorityMust,
		},
		{
			Code: "B", Name: "顶箱", LengthMm: 1000, WidthMm: 1000, HeightMm: 500,
			Quantity: 2, WeightKg: f64ptr(20), MaxLoadKg: f64ptr(0),
			LevelTag: model.LevelTop, Orientations: []model.Orientation{model.OrientXYZ}, Priority: model.PriorityNormal,
		},
	}
	res, err := Solve(context.Background(), SolveRequest{
		Container: c,
		Rules:     model.DefaultRuleConfig(),
		Items:     items,
		Params: model.SolveParams{
			Mode: "SINGLE", Objective: "VOLUME", MaxContainers: 1,
			BudgetMode: "EVALUATIONS", MaxEvaluations: 20, Seed: "20260101", BlockBuild: true, MaxItemsPerStep: 12,
		},
	})
	if err != nil {
		t.Fatalf("Solve failed: %v", err)
	}
	if !res.Report.Valid {
		t.Fatalf("expected valid report, got issues=%+v", res.Report.Issues)
	}
	if res.TotalPlaced != 6 || res.TotalUnplaced != 0 || res.MustUnplaced != 0 {
		t.Fatalf("expected 6 placed / 0 unplaced / 0 mustUnplaced, got %d / %d / %d", res.TotalPlaced, res.TotalUnplaced, res.MustUnplaced)
	}
}

func TestSolverEMSAndTopColumnCutting(t *testing.T) {
	// ALG-T034 / ALG-T035 / ALG-T036 / ALG-T037
	b := effectiveBounds{minX: 0, maxX: 2000, minY: 0, maxY: 1000, minZ: 0, maxZ: 1000}
	ems := newEMSSet(b, 100)
	if len(ems.spaces) != 1 || ems.spaces[0].Volume() != 2000*1000*1000 {
		t.Fatalf("unexpected initial EMS: %+v", ems.spaces)
	}

	// 放置一件 TOP 货物于 [0,1000]×[0,1000]×[0,500]
	ems.UpdateAfterPlace(0, 0, 0, 1000, 1000, 500, true)
	for _, sp := range ems.spaces {
		// 不得存在位于该 TOP 货物正上方 [0,1000]×[0,1000]×[500,1000] 的空间
		if sp.X < 1000 && sp.X+sp.L > 0 && sp.Z >= 500 {
			t.Fatalf("ALG-T037 failed: EMS still contains space above TOP item: %+v", sp)
		}
		// 不得包含已占用的 [0,1000]×[0,1000]×[0,500]
		if sp.X < 1000 && sp.X+sp.L > 0 && sp.Z < 500 {
			t.Fatalf("ALG-T034 failed: EMS overlaps occupied box: %+v", sp)
		}
	}
	if len(ems.spaces) != 1 || ems.spaces[0] != (EmptySpace{X: 1000, Y: 0, Z: 0, L: 1000, W: 1000, H: 1000}) {
		t.Fatalf("expected single remaining space [1000..2000], got %+v", ems.spaces)
	}
}

func TestSolverBlockTopRestrictionAndPressureRollback(t *testing.T) {
	// ALG-T038 / ALG-T039 / ALG-T040
	topItem := expandedItem{
		Code: "T", OrigL: 500, OrigW: 500, OrigH: 500,
		WeightG: i64ptr(10000), MaxLoadG: i64ptr(0), LevelTag: model.LevelTop,
	}
	cand := orientCandidate{Orient: model.OrientXYZ, L: 500, W: 500, H: 500}
	avail := EmptySpace{X: 0, Y: 0, Z: 0, L: 2000, W: 1000, H: 1000}
	_, _, nzTop := computeBlockBounds(topItem, cand, avail, 8, 1000000, true)
	if nzTop != 1 {
		t.Fatalf("ALG-T039 failed: TOP block nz must be 1, got %d", nzTop)
	}

	// 事务回滚测试（ALG-T040）：底层最大承压 40kg，单件 50kg，尝试 2 层块必须失败并回滚状态
	c := model.ContainerType{
		Name: "BLK", LengthMm: 1000, WidthMm: 1000, HeightMm: 1000,
		DoorWidthMm: 1000, DoorHeightMm: 1000, MaxWeightKg: 1000, LoadingMode: "DOOR",
	}
	st := newDecodeState(c, model.DefaultRuleConfig(), 4, 500)
	heavy := expandedItem{
		Code: "H", ItemNo: 1, OrigL: 500, OrigW: 500, OrigH: 500,
		WeightG: i64ptr(50000), MaxLoadG: i64ptr(40000), LevelTag: model.LevelAny,
	}
	if !st.canPlaceAt(heavy, cand, 0, 0, 0) {
		t.Fatalf("first item should fit")
	}
	st.commitPlace(heavy, cand, 0, 0, 0)
	h2 := heavy
	h2.ItemNo = 2
	if _, ok := tryCommitBlockTransactional(st, []expandedItem{h2}, cand, 0, 0, 0, 1, 1, 2); ok {
		t.Fatalf("ALG-T040 failed: over-pressure block should fail")
	}
	if len(st.idx.boxes) != 1 || st.totalWeightG != 50000 {
		t.Fatalf("ALG-T040 failed: state not rolled back, boxes=%d wt=%d", len(st.idx.boxes), st.totalWeightG)
	}
}

func TestSolverDependencyGraphAndCycleDetection(t *testing.T) {
	// ALG-T050: 构造存在有向环的非法摆放（A 支撑 B => A->B，同时 B 位于 A 更靠门位置且阻挡 A 扫掠体 => A->B；
	// 为了构造真实环：A 支撑 B (A->B)，同时 A 阻挡 B 扫掠体 (B->A)，即 A 在 B 门侧且同时支撑 B）
	boxes := []placedBox{
		{item: expandedItem{Code: "A", ItemNo: 1}, x: 500, y: 0, z: 0, l: 500, w: 500, h: 500},
		// B 放在 A 上方但把 A 拉高/交错形成环：使用 A=[500..1000, 0..500, 0..500] 支撑 B=[0..1000, 0..500, 500..1000]，
		// 再加 C=[1000..1500, 0..500, 0..1000] 不成环；若把 A 放到 Z=500 覆盖 B=[0..500, 0..500, 0..500] 且 A 在门侧则 B->A。
		// 人工构造直接互依赖环：A 位于 [500..1000, 0..500, 0..500] 支撑 B=[500..1000, 0..500, 500..1000]；
		// 若错误地将 A 设高到 Z=0..600（与 B Z=500..1000 在 Z 上重叠且 A 在 B 靠门侧），则会同时产生 A->B (SUPPORT) 与 B->A (PATH)。
		{item: expandedItem{Code: "B", ItemNo: 1}, x: 0, y: 0, z: 500, l: 600, w: 500, h: 500},
	}
	boxes[0].h = 500
	boxes[0].x = 500
	// 让 A 在 Z 上与 B 有交集并处于 B 的扫掠体 [0, 2000] 内，同时顶面 Z=500 处于 tol 容差内支撑 B
	boxes[0].z = 1
	boxes[0].h = 500 // topZ=501 (在 B.z=500 ± tol=2 内 => A->B SUPPORT)，同时 A.z+A.h=501 > B.z=500 且 A.x+A.l=1000 > B.x=0 => B->A PATH
	_, err := GenerateLoadingSequence(boxes, 2000, 2)
	if !errors.Is(err, ErrDependencyCycle) {
		t.Fatalf("ALG-T050 failed: expected ErrDependencyCycle, got %v", err)
	}
}

func TestSolverDeterministicEvaluationsMode(t *testing.T) {
	// ALG-T042 / ALG-T043: 固定预算与种子，在不同并发度下结果一致
	c := model.ContainerType{
		Name: "20GP", LengthMm: 5898, WidthMm: 2352, HeightMm: 2393,
		DoorWidthMm: 2340, DoorHeightMm: 2280, MaxWeightKg: 28000, LoadingMode: "DOOR",
	}
	items := []model.OrderItem{
		{Code: "A", Name: "重箱", LengthMm: 1000, WidthMm: 800, HeightMm: 600, Quantity: 12, WeightKg: f64ptr(40), MaxLoadKg: f64ptr(300), LevelTag: model.LevelBottom, Orientations: []model.Orientation{model.OrientXYZ, model.OrientYXZ}, Priority: model.PriorityMust},
		{Code: "B", Name: "普箱", LengthMm: 600, WidthMm: 500, HeightMm: 400, Quantity: 25, WeightKg: f64ptr(15), MaxLoadKg: f64ptr(100), LevelTag: model.LevelAny, Orientations: []model.Orientation{model.OrientXYZ, model.OrientYXZ}, Priority: model.PriorityNormal},
		{Code: "C", Name: "顶箱", LengthMm: 500, WidthMm: 400, HeightMm: 300, Quantity: 10, WeightKg: f64ptr(8), MaxLoadKg: f64ptr(0), LevelTag: model.LevelTop, Orientations: []model.Orientation{model.OrientXYZ, model.OrientYXZ}, Priority: model.PriorityNormal},
	}
	req1 := SolveRequest{
		Container: c,
		Rules:     model.DefaultRuleConfig(),
		Items:     items,
		Params: model.SolveParams{
			Mode: "SINGLE", Objective: "VOLUME", MaxContainers: 1,
			BudgetMode: "EVALUATIONS", MaxEvaluations: 30, Seed: "20261220", BlockBuild: true, MaxItemsPerStep: 12,
		},
		WorkerSemaphore: make(chan struct{}, 1),
	}
	req2 := req1
	req2.WorkerSemaphore = make(chan struct{}, 4)

	r1, err := Solve(context.Background(), req1)
	if err != nil {
		t.Fatalf("run 1 failed: %v", err)
	}
	r2, err := Solve(context.Background(), req2)
	if err != nil {
		t.Fatalf("run 2 failed: %v", err)
	}
	if r1.TotalPlaced != r2.TotalPlaced || r1.TotalUtil != r2.TotalUtil {
		t.Fatalf("non-deterministic results: run1=(%d,%.6f) vs run2=(%d,%.6f)", r1.TotalPlaced, r1.TotalUtil, r2.TotalPlaced, r2.TotalUtil)
	}
}

func TestSolverHardWeightE11AndMultiBoxItemNo(t *testing.T) {
	// ALG-T048 / ALG-T049: 多箱载重限制 + 跨箱唯一 ItemNo + 末箱消除失败自动回滚
	c := model.ContainerType{
		Name: "LIGHT-BOX", LengthMm: 2000, WidthMm: 1000, HeightMm: 1000,
		DoorWidthMm: 1000, DoorHeightMm: 1000, MaxWeightKg: 100, LoadingMode: "DOOR",
	}
	items := []model.OrderItem{
		{Code: "H", Name: "重物", LengthMm: 1000, WidthMm: 1000, HeightMm: 500, Quantity: 4, WeightKg: f64ptr(60), MaxLoadKg: f64ptr(200), LevelTag: model.LevelAny, Orientations: []model.Orientation{model.OrientXYZ}, Priority: model.PriorityMust},
	}
	res, err := Solve(context.Background(), SolveRequest{
		Container: c,
		Rules:     model.DefaultRuleConfig(),
		Items:     items,
		Params: model.SolveParams{
			Mode: "MULTI", Objective: "VOLUME", MaxContainers: 4,
			BudgetMode: "EVALUATIONS", MaxEvaluations: 15, Seed: "7",
		},
	})
	if err != nil {
		t.Fatalf("Solve failed: %v", err)
	}
	if !res.Report.Valid {
		t.Fatalf("expected valid multi-box report, issues=%+v", res.Report.Issues)
	}
	if len(res.Plans) != 4 || res.TotalPlaced != 4 {
		t.Fatalf("expected 4 containers / 4 placed, got %d / %d", len(res.Plans), res.TotalPlaced)
	}
	seenNo := map[int]bool{}
	for _, pl := range res.Plans {
		for _, p := range pl.Placements {
			if seenNo[p.ItemNo] {
				t.Fatalf("duplicate itemNo %d across containers", p.ItemNo)
			}
			seenNo[p.ItemNo] = true
		}
	}
}

func TestSolverMustPriorityAndCancelBudget(t *testing.T) {
	// ALG-T044 / ALG-T047: MUST 优先保护 + 200件规模预算内完成
	c := model.ContainerType{
		Name: "20GP", LengthMm: 5898, WidthMm: 2352, HeightMm: 2393,
		DoorWidthMm: 2340, DoorHeightMm: 2280, MaxWeightKg: 28000, LoadingMode: "DOOR",
	}
	items := []model.OrderItem{
		{Code: "M1", Name: "必装设备", LengthMm: 1200, WidthMm: 1000, HeightMm: 800, Quantity: 8, WeightKg: f64ptr(80), MaxLoadKg: f64ptr(400), LevelTag: model.LevelBottom, Orientations: []model.Orientation{model.OrientXYZ, model.OrientYXZ}, Priority: model.PriorityMust},
		{Code: "N1", Name: "普通箱", LengthMm: 600, WidthMm: 400, HeightMm: 400, Quantity: 192, WeightKg: f64ptr(12), MaxLoadKg: f64ptr(100), LevelTag: model.LevelAny, Orientations: []model.Orientation{model.OrientXYZ, model.OrientYXZ}, Priority: model.PriorityNormal},
	}
	start := time.Now()
	res, err := Solve(context.Background(), SolveRequest{
		Container: c,
		Rules:     model.DefaultRuleConfig(),
		Items:     items,
		Params: model.SolveParams{
			Mode: "SINGLE", Objective: "VOLUME", MaxContainers: 1,
			BudgetMode: "TIME", TimeBudgetSec: 3, Seed: "20261220", BlockBuild: true, MaxItemsPerStep: 12,
		},
	})
	if err != nil {
		t.Fatalf("200-item solve failed: %v", err)
	}
	if !res.Report.Valid {
		t.Fatalf("200-item solve invalid: %+v", res.Report.Issues)
	}
	if res.MustUnplaced != 0 {
		t.Fatalf("expected all 8 MUST items placed, got mustUnplaced=%d", res.MustUnplaced)
	}
	if time.Since(start) > 10*time.Second {
		t.Fatalf("200-item solve exceeded reasonable time: %v", time.Since(start))
	}
}

func TestSolverCancelPreservesValidResult(t *testing.T) {
	// ALG-T044: 求解进行中收到取消信号时，应停止并返回已完整计算并验证的合法最佳候选
	c := model.ContainerType{
		Name: "20GP", LengthMm: 5898, WidthMm: 2352, HeightMm: 2393,
		DoorWidthMm: 2340, DoorHeightMm: 2280, MaxWeightKg: 28000, LoadingMode: "DOOR",
	}
	items := []model.OrderItem{
		{Code: "X", Name: "标准箱", LengthMm: 800, WidthMm: 600, HeightMm: 500, Quantity: 200, WeightKg: f64ptr(20), MaxLoadKg: f64ptr(200), LevelTag: model.LevelAny, Orientations: []model.Orientation{model.OrientXYZ, model.OrientYXZ}, Priority: model.PriorityNormal},
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	res, err := Solve(ctx, SolveRequest{
		Container: c,
		Rules:     model.DefaultRuleConfig(),
		Items:     items,
		Params: model.SolveParams{
			Mode: "SINGLE", Objective: "VOLUME", MaxContainers: 1,
			BudgetMode: "TIME", TimeBudgetSec: 15, Seed: "123", BlockBuild: true, MaxItemsPerStep: 12,
		},
		OnProgress: func(ev ProgressEvent) {
			if ev.Evaluations >= 1 {
				cancel()
			}
		},
	})
	if err != nil {
		t.Fatalf("expected valid partial result on cancel, got err=%v", err)
	}
	if !res.Report.Valid || res.StopReason != "CANCELED" || !res.PartialResult || res.TotalPlaced == 0 {
		t.Fatalf("unexpected cancel result: valid=%v stop=%s partial=%v placed=%d", res.Report.Valid, res.StopReason, res.PartialResult, res.TotalPlaced)
	}
}

func TestSolverStopReasonsAndGuards(t *testing.T) {
	c := model.ContainerType{
		Name: "TEST", LengthMm: 2000, WidthMm: 1000, HeightMm: 1000,
		DoorWidthMm: 1000, DoorHeightMm: 1000, MaxWeightKg: 1000, LoadingMode: "DOOR",
	}
	// 1. 全部装完应返回 COMPLETED（禁止无证明输出 OPTIMAL）
	itemsFit := []model.OrderItem{
		{Code: "A", Name: "BoxA", LengthMm: 1000, WidthMm: 1000, HeightMm: 500, Quantity: 4, WeightKg: f64ptr(10), LevelTag: model.LevelAny, Orientations: []model.Orientation{model.OrientXYZ}, Priority: model.PriorityNormal},
	}
	resFit, err := Solve(context.Background(), SolveRequest{
		Container: c, Rules: model.DefaultRuleConfig(), Items: itemsFit,
		Params: model.SolveParams{Mode: "SINGLE", Objective: "VOLUME", MaxContainers: 1, BudgetMode: "EVALUATIONS", MaxEvaluations: 10, Seed: "42", BlockBuild: true},
	})
	if err != nil {
		t.Fatalf("fit solve failed: %v", err)
	}
	if resFit.StopReason != "COMPLETED" {
		t.Fatalf("expected StopReason=COMPLETED, got %s", resFit.StopReason)
	}

	// 2. 达到评估次数上限应返回 EVALUATION_LIMIT（而非 MAX_EVALUATIONS）
	itemsMany := []model.OrderItem{
		{Code: "B", Name: "BoxB", LengthMm: 700, WidthMm: 600, HeightMm: 500, Quantity: 20, WeightKg: f64ptr(10), LevelTag: model.LevelAny, Orientations: []model.Orientation{model.OrientXYZ, model.OrientYXZ}, Priority: model.PriorityNormal},
	}
	resLim, err := Solve(context.Background(), SolveRequest{
		Container: c, Rules: model.DefaultRuleConfig(), Items: itemsMany,
		Params: model.SolveParams{Mode: "SINGLE", Objective: "VOLUME", MaxContainers: 1, BudgetMode: "EVALUATIONS", MaxEvaluations: 3, Seed: "42", BlockBuild: false},
	})
	if err != nil {
		t.Fatalf("eval limit solve failed: %v", err)
	}
	if resLim.StopReason != "EVALUATION_LIMIT" {
		t.Fatalf("expected StopReason=EVALUATION_LIMIT, got %s", resLim.StopReason)
	}

	// 3. loadingMode=TOP 必须拒绝
	cTop := c
	cTop.LoadingMode = "TOP"
	if _, err := Solve(context.Background(), SolveRequest{
		Container: cTop, Rules: model.DefaultRuleConfig(), Items: itemsFit,
		Params: model.SolveParams{Mode: "SINGLE", Objective: "VOLUME", MaxContainers: 1, BudgetMode: "EVALUATIONS", MaxEvaluations: 5},
	}); err == nil {
		t.Fatalf("expected error for loadingMode=TOP")
	}

	// 4. VALUE 模式缺少货物价值必须拒绝
	if _, err := Solve(context.Background(), SolveRequest{
		Container: c, Rules: model.DefaultRuleConfig(), Items: itemsFit,
		Params: model.SolveParams{Mode: "SINGLE", Objective: "VALUE", MaxContainers: 1, BudgetMode: "EVALUATIONS", MaxEvaluations: 5},
	}); err == nil {
		t.Fatalf("expected error for VALUE mode with missing item value")
	}
}

func TestStackingExperiencePreferences(t *testing.T) {
	c := model.ContainerType{
		Name: "TEST-STACK", LengthMm: 4000, WidthMm: 2000, HeightMm: 2000,
		DoorWidthMm: 2000, DoorHeightMm: 2000, MaxWeightKg: 10000, LoadingMode: "DOOR",
	}
	rules := model.DefaultRuleConfig()
	st := newDecodeState(c, rules, 16, 400)

	// 在地面并排放置两件尺寸完全相同但型号编码不同的货物（REAL-TEST-002：同尺寸不同型号不误判为同型号）
	cand920 := orientCandidate{Orient: model.OrientXYZ, L: 920, W: 660, H: 820}
	itemM1 := expandedItem{Code: "445-ODG9Xi", ItemNo: 1, OrigL: 920, OrigW: 660, OrigH: 820, WeightG: i64ptr(50000), LevelTag: model.LevelAny, Priority: model.PriorityNormal}
	itemM2 := expandedItem{Code: "445-ODG11Xi-M", ItemNo: 1, OrigL: 920, OrigW: 660, OrigH: 820, WeightG: i64ptr(50000), LevelTag: model.LevelAny, Priority: model.PriorityNormal}

	if !st.canPlaceAt(itemM1, cand920, 0, 0, 0) {
		t.Fatalf("failed to place M1 on floor")
	}
	st.commitPlace(itemM1, cand920, 0, 0, 0)
	if !st.canPlaceAt(itemM2, cand920, 0, 660, 0) {
		t.Fatalf("failed to place M2 on floor")
	}
	st.commitPlace(itemM2, cand920, 0, 660, 0)

	// REAL-TEST-001: 第 2 件 M1 放在 M1 正上方得分应显著高于放在同尺寸异型号 M2 正上方
	itemM1Second := itemM1
	itemM1Second.ItemNo = 2
	if !st.canPlaceAt(itemM1Second, cand920, 0, 0, 820) {
		t.Fatalf("cannot stack M1 on M1")
	}
	scoreSameModel := st.scoreCandidate(itemM1Second, cand920, Point3i{X: 0, Y: 0, Z: 820}, st.pendingSupR)

	if !st.canPlaceAt(itemM1Second, cand920, 0, 660, 820) {
		t.Fatalf("cannot stack M1 on M2")
	}
	scoreDiffModel := st.scoreCandidate(itemM1Second, cand920, Point3i{X: 0, Y: 660, Z: 820}, st.pendingSupR)

	if scoreSameModel <= scoreDiffModel+0.05 {
		t.Fatalf("expected same-model vertical stacking score (%.4f) > diff-model same-size score (%.4f)", scoreSameModel, scoreDiffModel)
	}

	// REAL-TEST-003 & REAL-TEST-004: 混放时，下重上轻 + 下大上小 得分高于 轻压重 / 小托大
	stMix := newDecodeState(c, rules, 16, 400)
	heavyLarge := expandedItem{Code: "HEAVY-LARGE", ItemNo: 1, OrigL: 1000, OrigW: 1000, OrigH: 500, WeightG: i64ptr(80000), LevelTag: model.LevelAny, Priority: model.PriorityNormal}
	lightSmall := expandedItem{Code: "LIGHT-SMALL", ItemNo: 1, OrigL: 800, OrigW: 800, OrigH: 500, WeightG: i64ptr(20000), LevelTag: model.LevelAny, Priority: model.PriorityNormal}
	cHL := orientCandidate{Orient: model.OrientXYZ, L: 1000, W: 1000, H: 500}
	cLS := orientCandidate{Orient: model.OrientXYZ, L: 800, W: 800, H: 500}

	stMix.canPlaceAt(heavyLarge, cHL, 0, 0, 0)
	stMix.commitPlace(heavyLarge, cHL, 0, 0, 0)
	stMix.canPlaceAt(lightSmall, cLS, 0, 1000, 0)
	stMix.commitPlace(lightSmall, cLS, 0, 1000, 0)

	midBox := expandedItem{Code: "MID", ItemNo: 1, OrigL: 800, OrigW: 800, OrigH: 400, WeightG: i64ptr(40000), LevelTag: model.LevelAny, Priority: model.PriorityNormal}
	cMid := orientCandidate{Orient: model.OrientXYZ, L: 800, W: 800, H: 400}

	stMix.canPlaceAt(midBox, cMid, 0, 0, 500)
	scOnHeavyLarge := stMix.computeStackingExperienceScore(midBox, cMid, Point3i{X: 0, Y: 0, Z: 500}, contactMetrics{}, stMix.pendingLinks)

	stMix.canPlaceAt(midBox, cMid, 0, 1000, 500)
	scOnLightSmall := stMix.computeStackingExperienceScore(midBox, cMid, Point3i{X: 0, Y: 1000, Z: 500}, contactMetrics{}, stMix.pendingLinks)

	if scOnHeavyLarge <= scOnLightSmall {
		t.Fatalf("expected placing on heavy/large (%.4f) > placing on light/small (%.4f)", scOnHeavyLarge, scOnLightSmall)
	}
}

func TestReal001FootprintPrecheckDoorHeightAndSolve(t *testing.T) {
	baseDir := filepath.Join("..", "..", "testdata", "real-world", "REAL-001")
	cRaw, err := os.ReadFile(filepath.Join(baseDir, "container.json"))
	if err != nil {
		t.Fatalf("read REAL-001 container.json: %v", err)
	}
	oRaw, err := os.ReadFile(filepath.Join(baseDir, "order.json"))
	if err != nil {
		t.Fatalf("read REAL-001 order.json: %v", err)
	}

	var c model.ContainerType
	if err := json.Unmarshal(cRaw, &c); err != nil {
		t.Fatalf("unmarshal container: %v", err)
	}
	var ord struct {
		Items []model.OrderItem `json:"items"`
	}
	if err := json.Unmarshal(oRaw, &ord); err != nil {
		t.Fatalf("unmarshal order: %v", err)
	}

	// REAL-TEST-016: 182件正立单箱 40HQ 底面积下界预检
	maxLayers, reqM2, availM2 := ComputeFootprintLowerBound(c, ord.Items)
	if maxLayers != 3 {
		t.Fatalf("expected maxVerticalLayers=3 for 40HQ (2698/680), got %d", maxLayers)
	}
	if math.Abs(reqM2-90.685) > 0.01 {
		t.Fatalf("expected requiredFootprintM2≈90.685, got %.6f", reqM2)
	}
	if math.Abs(availM2-84.897792) > 0.01 {
		t.Fatalf("expected availableFootprintM2≈84.897792, got %.6f", availM2)
	}
	if reqM2 <= availM2 {
		t.Fatalf("expected requiredFootprintM2 (%.3f) > availableFootprintM2 (%.3f)", reqM2, availM2)
	}

	// REAL-TEST-015: 6号货物 885mm × 3层 = 2655mm > 40HQ 门高 2585mm，直线装载必须报 E09
	threeLayer6 := []model.Placement{
		{ID: "445-SDG15X-1-01", ItemCode: "445-SDG15X-1", ItemNo: 1, X: 0, Y: 100, Z: 0, L: 1260, W: 710, H: 885, Orient: model.OrientXYZ, LevelTag: model.LevelAny, Priority: model.PriorityNormal, Seq: 1, Step: 1},
		{ID: "445-SDG15X-1-02", ItemCode: "445-SDG15X-1", ItemNo: 2, X: 0, Y: 100, Z: 885, L: 1260, W: 710, H: 885, Orient: model.OrientXYZ, LevelTag: model.LevelAny, Priority: model.PriorityNormal, Seq: 2, Step: 2},
		{ID: "445-SDG15X-1-03", ItemCode: "445-SDG15X-1", ItemNo: 3, X: 0, Y: 100, Z: 1770, L: 1260, W: 710, H: 885, Orient: model.OrientXYZ, LevelTag: model.LevelAny, Priority: model.PriorityNormal, Seq: 3, Step: 3},
	}
	repE09 := validator.ValidatePlan(c, model.DefaultRuleConfig(), threeLayer6, nil)
	if repE09.Valid {
		t.Fatalf("expected 3-layer 885mm stack (2655mm > door 2585mm) to fail E09")
	}
	foundE09 := false
	for _, iss := range repE09.Issues {
		if iss.Code == "E09" {
			foundE09 = true
		}
	}
	if !foundE09 {
		t.Fatalf("expected E09 issue, got %+v", repE09.Issues)
	}

	// 单箱 40HQ 求解 REAL-001：必须输出 100% 物理合法的部分方案（满足门高 <= 2585mm）
	res, err := Solve(context.Background(), SolveRequest{
		Container: c,
		Rules:     model.DefaultRuleConfig(),
		Items:     ord.Items,
		Params: model.SolveParams{
			Mode: "SINGLE", Objective: "VOLUME", MaxContainers: 1,
			BudgetMode: "EVALUATIONS", MaxEvaluations: 12, Seed: "20261220",
			BlockBuild: true, MaxItemsPerStep: 12,
		},
	})
	if err != nil {
		t.Fatalf("REAL-001 solve failed: %v", err)
	}
	if !res.Report.Valid {
		t.Fatalf("REAL-001 solve result invalid: %+v", res.Report.Issues)
	}
	if res.TotalPlaced < 120 || res.TotalPlaced+res.TotalUnplaced != 182 {
		t.Fatalf("unexpected REAL-001 counts: placed=%d unplaced=%d util=%.2f%%", res.TotalPlaced, res.TotalUnplaced, res.TotalUtil*100)
	}

	// 核对图片数据与 expected-inventory.json / expected-precheck.json（REAL-TEST-019 / REAL-TEST-020）
	invRaw, err := os.ReadFile(filepath.Join(baseDir, "expected-inventory.json"))
	if err != nil {
		t.Fatalf("read REAL-001 expected-inventory.json: %v", err)
	}
	var inv struct {
		DiagramTotals struct {
			Items       map[string]int `json:"items"`
			TotalPlaced int            `json:"totalPlaced"`
		} `json:"diagramTotals"`
		OrderTotals struct {
			Items       map[string]int `json:"items"`
			TotalOrder  int            `json:"totalOrder"`
		} `json:"orderTotals"`
		ExpectedDiffs map[string]struct {
			Diff   int    `json:"diff"`
			Status string `json:"status"`
		} `json:"expectedDiffs"`
	}
	if err := json.Unmarshal(invRaw, &inv); err != nil {
		t.Fatalf("unmarshal expected-inventory: %v", err)
	}
	if inv.DiagramTotals.TotalPlaced != 170 || inv.OrderTotals.TotalOrder != 182 {
		t.Fatalf("unexpected inventory totals: diagram=%d order=%d", inv.DiagramTotals.TotalPlaced, inv.OrderTotals.TotalOrder)
	}
	if inv.ExpectedDiffs["1"].Diff != 1 || inv.ExpectedDiffs["1"].Status != "OVER_PACKED" {
		t.Fatalf("expected group 1 diff=+1 OVER_PACKED, got %+v", inv.ExpectedDiffs["1"])
	}
	if inv.ExpectedDiffs["6"].Diff != -13 || inv.ExpectedDiffs["6"].Status != "UNDER_PACKED" {
		t.Fatalf("expected group 6 diff=-13 UNDER_PACKED, got %+v", inv.ExpectedDiffs["6"])
	}

	preRaw, err := os.ReadFile(filepath.Join(baseDir, "expected-precheck.json"))
	if err != nil {
		t.Fatalf("read REAL-001 expected-precheck.json: %v", err)
	}
	var expPre struct {
		MaxVerticalLayers        int     `json:"maxVerticalLayers"`
		RequiredFootprintM2      float64 `json:"requiredFootprintM2"`
		AvailableFootprintM2     float64 `json:"availableFootprintM2"`
		CanFitAllInSingleBox     bool    `json:"canFitAllInSingleContainer"`
		DoorHeightCheck struct {
			ThreeLayerHeightMm int    `json:"threeLayerHeightMm"`
			DoorHeightMm       int    `json:"doorHeightMm"`
			ExpectedErrorCode  string `json:"expectedErrorCode"`
		} `json:"doorHeightCheck"`
	}
	if err := json.Unmarshal(preRaw, &expPre); err != nil {
		t.Fatalf("unmarshal expected-precheck: %v", err)
	}
	if expPre.CanFitAllInSingleBox || expPre.MaxVerticalLayers != maxLayers {
		t.Fatalf("unexpected expected-precheck: %+v", expPre)
	}
	if expPre.DoorHeightCheck.ThreeLayerHeightMm <= expPre.DoorHeightCheck.DoorHeightMm || expPre.DoorHeightCheck.ExpectedErrorCode != "E09" {
		t.Fatalf("unexpected doorHeightCheck: %+v", expPre.DoorHeightCheck)
	}
}
