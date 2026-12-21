package solver

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"testing"

	"container-packing/internal/model"
	"container-packing/internal/validator"
)

func make40HQ() model.ContainerType {
	return model.ContainerType{
		Name: "40HQ", LengthMm: 12032, WidthMm: 2352, HeightMm: 2698,
		DoorWidthMm: 2340, DoorHeightMm: 2585, MaxWeightKg: 26000, LoadingMode: "DOOR",
	}
}

func TestWidthPatternGeneratorRealCases(t *testing.T) {
	c := make40HQ()
	r := model.DefaultRuleConfig()
	b := computeEffectiveBounds(c, r)
	availL := b.maxX - b.minX
	availW := b.maxY - b.minY // 2340mm (受门宽 2340mm 精确限制)
	availH := b.maxZ - b.minZ // 2585mm (受门高 2585mm 精确限制)

	gen := NewWidthPatternGenerator()

	// REAL-TEST-007: 570mm × 4列 = 2280mm 单型号整宽组合
	t.Run("REAL-TEST-007_SingleModel_4Cols_2280mm", func(t *testing.T) {
		items := []model.OrderItem{
			{
				Code: "SKU-2", Name: "KM1103FE", LengthMm: 570, WidthMm: 540, HeightMm: 695,
				Quantity: 60, LevelTag: model.LevelAny,
				Orientations: []model.Orientation{model.OrientXYZ, model.OrientYXZ}, Priority: model.PriorityNormal,
			},
		}
		expanded, _ := preprocessItems(c, r, items)
		skuMap := map[string][]expandedItem{"SKU-2": expanded}
		pats := gen.Generate(skuMap, []string{"SKU-2"}, availL, availW, availH, "VOLUME", ProfileWidthBalanced, 16)
		if len(pats) == 0 {
			t.Fatalf("expected width patterns for 570x540x695")
		}
		found2280 := false
		for _, p := range pats {
			if p.Kind == BlockSingleModel && p.UsedWidth == 2280 && len(p.Slots) == 1 && p.Slots[0].Cols == 4 && p.Slots[0].Layers == 3 {
				found2280 = true
				break
			}
		}
		if !found2280 {
			t.Fatalf("expected SINGLE_MODEL 570x4=2280mm (3 layers) pattern, got %+v", pats)
		}
	})

	// REAL-TEST-008: 920 + 660 + 660 = 2240mm 同型号不同水平朝向混排
	t.Run("REAL-TEST-008_SameModel_MixedOrientation_2240mm", func(t *testing.T) {
		items := []model.OrderItem{
			{
				Code: "SKU-1", Name: "KDE9800Enid", LengthMm: 920, WidthMm: 660, HeightMm: 820,
				Quantity: 44, LevelTag: model.LevelAny,
				Orientations: []model.Orientation{model.OrientXYZ, model.OrientYXZ}, Priority: model.PriorityNormal,
			},
		}
		expanded, _ := preprocessItems(c, r, items)
		skuMap := map[string][]expandedItem{"SKU-1": expanded}
		pats := gen.Generate(skuMap, []string{"SKU-1"}, availL, availW, availH, "VOLUME", ProfileWidthBalanced, 24)
		found2240 := false
		for _, p := range pats {
			if p.Kind == BlockMixedOrientation && p.UsedWidth == 2240 {
				found2240 = true
				break
			}
		}
		if !found2240 {
			t.Fatalf("expected MIXED_ORIENTATION 920+660+660=2240mm pattern, got %+v", pats)
		}
	})

	// REAL-TEST-009: 510 + 510 + 1260 = 2280mm 与 920 + 620 + 760 = 2300mm 多型号整宽组合
	t.Run("REAL-TEST-009_MixedModel_FullWidth", func(t *testing.T) {
		items := []model.OrderItem{
			{
				Code: "SKU-7", Name: "KDE8800E", LengthMm: 785, WidthMm: 510, HeightMm: 745,
				Quantity: 12, LevelTag: model.LevelAny,
				Orientations: []model.Orientation{model.OrientXYZ, model.OrientYXZ}, Priority: model.PriorityNormal,
			},
			{
				Code: "SKU-6", Name: "KDE18VT", LengthMm: 1260, WidthMm: 710, HeightMm: 885,
				Quantity: 14, LevelTag: model.LevelAny,
				Orientations: []model.Orientation{model.OrientXYZ, model.OrientYXZ}, Priority: model.PriorityNormal,
			},
		}
		expanded, _ := preprocessItems(c, r, items)
		skuMap := map[string][]expandedItem{}
		for _, it := range expanded {
			skuMap[it.Code] = append(skuMap[it.Code], it)
		}
		pats := gen.Generate(skuMap, []string{"SKU-7", "SKU-6"}, availL, availW, availH, "VOLUME", ProfileWidthBalanced, 24)
		found2280 := false
		for _, p := range pats {
			if p.Kind == BlockMixedModel && p.UsedWidth == 2280 {
				found2280 = true
				break
			}
		}
		if !found2280 {
			t.Fatalf("expected MIXED_MODEL 510+510+1260=2280mm pattern, got %+v", pats)
		}

		// 920 + 620 + 760 = 2300mm
		items3 := []model.OrderItem{
			{Code: "SKU-1", Name: "M1", LengthMm: 920, WidthMm: 660, HeightMm: 820, Quantity: 6, LevelTag: model.LevelAny, Orientations: []model.Orientation{model.OrientXYZ, model.OrientYXZ}, Priority: model.PriorityNormal},
			{Code: "SKU-5", Name: "M5", LengthMm: 650, WidthMm: 620, HeightMm: 680, Quantity: 6, LevelTag: model.LevelAny, Orientations: []model.Orientation{model.OrientXYZ, model.OrientYXZ}, Priority: model.PriorityNormal},
			{Code: "SKU-9", Name: "M9", LengthMm: 760, WidthMm: 600, HeightMm: 810, Quantity: 6, LevelTag: model.LevelAny, Orientations: []model.Orientation{model.OrientXYZ, model.OrientYXZ}, Priority: model.PriorityNormal},
		}
		exp3, _ := preprocessItems(c, r, items3)
		skuMap3 := map[string][]expandedItem{}
		for _, it := range exp3 {
			skuMap3[it.Code] = append(skuMap3[it.Code], it)
		}
		pats3 := gen.Generate(skuMap3, []string{"SKU-1", "SKU-5", "SKU-9"}, availL, availW, availH, "VOLUME", ProfileWidthBalanced, 32)
		found2300 := false
		for _, p := range pats3 {
			if p.Kind == BlockMixedModel && p.UsedWidth == 2300 {
				found2300 = true
				break
			}
		}
		if !found2300 {
			t.Fatalf("expected MIXED_MODEL 920+620+760=2300mm pattern, got %+v", pats3)
		}
	})
}

