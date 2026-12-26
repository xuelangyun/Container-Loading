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

func independentAuditPlacements(t *testing.T, tag string, c model.ContainerType, r model.RuleConfig, ps []model.Placement) string {
	t.Helper()
	oob, ovl, supLT75, supLT30, doorExc := 0, 0, 0, 0, 0
	maxX, maxY, maxZ := 0, 0, 0
	minSup := 1.0
	for i, a := range ps {
		if a.X < 0 || a.Y < 0 || a.Z < 0 || a.X+a.L > c.LengthMm || a.Y+a.W > c.WidthMm || a.Z+a.H > c.HeightMm {
			oob++
		}
		if a.Z+a.H > c.DoorHeightMm || 2*a.Y < c.WidthMm-c.DoorWidthMm || 2*(a.Y+a.W) > c.WidthMm+c.DoorWidthMm {
			doorExc++
		}
		if a.X+a.L > maxX {
			maxX = a.X + a.L
		}
		if a.Y+a.W > maxY {
			maxY = a.Y + a.W
		}
		if a.Z+a.H > maxZ {
			maxZ = a.Z + a.H
		}
		for j := i + 1; j < len(ps); j++ {
			b := ps[j]
			if a.X < b.X+b.L && a.X+a.L > b.X &&
				a.Y < b.Y+b.W && a.Y+a.W > b.Y &&
				a.Z < b.Z+b.H && a.Z+a.H > b.Z {
				ovl++
			}
		}
		if a.Z > 0 {
			var rs []validator.Rect2D
			for j, b := range ps {
				if i == j {
					continue
				}
				dz := (b.Z + b.H) - a.Z
				if dz >= -r.ToleranceMm && dz <= r.ToleranceMm {
					x1 := maxInt(a.X, b.X)
					x2 := minInt(a.X+a.L, b.X+b.L)
					y1 := maxInt(a.Y, b.Y)
					y2 := minInt(a.Y+a.W, b.Y+b.W)
					if x2 > x1 && y2 > y1 {
						rs = append(rs, validator.Rect2D{X1: x1, Y1: y1, X2: x2, Y2: y2})
					}
				}
			}
			sr := float64(validator.UnionRectArea(rs)) / float64(int64(a.L)*int64(a.W))
			if sr < minSup {
				minSup = sr
			}
			if sr < 0.75-1e-9 {
				supLT75++
			}
			if sr < 0.30-1e-9 {
				supLT30++
			}
		}
	}
	if oob > 0 || ovl > 0 || supLT30 > 0 {
		t.Fatalf("%s independent audit FAILED: oob=%d ovl=%d supLT30=%d", tag, oob, ovl, supLT30)
	}
	if !r.RelaxedLayout && supLT75 > 0 {
		t.Fatalf("%s strict independent audit FAILED: supLT75=%d", tag, supLT75)
	}
	return fmt.Sprintf("oob=%d ovl=%d minSup=%.1f%%(<75:%d) doorExc=%d max=(%d,%d,%d)",
		oob, ovl, minSup*100, supLT75, doorExc, maxX, maxY, maxZ)
}

func std20GP() model.ContainerType {
	return model.ContainerType{
		Name:         "20GP",
		LengthMm:     5898,
		WidthMm:      2352,
		HeightMm:     2393,
		DoorWidthMm:  2340,
		DoorHeightMm: 2280,
		MaxWeightKg:  28200,
		LoadingMode:  "DOOR",
	}
}

func std40HQ() model.ContainerType {
	return model.ContainerType{
		Name:         "40HQ",
		LengthMm:     12032,
		WidthMm:      2352,
		HeightMm:     2698,
		DoorWidthMm:  2340,
		DoorHeightMm: 2585,
		MaxWeightKg:  26480,
		LoadingMode:  "DOOR",
	}
}

func horizItem(code string, l, w, h, qty int, group string) model.OrderItem {
	return model.OrderItem{
		Code:         code,
		Name:         code,
		LengthMm:     l,
		WidthMm:      w,
		HeightMm:     h,
		Quantity:     qty,
		LevelTag:     model.LevelAny,
		Orientations: []model.Orientation{model.OrientXYZ, model.OrientYXZ},
		Priority:     model.PriorityNormal,
		GroupCode:    group,
	}
}

