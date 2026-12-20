package solver

import (
	"context"
	"testing"

	"container-packing/internal/model"
)

func f64ptr(v float64) *float64 { return &v }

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

func TestSolverDeterministicEvaluationsMode(t *testing.T) {
	c := model.ContainerType{
		Name: "20GP", LengthMm: 5898, WidthMm: 2352, HeightMm: 2393,
		DoorWidthMm: 2340, DoorHeightMm: 2280, MaxWeightKg: 28000, LoadingMode: "DOOR",
	}
	items := []model.OrderItem{
		{Code: "A", Name: "重箱", LengthMm: 1000, WidthMm: 800, HeightMm: 600, Quantity: 12, WeightKg: f64ptr(40), MaxLoadKg: f64ptr(300), LevelTag: model.LevelBottom, Orientations: []model.Orientation{model.OrientXYZ, model.OrientYXZ}, Priority: model.PriorityMust},
		{Code: "B", Name: "普箱", LengthMm: 600, WidthMm: 500, HeightMm: 400, Quantity: 25, WeightKg: f64ptr(15), MaxLoadKg: f64ptr(100), LevelTag: model.LevelAny, Orientations: []model.Orientation{model.OrientXYZ, model.OrientYXZ}, Priority: model.PriorityNormal},
		{Code: "C", Name: "顶箱", LengthMm: 500, WidthMm: 400, HeightMm: 300, Quantity: 10, WeightKg: f64ptr(8), MaxLoadKg: f64ptr(0), LevelTag: model.LevelTop, Orientations: []model.Orientation{model.OrientXYZ, model.OrientYXZ}, Priority: model.PriorityNormal},
	}
	req := SolveRequest{
		Container: c,
		Rules:     model.DefaultRuleConfig(),
		Items:     items,
		Params: model.SolveParams{
			Mode: "SINGLE", Objective: "VOLUME", MaxContainers: 1,
			BudgetMode: "EVALUATIONS", MaxEvaluations: 30, Seed: "20261220", BlockBuild: true, MaxItemsPerStep: 12,
		},
	}
	r1, err := Solve(context.Background(), req)
	if err != nil {
		t.Fatalf("run 1 failed: %v", err)
	}
	r2, err := Solve(context.Background(), req)
	if err != nil {
		t.Fatalf("run 2 failed: %v", err)
	}
	if r1.TotalPlaced != r2.TotalPlaced || r1.TotalUtil != r2.TotalUtil {
		t.Fatalf("non-deterministic results: run1=(%d,%.6f) vs run2=(%d,%.6f)", r1.TotalPlaced, r1.TotalUtil, r2.TotalPlaced, r2.TotalUtil)
	}
}

func TestSolverHardWeightE11AndMultiBoxItemNo(t *testing.T) {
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
	// 每箱最多装 1 件（60kg <= 100kg，2件120kg超重），4件应分4箱，且 itemNo 为 1,2,3,4 不重置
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