func TestStackBuilderPressureCap(t *testing.T) {
	// REAL-TEST-011: 货柱承压不足时，自动减少垂直层数而非违反 E07
	c := make40HQ()
	r := model.DefaultRuleConfig()
	b := computeEffectiveBounds(c, r)

	// 单件重 100kg，最大承压 120kg => 最多只能叠 2 层（底层承压 100kg <= 120kg，3 层会达 200kg > 120kg）
	items := []model.OrderItem{
		{
			Code: "HEAVY", Name: "受承压限制件", LengthMm: 600, WidthMm: 500, HeightMm: 500,
			Quantity: 10, WeightKg: f64ptr(100), MaxLoadKg: f64ptr(120),
			LevelTag: model.LevelAny, Orientations: []model.Orientation{model.OrientXYZ}, Priority: model.PriorityNormal,
		},
	}
	expanded, _ := preprocessItems(c, r, items)
	stacks := BuildStackCandidates(expanded, b)
	if len(stacks) == 0 {
		t.Fatalf("expected stack candidates")
	}
	maxLayers := 0
	for _, s := range stacks {
		if s.Layers > maxLayers {
			maxLayers = s.Layers
		}
	}
	if maxLayers != 2 {
		t.Fatalf("expected max safe vertical stack layers=2 due to MaxLoadKg=120kg (weight=100kg), got %d", maxLayers)
	}
}