func TestRelaxedLayoutValidatorGate(t *testing.T) {
	c := std40HQ()
	relaxed := buildRelaxedRules(model.DefaultRuleConfig())

	// 1. 3 层 885mm (总高 2655mm > 门高 2585mm) + 顶部跨列 45% 搭接 + 非直推顺序
	ps := []model.Placement{
		{ID: "A-01", ItemCode: "A", ItemNo: 1, X: 0, Y: 0, Z: 0, L: 1260, W: 710, H: 885, Orient: model.OrientXYZ, LevelTag: model.LevelAny, Seq: 1, Step: 1},
		{ID: "A-02", ItemCode: "A", ItemNo: 2, X: 0, Y: 0, Z: 885, L: 1260, W: 710, H: 885, Orient: model.OrientXYZ, LevelTag: model.LevelAny, Seq: 2, Step: 2},
		{ID: "A-03", ItemCode: "A", ItemNo: 3, X: 0, Y: 0, Z: 1770, L: 1260, W: 710, H: 885, Orient: model.OrientXYZ, LevelTag: model.LevelAny, Seq: 3, Step: 3},
		// 跨列 50% 搭接在 A-01 上（超出 Y 边缘一半，50% >= 30%）
		{ID: "B-01", ItemCode: "B", ItemNo: 1, X: 1260, Y: 0, Z: 0, L: 600, W: 600, H: 885, Orient: model.OrientXYZ, LevelTag: model.LevelAny, Seq: 4, Step: 4},
		{ID: "B-02", ItemCode: "B", ItemNo: 2, X: 1260, Y: 300, Z: 885, L: 600, W: 600, H: 600, Orient: model.OrientXYZ, LevelTag: model.LevelAny, Seq: 5, Step: 5},
	}

	strictRep := validator.ValidatePlan(c, model.DefaultRuleConfig(), ps, nil)
	if strictRep.Valid {
		t.Fatalf("expected strict validator to reject E09/E03/E10 violations")
	}

	relaxedRep := validator.ValidatePlan(c, relaxed, ps, nil)
	if !relaxedRep.Valid {
		t.Fatalf("expected relaxed validator to pass with warnings only, got issues: %+v", relaxedRep.Issues)
	}
	if relaxedRep.WarningCount < 2 {
		t.Fatalf("expected warnings for E09/W07 in relaxed mode, got %+v", relaxedRep.Issues)
	}

	// 2. 重叠穿模 (E02) 即使在 RelaxedLayout 下也必须严厉拦截
	overlapPs := append(append([]model.Placement(nil), ps...), model.Placement{
		ID: "C-01", ItemCode: "C", ItemNo: 1, X: 100, Y: 100, Z: 0, L: 500, W: 500, H: 500, Orient: model.OrientXYZ, LevelTag: model.LevelAny, Seq: 6, Step: 6,
	})
	overlapRep := validator.ValidatePlan(c, relaxed, overlapPs, nil)
	if overlapRep.Valid {
		t.Fatalf("expected E02 overlap to remain hard ERROR in relaxed mode")
	}

	// 3. 悬空 (<30% 支撑) 也必须拦截
	floatPs := []model.Placement{
		{ID: "A-01", ItemCode: "A", ItemNo: 1, X: 0, Y: 0, Z: 0, L: 500, W: 500, H: 500, Orient: model.OrientXYZ, LevelTag: model.LevelAny, Seq: 1, Step: 1},
		{ID: "A-02", ItemCode: "A", ItemNo: 2, X: 400, Y: 0, Z: 500, L: 500, W: 500, H: 500, Orient: model.OrientXYZ, LevelTag: model.LevelAny, Seq: 2, Step: 2}, // 20% 支撑
	}
	floatRep := validator.ValidatePlan(c, relaxed, floatPs, nil)
	if floatRep.Valid {
		t.Fatalf("expected <30%% support to be rejected even in relaxed mode")
	}
}