func TestMixedBlockRegular4x5x3AndPartialTopReplacement(t *testing.T) {
	c := make40HQ()
	r := model.DefaultRuleConfig()

	// REAL-TEST-010: 60 件 2 号货物 (570×540×695) -> 自动构建 4×5×3 规则块，全部合法装入且总占宽 <= 2280mm
	t.Run("REAL-TEST-010_RegularBlock_60Items_4x5x3", func(t *testing.T) {
		items := []model.OrderItem{
			{
				Code: "445-ACE18EX", Name: "KM1103FE", LengthMm: 570, WidthMm: 540, HeightMm: 695,
				Quantity: 60, LevelTag: model.LevelAny,
				Orientations: []model.Orientation{model.OrientXYZ, model.OrientYXZ}, Priority: model.PriorityNormal,
			},
		}
		expanded, _ := preprocessItems(c, r, items)
		out, ok := decodeHybridSingleContainer(context.Background(), c, r, expanded, "VOLUME", ProfileSingleModel, 12)
		if !ok {
			t.Fatalf("hybrid decode canceled unexpectedly")
		}
		if len(out.placements) != 60 || len(out.unplaced) != 0 {
			t.Fatalf("expected all 60 items placed, got placed=%d unplaced=%d", len(out.placements), len(out.unplaced))
		}
		rep := validator.ValidatePlan(c, r, out.placements, items)
		if !rep.Valid {
			t.Fatalf("4x5x3 block plan invalid: %+v", rep.Issues)
		}
		reg := ComputeRegularityMetrics(out.boxes)
		if reg.SameModelStackRate == nil || *reg.SameModelStackRate < 0.99 {
			t.Fatalf("expected ~100%% same-model vertical stack rate, got %v", reg.SameModelStackRate)
		}
	})

	// REAL-TEST-014: 4 件 6 号 (1260×710×885，受门高 2585 限制最多 2 层 = 1770mm，顶面 1260×1420)
	// + 4 件 5 号 (650×620×680) 在 1400mm 短箱中，必须由 5 号在 Z=1770 处规整回填于 6 号顶面 (总高 2450 <= 2585)
	t.Run("REAL-TEST-014_PartialStack_TopLocalReplacement_2For4", func(t *testing.T) {
		shortBox := model.ContainerType{
			Name: "SHORT-40HQ-BAY", LengthMm: 1450, WidthMm: 1500, HeightMm: 2698,
			DoorWidthMm: 1480, DoorHeightMm: 2585, MaxWeightKg: 10000, LoadingMode: "DOOR",
		}
		items := []model.OrderItem{
			{
				Code: "SKU-6", Name: "KDE18VT", LengthMm: 1260, WidthMm: 710, HeightMm: 885,
				Quantity: 4, WeightKg: f64ptr(120), MaxLoadKg: f64ptr(500), LevelTag: model.LevelAny,
				Orientations: []model.Orientation{model.OrientXYZ, model.OrientYXZ}, Priority: model.PriorityNormal,
			},
			{
				Code: "SKU-5", Name: "KM295FE", LengthMm: 650, WidthMm: 620, HeightMm: 680,
				Quantity: 4, WeightKg: f64ptr(40), MaxLoadKg: f64ptr(200), LevelTag: model.LevelAny,
				Orientations: []model.Orientation{model.OrientXYZ, model.OrientYXZ}, Priority: model.PriorityNormal,
			},
		}
		expanded, _ := preprocessItems(shortBox, r, items)
		out, ok := decodeHybridSingleContainer(context.Background(), shortBox, r, expanded, "VOLUME", ProfileWidthBalanced, 12)
		if !ok {
			t.Fatalf("hybrid decode failed")
		}
		if len(out.placements) != 8 || len(out.unplaced) != 0 {
			t.Fatalf("expected all 8 items placed (4x SKU-6 bottom 2 layers + 4x SKU-5 on top at Z=1770), got placed=%d unplaced=%d", len(out.placements), len(out.unplaced))
		}
		rep := validator.ValidatePlan(shortBox, r, out.placements, items)
		if !rep.Valid {
			t.Fatalf("partial stack top replacement plan invalid: %+v", rep.Issues)
		}
		top5Count := 0
		for _, p := range out.placements {
			if p.ItemCode == "SKU-5" && p.Z == 1770 {
				top5Count++
			}
		}
		if top5Count != 4 {
			t.Fatalf("expected all 4 SKU-5 placed on top of 2-layer SKU-6 at Z=1770, got %d", top5Count)
		}
	})
}