func TestMixedOrientSuperBlockAndAsymDualLane(t *testing.T) {
	c40 := std40HQ()
	relaxed := buildRelaxedRules(model.DefaultRuleConfig())
	bounds := computeEffectiveBounds(c40, relaxed)

	// 1. 验证 0°/90° 混向整宽超块检测：675×515×570 (3×515+1×675=2220mm=94.4%) 与 1040×640×790 (2×640+1×1040=2320mm=98.6%)
	for _, tc := range []struct {
		name      string
		l, w, h   int
		qty       int
		minWUtil  float64
	}{
		{"175002_675x515", 675, 515, 570, 52, 0.94},
		{"175014_1040x640", 1040, 640, 790, 29, 0.98},
		{"174958_485x430", 485, 430, 515, 80, 0.96},
		{"175005_980x600", 980, 600, 830, 60, 0.92},
	} {
		items := []model.OrderItem{horizItem(tc.name, tc.l, tc.w, tc.h, tc.qty, "1")}
		exp, _ := preprocessItems(c40, relaxed, items)
		groups, _ := buildGeometryGroups(exp, bounds, "VOLUME")
		blk, _, wUtil, ok := findBestMixedOrientFWBlock(groups[0], bounds.maxY-bounds.minY, bounds.maxZ-bounds.minZ, bounds.maxX-bounds.minX, false)
		if !ok || !blk.isMixed || wUtil < tc.minWUtil {
			t.Fatalf("%s: expected mixed-orient FW block with wUtil>=%.2f, got ok=%v wUtil=%.3f blk=%+v", tc.name, tc.minWUtil, ok, wUtil, blk)
		}
		t.Logf("mixed FW %s: wUtil=%.1f%%, layers=%d, reps=%d, unitDepth=%dmm, lanes=%+v",
			tc.name, wUtil*100, blk.layers, blk.reps, blk.unitDepth, blk.lanes)
	}

	// 2. 验证非对称双车道左宽检测：1260+1000=2260mm (53.6% + 42.5% = 96.1%)
	asymItems := []model.OrderItem{
		horizItem("KDE12VT", 1260, 710, 885, 40, "1"),
		horizItem("E8800TN", 1000, 550, 745, 31, "2"),
	}
	expAsym, _ := preprocessItems(c40, relaxed, asymItems)
	asymGroups, _ := buildGeometryGroups(expAsym, bounds, "VOLUME")
	pols := buildDualLanePolicies(asymGroups, bounds)
	foundAsym := false
	for _, p := range pols {
		if p.allowAsymLeft && p.leftTargetMaxW >= 1240 && p.leftTargetMaxW <= 1280 {
			foundAsym = true
			break
		}
	}
	if !foundAsym {
		t.Fatalf("expected asymmetric dual-lane policy with leftTargetMaxW around 1260mm")
	}
}

func TestDocsPicBenchmarkComparison(t *testing.T) {
	type picCase struct {
		name      string
		container model.ContainerType
		items     []model.OrderItem
		picQty    int
		picNote   string
	}
	cases := []picCase{
		{
			name:      "PIC-174854 (20GP 83件)",
			container: std20GP(),
			items: []model.OrderItem{
				horizItem("G250i", 1000, 650, 810, 5, "1"),
				horizItem("E8800", 780, 570, 760, 78, "2"),
			},
			picQty:  83,
			picNote: "人工图 83/83 件 (~87.3%)",
		},
		{
			name:      "PIC-174948 (20GP 4层 116件)",
			container: std20GP(),
			items: []model.OrderItem{
				horizItem("KM178FE", 485, 430, 515, 22, "1"),
				horizItem("KDP20EX", 610, 525, 720, 33, "2"),
				horizItem("KDP30EX", 590, 505, 700, 24, "3"),
				horizItem("KDP40EX", 675, 505, 750, 25, "4"),
				horizItem("KDP30THEX", 670, 520, 780, 2, "5"),
				horizItem("KDE9800T3", 1100, 640, 840, 10, "6"),
			},
			picQty:  116,
			picNote: "人工图 113+3=116 件 (~83.8%)",
		},
		{
			name:      "PIC-174954 (40HQ 4层 220件)",
			container: std40HQ(),
			items: []model.OrderItem{
				horizItem("KDE7000E3", 760, 505, 710, 40, "4"),
				horizItem("KDE7000E", 760, 505, 710, 140, "4"),
				horizItem("KDE7000T3", 960, 565, 770, 10, "6"),
				horizItem("KDE4000E", 675, 515, 570, 30, "1"),
			},
			picQty:  220,
			picNote: "人工图 220/220 件 (~77.5%)",
		},
		{
			name:      "PIC-174958 (40HQ 5层 265件)",
			container: std40HQ(),
			items: []model.OrderItem{
				horizItem("KM178F", 485, 430, 515, 50, "1"),
				horizItem("KM178", 485, 430, 515, 30, "1"),
				horizItem("KM186", 530, 520, 565, 60, "2"),
				horizItem("KM192F", 530, 520, 565, 15, "2"),
				horizItem("KM192", 530, 520, 565, 20, "2"),
				horizItem("KDE7000T", 960, 565, 770, 90, "9"),
			},
			picQty:  265,
			picNote: "人工图 265/265 件 (~79.9%)",
		},
		{
			name:      "PIC-175002 (40HQ 混向4层 196件)",
			container: std40HQ(),
			items: []model.OrderItem{
				horizItem("KDE7000T", 960, 565, 770, 46, "9"),
				horizItem("KDE7000T3", 960, 565, 770, 40, "9"),
				horizItem("KDE7000E", 760, 505, 710, 28, "3"),
				horizItem("KDE7000", 760, 505, 710, 20, "3"),
				horizItem("KDE8800HTN", 960, 550, 855, 10, "8"),
				horizItem("KDE4000E", 675, 515, 570, 32, "4"),
				horizItem("KDE2500X", 675, 515, 570, 20, "4"),
			},
			picQty:  196,
			picNote: "人工图 180+16=196 件 (~83.6%)",
		},
		{
			name:      "PIC-175010 (40HQ 非对称+E09 111件)",
			container: std40HQ(),
			items: []model.OrderItem{
				horizItem("KDE10VT", 1260, 710, 885, 20, "1"),
				horizItem("KDE12VT", 1260, 710, 885, 20, "1"),
				horizItem("KDE12ST", 1280, 730, 860, 10, "2"),
				horizItem("KDE6500T", 970, 565, 770, 30, "7"),
				horizItem("E8800TN", 1000, 550, 745, 31, "10"),
			},
			picQty:  111,
			picNote: "人工图 111/111 件 (~85.2%, 含885×3超门高)",
		},
		{
			name:      "PIC-175014 (40HQ 混向收尾 141件)",
			container: std40HQ(),
			items: []model.OrderItem{
				horizItem("KDE6500TN", 960, 565, 770, 80, "9"),
				horizItem("KDE8800HTN", 960, 550, 855, 32, "8"),
				horizItem("E8800T", 1040, 640, 790, 15, "3"),
				horizItem("E7800T", 1040, 640, 790, 14, "3"),
			},
			picQty:  141,
			picNote: "人工图 129+12=141 件 (~82.7%)",
		},
	}

	for _, tc := range cases {
		res, err := Solve(context.Background(), SolveRequest{
			Container: tc.container,
			Rules:     model.DefaultRuleConfig(),
			Items:     tc.items,
			Params: model.SolveParams{
				Mode: "SINGLE", Objective: "VOLUME", MaxContainers: 1,
				BudgetMode: "EVALUATIONS", MaxEvaluations: 25, Seed: "20261225",
				BlockBuild: true, MaxItemsPerStep: 12,
			},
		})
		if err != nil {
			t.Fatalf("%s solve failed: %v", tc.name, err)
		}
		if !res.Report.Valid {
			t.Fatalf("%s strict primary invalid: %+v", tc.name, res.Report.Issues)
		}
		var freeAlt *AlternativeSolution
		for i := range res.Alternatives {
			alt := &res.Alternatives[i]
			if !alt.Report.Valid {
				t.Fatalf("%s alt %s invalid: %+v", tc.name, alt.StrategyCode, alt.Report.Issues)
			}
			if alt.TotalPlaced+alt.TotalUnplaced != tc.picQty {
				t.Fatalf("%s alt %s qty mismatch: placed=%d unplaced=%d want=%d",
					tc.name, alt.StrategyCode, alt.TotalPlaced, alt.TotalUnplaced, tc.picQty)
			}
			evalR := model.DefaultRuleConfig()
			if alt.Rules != nil {
				evalR = *alt.Rules
			}
			aud := independentAuditPlacements(t, tc.name+"["+alt.StrategyCode+"]", tc.container, evalR, alt.Plans[0].Placements)
			var unpParts []string
			for _, u := range alt.Unplaced {
				unpParts = append(unpParts, fmt.Sprintf("%s:%d", u.ItemCode, u.Quantity))
			}
			sort.Strings(unpParts)
			var warnParts []string
			for _, iss := range alt.Report.Issues {
				if iss.Code != "W01" {
					warnParts = append(warnParts, fmt.Sprintf("%s(%d)", iss.Code, len(iss.ItemIDs)))
				}
			}
			if alt.StrategyCode == "MAX_UTIL" || alt.StrategyCode == "FREE_LAYOUT" || alt.StrategyCode == "FREE_LAYOUT_COUNT" || alt.StrategyCode == "MAX_COUNT" {
				t.Logf("  %s [%s] %d/%d (%.2f%%) | %s | unp=[%s] warns=[%s]",
					tc.name, alt.StrategyCode, alt.TotalPlaced, tc.picQty, alt.TotalUtil*100,
					aud, strings.Join(unpParts, ","), strings.Join(warnParts, ","))
			}
			if alt.StrategyCode == "FREE_LAYOUT" {
				freeAlt = alt
			}
		}
		if freeAlt != nil {
			t.Logf("%-34s | 严格=%3d/%d (%.2f%%) | FREE_LAYOUT=%3d/%d (%.2f%%, warns=%d) | %s",
				tc.name, res.TotalPlaced, tc.picQty, res.TotalUtil*100,
				freeAlt.TotalPlaced, tc.picQty, freeAlt.TotalUtil*100, freeAlt.Report.WarningCount, tc.picNote)
		} else {
			t.Logf("%-34s | 严格=%3d/%d (%.2f%%) | FREE_LAYOUT=未需额外放宽(严格已达上限) | %s",
				tc.name, res.TotalPlaced, tc.picQty, res.TotalUtil*100, tc.picNote)
		}
	}

	// 顺带独立审计 REAL-001 与 REAL-002
	for _, rid := range []string{"REAL-001", "REAL-002"} {
		base := filepath.Join("..", "..", "testdata", "real-world", rid)
		cRaw, err := os.ReadFile(filepath.Join(base, "container.json"))
		if err != nil {
			continue
		}
		oRaw, err := os.ReadFile(filepath.Join(base, "order.json"))
		if err != nil {
			continue
		}
		var c model.ContainerType
		var ord struct {
			Items []model.OrderItem `json:"items"`
		}
		_ = json.Unmarshal(cRaw, &c)
		_ = json.Unmarshal(oRaw, &ord)
		totalQ := 0
		for _, it := range ord.Items {
			totalQ += it.Quantity
		}
		res, err := Solve(context.Background(), SolveRequest{
			Container: c,
			Rules:     model.DefaultRuleConfig(),
			Items:     ord.Items,
			Params: model.SolveParams{
				Mode: "SINGLE", Objective: "VOLUME", MaxContainers: 1,
				BudgetMode: "EVALUATIONS", MaxEvaluations: 30, Seed: "20261225",
				BlockBuild: true, MaxItemsPerStep: 12,
			},
		})
		if err != nil {
			t.Fatalf("%s solve err: %v", rid, err)
		}
		for _, alt := range res.Alternatives {
			evalR := model.DefaultRuleConfig()
			if alt.Rules != nil {
				evalR = *alt.Rules
			}
			aud := independentAuditPlacements(t, rid+"["+alt.StrategyCode+"]", c, evalR, alt.Plans[0].Placements)
			var unpParts []string
			for _, u := range alt.Unplaced {
				unpParts = append(unpParts, fmt.Sprintf("%s:%d", u.ItemCode, u.Quantity))
			}
			sort.Strings(unpParts)
			t.Logf("  %s [%s] %d/%d (%.2f%%) | %s | unp=[%s]",
				rid, alt.StrategyCode, alt.TotalPlaced, totalQ, alt.TotalUtil*100, aud, strings.Join(unpParts, ","))
		}
	}
}