func TestReal001HybridWidthPatternSolveQuality(t *testing.T) {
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

	res, err := Solve(context.Background(), SolveRequest{
		Container: c,
		Rules:     model.DefaultRuleConfig(),
		Items:     ord.Items,
		Params: model.SolveParams{
			Mode: "SINGLE", Objective: "VOLUME", MaxContainers: 1,
			BudgetMode: "EVALUATIONS", MaxEvaluations: 16, Seed: "20261220",
			BlockBuild: true, MaxItemsPerStep: 12,
		},
	})
	if err != nil {
		t.Fatalf("REAL-001 hybrid solve failed: %v", err)
	}
	if !res.Report.Valid {
		t.Fatalf("REAL-001 hybrid solve invalid: %+v", res.Report.Issues)
	}
	if res.TotalPlaced+res.TotalUnplaced != 182 {
		t.Fatalf("quantity conservation violated: placed=%d unplaced=%d", res.TotalPlaced, res.TotalUnplaced)
	}
	if res.TotalUtil < 0.72 {
		t.Fatalf("expected REAL-001 utilization >= 72%%, got %.2f%% (placed=%d)", res.TotalUtil*100, res.TotalPlaced)
	}
	t.Logf("REAL-001 hybrid result: placed=%d/182, util=%.2f%%, steps=%d, stop=%s, alts=%d",
		res.TotalPlaced, res.TotalUtil*100, res.Plans[0].Summary.StepCount, res.StopReason, len(res.Alternatives))

	if len(res.Alternatives) < 2 {
		t.Fatalf("expected at least 2 distinct strategy alternatives for multi-SKU REAL-001, got %d", len(res.Alternatives))
	}
	foundSameModel := false
	var maxUtilRate float64
	var sameModelUtil float64
	for _, alt := range res.Alternatives {
		if !alt.Report.Valid {
			t.Fatalf("alternative %s invalid: %+v", alt.StrategyCode, alt.Report.Issues)
		}
		if alt.TotalPlaced+alt.TotalUnplaced != 182 {
			t.Fatalf("alternative %s quantity conservation violated: placed=%d unplaced=%d", alt.StrategyCode, alt.TotalPlaced, alt.TotalUnplaced)
		}
		t.Logf("  ALT [%s] %s: util=%.2f%%, placed=%d/182, sameModelStack=%.1f%%, steps=%d",
			alt.StrategyCode, alt.StrategyLabel, alt.TotalUtil*100, alt.TotalPlaced, alt.SameModelStackRate*100, alt.Plans[0].Summary.StepCount)
		if alt.StrategyCode == "MAX_UTIL" {
			maxUtilRate = alt.TotalUtil
		}
		if alt.StrategyCode == "SAME_MODEL" {
			foundSameModel = true
			sameModelUtil = alt.TotalUtil
			if alt.HasVerticalStack && alt.SameModelStackRate < 0.999 {
				t.Fatalf("SAME_MODEL alternative must enforce 100%% same-model vertical stacking, got %.2f%%", alt.SameModelStackRate*100)
			}
		}
	}
	if !foundSameModel {
		t.Fatalf("expected SAME_MODEL alternative in REAL-001 solve result")
	}
	if maxUtilRate+1e-6 < sameModelUtil {
		t.Fatalf("expected MAX_UTIL (%.2f%%) >= SAME_MODEL (%.2f%%)", maxUtilRate*100, sameModelUtil*100)
	}

	// 实测对比 2：开启允许箱内举升（AllowLiftInsideDoor=true，单件过门、箱内按 2698mm 内高堆叠，允许 6 号 885×3=2655mm）
	liftRules := model.DefaultRuleConfig()
	liftRules.AllowLiftInsideDoor = true
	resLift, err := Solve(context.Background(), SolveRequest{
		Container: c,
		Rules:     liftRules,
		Items:     ord.Items,
		Params: model.SolveParams{
			Mode: "SINGLE", Objective: "VOLUME", MaxContainers: 1,
			BudgetMode: "EVALUATIONS", MaxEvaluations: 28, Seed: "20261220",
			BlockBuild: true, MaxItemsPerStep: 12,
		},
	})
	if err != nil {
		t.Fatalf("REAL-001 lift-inside solve failed: %v", err)
	}
	if !resLift.Report.Valid {
		t.Fatalf("REAL-001 lift-inside solve invalid: %+v", resLift.Report.Issues)
	}
	if resLift.TotalPlaced+resLift.TotalUnplaced != 182 {
		t.Fatalf("lift-inside quantity conservation violated: placed=%d unplaced=%d", resLift.TotalPlaced, resLift.TotalUnplaced)
	}
	t.Logf("REAL-001 lift-inside (2698mm) result: placed=%d/182, util=%.2f%%, steps=%d, stop=%s, alts=%d",
		resLift.TotalPlaced, resLift.TotalUtil*100, resLift.Plans[0].Summary.StepCount, resLift.StopReason, len(resLift.Alternatives))
	for _, alt := range resLift.Alternatives {
		if !alt.Report.Valid {
			t.Fatalf("lift-inside alternative %s invalid: %+v", alt.StrategyCode, alt.Report.Issues)
		}
		if alt.TotalPlaced+alt.TotalUnplaced != 182 {
			t.Fatalf("lift-inside alternative %s quantity conservation violated", alt.StrategyCode)
		}
		// 检查是否有货物实际利用了箱内举升高度 (> 2585mm 且 <= 2698mm)
		maxTopZ := 0
		for _, p := range alt.Plans[0].Placements {
			if p.Z+p.H > maxTopZ {
				maxTopZ = p.Z + p.H
			}
		}
		t.Logf("  LIFT ALT [%s] %s: util=%.2f%%, placed=%d/182, sameModelStack=%.1f%%, steps=%d, maxTopZ=%dmm",
			alt.StrategyCode, alt.StrategyLabel, alt.TotalUtil*100, alt.TotalPlaced, alt.SameModelStackRate*100, alt.Plans[0].Summary.StepCount, maxTopZ)
	}
}

func TestAllowLiftInsideDoorValidation(t *testing.T) {
	c := make40HQ()
	// 3 层 6 号货物：885×3 = 2655mm（超过门高 2585mm，但单件 885 <= 2585 且总高 2655 <= 2698）
	threeLayer6 := []model.Placement{
		{ID: "SKU6-01", ItemCode: "SKU6", ItemNo: 1, X: 0, Y: 0, Z: 0, L: 1260, W: 710, H: 885, Orient: model.OrientXYZ, LevelTag: model.LevelAny, Priority: model.PriorityNormal, Seq: 1, Step: 1},
		{ID: "SKU6-02", ItemCode: "SKU6", ItemNo: 2, X: 0, Y: 0, Z: 885, L: 1260, W: 710, H: 885, Orient: model.OrientXYZ, LevelTag: model.LevelAny, Priority: model.PriorityNormal, Seq: 2, Step: 1},
		{ID: "SKU6-03", ItemCode: "SKU6", ItemNo: 3, X: 0, Y: 0, Z: 1770, L: 1260, W: 710, H: 885, Orient: model.OrientXYZ, LevelTag: model.LevelAny, Priority: model.PriorityNormal, Seq: 3, Step: 1},
	}

	// 1. 默认关闭箱内举升：必须报 E09
	strictRules := model.DefaultRuleConfig()
	repStrict := validator.ValidatePlan(c, strictRules, threeLayer6, nil)
	if repStrict.Valid {
		t.Fatalf("expected E09 failure when AllowLiftInsideDoor=false")
	}

	// 2. 开启允许箱内举升：3 层 6 号合法通过（单件 710<=2340, 885<=2585, 总高 2655<=2698）
	liftRules := model.DefaultRuleConfig()
	liftRules.AllowLiftInsideDoor = true
	repLift := validator.ValidatePlan(c, liftRules, threeLayer6, nil)
	if !repLift.Valid {
		t.Fatalf("expected 3-layer 885mm valid when AllowLiftInsideDoor=true, got issues: %+v", repLift.Issues)
	}

	// 3. 即使开启箱内举升，单件本身高于门高（2600 > 2585）仍必须报 E09
	tallSingle := []model.Placement{
		{ID: "TALL-01", ItemCode: "TALL", ItemNo: 1, X: 0, Y: 0, Z: 0, L: 1000, W: 1000, H: 2600, Orient: model.OrientXYZ, LevelTag: model.LevelAny, Priority: model.PriorityNormal, Seq: 1, Step: 1},
	}
	repTall := validator.ValidatePlan(c, liftRules, tallSingle, nil)
	if repTall.Valid {
		t.Fatalf("expected E09 failure when single item H=2600 > DoorHeight=2585 even with AllowLiftInsideDoor=true")
	}
}

func TestReal002HybridWidthPatternSolveQuality(t *testing.T) {
	baseDir := filepath.Join("..", "..", "testdata", "real-world", "REAL-002")
	cRaw, err := os.ReadFile(filepath.Join(baseDir, "container.json"))
	if err != nil {
		t.Fatalf("read REAL-002 container.json: %v", err)
	}
	oRaw, err := os.ReadFile(filepath.Join(baseDir, "order.json"))
	if err != nil {
		t.Fatalf("read REAL-002 order.json: %v", err)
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

	logAlts := func(tag string, res *SolveResult) {
		t.Logf("REAL-002 [%s]: placed=%d/205, util=%.2f%%, steps=%d, stop=%s, alts=%d",
			tag, res.TotalPlaced, res.TotalUtil*100, res.Plans[0].Summary.StepCount, res.StopReason, len(res.Alternatives))
		for _, alt := range res.Alternatives {
			if !alt.Report.Valid {
				t.Fatalf("REAL-002 [%s] alt %s invalid: %+v", tag, alt.StrategyCode, alt.Report.Issues)
			}
			if alt.TotalPlaced+alt.TotalUnplaced != 205 {
				t.Fatalf("REAL-002 [%s] alt %s quantity conservation violated: placed=%d unplaced=%d",
					tag, alt.StrategyCode, alt.TotalPlaced, alt.TotalUnplaced)
			}
			ps := append([]model.Placement(nil), alt.Plans[0].Placements...)
			sort.SliceStable(ps, func(i, j int) bool {
				if ps[i].Z != ps[j].Z {
					return ps[i].Z < ps[j].Z
				}
				if ps[i].X != ps[j].X {
					return ps[i].X < ps[j].X
				}
				return ps[i].Y < ps[j].Y
			})
			lnoByID := make(map[string]int, len(ps))
			layerCnt := make(map[int]int)
			skuCnt := make(map[string]int)
			orientCnt := make(map[string]int)
			maxTopZ := 0
			for i, p := range ps {
				if p.Z+p.H > maxTopZ {
					maxTopZ = p.Z + p.H
				}
				skuCnt[p.ItemCode]++
				orientCnt[fmt.Sprintf("%s(%s:%dx%d)", p.GroupCode, p.Orient, p.L, p.W)]++
				if p.Z <= 1 {
					lnoByID[p.ID] = 1
				} else {
					maxSup := 0
					for j := 0; j < i; j++ {
						b := ps[j]
						if absInt((b.Z+b.H)-p.Z) <= 1 &&
							b.X < p.X+p.L && b.X+b.L > p.X &&
							b.Y < p.Y+p.W && b.Y+b.W > p.Y {
							if lnoByID[b.ID] > maxSup {
								maxSup = lnoByID[b.ID]
							}
						}
					}
					if maxSup > 0 {
						lnoByID[p.ID] = maxSup + 1
					} else {
						lnoByID[p.ID] = 1
					}
				}
				layerCnt[lnoByID[p.ID]]++
			}
			var skuParts []string
			for _, it := range ord.Items {
				skuParts = append(skuParts, fmt.Sprintf("%s:%d/%d", it.Code, skuCnt[it.Code], it.Quantity))
			}
			var oriParts []string
			for k, v := range orientCnt {
				oriParts = append(oriParts, fmt.Sprintf("%s=%d", k, v))
			}
			sort.Strings(oriParts)
			t.Logf("  ALT [%s] %s: util=%.2f%%, placed=%d/205, layers=[L1=%d,L2=%d,L3=%d,L4=%d], sameModel=%.1f%%, steps=%d, maxTopZ=%dmm",
				alt.StrategyCode, alt.StrategyLabel, alt.TotalUtil*100, alt.TotalPlaced,
				layerCnt[1], layerCnt[2], layerCnt[3], layerCnt[4],
				alt.SameModelStackRate*100, alt.Plans[0].Summary.StepCount, maxTopZ)
			t.Logf("    SKUs: %s | Orients: %s", strings.Join(skuParts, ", "), strings.Join(oriParts, ", "))
		}
	}

	resStrict, err := Solve(context.Background(), SolveRequest{
		Container: c,
		Rules:     model.DefaultRuleConfig(),
		Items:     ord.Items,
		Params: model.SolveParams{
			Mode: "SINGLE", Objective: "VOLUME", MaxContainers: 1,
			BudgetMode: "EVALUATIONS", MaxEvaluations: 30, Seed: "20261220",
			BlockBuild: true, MaxItemsPerStep: 12,
		},
	})
	if err != nil {
		t.Fatalf("REAL-002 strict solve failed: %v", err)
	}
	if !resStrict.Report.Valid {
		t.Fatalf("REAL-002 strict solve invalid: %+v", resStrict.Report.Issues)
	}
	if resStrict.TotalPlaced+resStrict.TotalUnplaced != 205 {
		t.Fatalf("REAL-002 strict quantity conservation violated")
	}
	if resStrict.TotalPlaced < 203 || resStrict.TotalUtil < 0.789 {
		t.Fatalf("expected REAL-002 strict >= 203 items & >= 78.9%% util, got placed=%d util=%.2f%%", resStrict.TotalPlaced, resStrict.TotalUtil*100)
	}
	logAlts("STRICT_2585", resStrict)
}
