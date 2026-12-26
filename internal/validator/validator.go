package validator

import (
	"fmt"
	"math"
	"sort"
	"strings"

	"container-packing/internal/model"
)

// Rect2D 表示二维轴对齐矩形 [X1, X2] x [Y1, Y2]。
type Rect2D struct {
	X1, Y1, X2, Y2 int
}

type pt2 struct {
	x, y float64
}

// ValidatePlan 对单个集装箱方案执行完整的 v2.0 独立约束校验（E01~E14、W01~W03）。
// items 可选；当提供订单原始货物快照时，额外执行 E06（允许朝向与原始尺寸匹配）与 E13（单箱数量上限与规格一致性）。
func ValidatePlan(container model.ContainerType, rules model.RuleConfig, placements []model.Placement, items []model.OrderItem) model.ValidationReport {
	if rules.MinSupportRatio <= 0 {
		rules.MinSupportRatio = 0.75
	}
	if rules.TopPolicy == "" {
		rules.TopPolicy = "NO_CARGO_ABOVE"
	}
	if rules.CogLimit.X <= 0 {
		rules.CogLimit.X = 0.10
	}
	if rules.CogLimit.Y <= 0 {
		rules.CogLimit.Y = 0.05
	}

	n := len(placements)
	ps := make([]model.Placement, n)
	for i := range placements {
		ps[i] = placements[i]
		ps[i].Normalize()
		if ps[i].ID == "" {
			ps[i].ID = fmt.Sprintf("P-%02d", i+1)
		}
	}

	itemMap := make(map[string]model.OrderItem, len(items))
	for _, it := range items {
		itCopy := it
		itCopy.Normalize()
		itemMap[itCopy.Code] = itCopy
	}

	issues := make([]model.Issue, 0)
	addErr := func(code string, ids []string, msg string, details map[string]any) {
		issues = append(issues, model.Issue{
			Code:    code,
			Level:   "ERROR",
			ItemIDs: ids,
			Message: msg,
			Details: details,
		})
	}
	addWarn := func(code string, ids []string, msg string, details map[string]any) {
		issues = append(issues, model.Issue{
			Code:    code,
			Level:   "WARNING",
			ItemIDs: ids,
			Message: msg,
			Details: details,
		})
	}
	// 自由极限参考模式下，将非几何底线约束（E04/E05/E07/E08/E09/E10/E12/E14）降级为 WARNING，
	// 仍完整保留风险记录，但仅以 E01/E02/E03(>=minSupportRatio)/E06/E11/E13 作为硬门禁。
	addPhys := func(code string, ids []string, msg string, details map[string]any) {
		if rules.RelaxedLayout {
			addWarn(code, ids, msg, details)
			return
		}
		addErr(code, ids, msg, details)
	}
	var relaxedBridgeIDs []string
	var relaxedBlockedIDs []string
	var relaxedDoorIDs []string
	var relaxedLateSupIDs []string

	tol := rules.ToleranceMm
	if tol < 0 {
		tol = 0
	}

	// ---------- E01: 边界检查 ----------
	minX := rules.ClearanceMm.Rear
	maxX := container.LengthMm
	minY := rules.ClearanceMm.Left
	maxY := container.WidthMm - rules.ClearanceMm.Right
	maxZ := container.HeightMm - rules.ClearanceMm.Top
	for i := range ps {
		p := ps[i]
		if p.L <= 0 || p.W <= 0 || p.H <= 0 ||
			p.X < minX || p.X+p.L > maxX ||
			p.Y < minY || p.Y+p.W > maxY ||
			p.Z < 0 || p.Z+p.H > maxZ {
			addErr("E01", []string{p.ID}, fmt.Sprintf("货物 %s 超出集装箱有效边界", p.ID), map[string]any{
				"x": p.X, "y": p.Y, "z": p.Z, "l": p.L, "w": p.W, "h": p.H,
			})
		}
	}

	// ---------- E02: 3D 正体积重叠检查 ----------
	for i := 0; i < n; i++ {
		a := ps[i]
		for j := i + 1; j < n; j++ {
			b := ps[j]
			if overlap1D(a.X, a.X+a.L, b.X, b.X+b.L) > 0 &&
				overlap1D(a.Y, a.Y+a.W, b.Y, b.Y+b.W) > 0 &&
				overlap1D(a.Z, a.Z+a.H, b.Z, b.Z+b.H) > 0 {
				addErr("E02", []string{a.ID, b.ID}, fmt.Sprintf("货物 %s 与 %s 发生体积重叠", a.ID, b.ID), nil)
			}
		}
	}

	// ---------- E06 & E13: 朝向与订单规格一致性 ----------
	seenUID := make(map[string]bool, n)
	placedByCode := make(map[string]int)
	for i := range ps {
		p := ps[i]
		if !model.IsValidOrientation(p.Orient) {
			addErr("E06", []string{p.ID}, fmt.Sprintf("货物 %s 朝向编码 %q 非法", p.ID, p.Orient), nil)
		}
		if p.ItemCode != "" {
			if p.ItemNo < 1 {
				addErr("E13", []string{p.ID}, fmt.Sprintf("货物 %s 的 itemNo 必须 >= 1", p.ID), nil)
			}
			key := fmt.Sprintf("%s#%d", p.ItemCode, p.ItemNo)
			if seenUID[key] {
				addErr("E13", []string{p.ID}, fmt.Sprintf("货物 %s 在箱内重复出现", p.ID), nil)
			}
			seenUID[key] = true
			placedByCode[p.ItemCode]++
		}
		if len(itemMap) > 0 {
			it, ok := itemMap[p.ItemCode]
			if !ok {
				addErr("E13", []string{p.ID}, fmt.Sprintf("货物 %s 不存在于订单明细中", p.ID), nil)
				continue
			}
			// 检查允许朝向及旋转后尺寸
			orientAllowed := false
			for _, ao := range it.Orientations {
				if ao == p.Orient {
					orientAllowed = true
					break
				}
			}
			el, ew, eh, validO := model.ApplyOrient(it.LengthMm, it.WidthMm, it.HeightMm, p.Orient)
			if !orientAllowed || !validO || el != p.L || ew != p.W || eh != p.H {
				addErr("E06", []string{p.ID}, fmt.Sprintf("货物 %s 朝向 %s 或旋转后尺寸(%d×%d×%d)与订单规格不符", p.ID, p.Orient, p.L, p.W, p.H), nil)
			}
			if p.LevelTag != it.LevelTag {
				addErr("E13", []string{p.ID}, fmt.Sprintf("货物 %s 层级标签 %s 与订单 %s 不一致", p.ID, p.LevelTag, it.LevelTag), nil)
			}
		}
	}
	if len(itemMap) > 0 {
		for code, cnt := range placedByCode {
			if it, ok := itemMap[code]; ok && cnt > it.Quantity {
				addErr("E13", []string{code}, fmt.Sprintf("货物 %s 已装数量 %d 超过订单数量 %d", code, cnt, it.Quantity), nil)
			}
		}
	}

	// ---------- 预计算支撑关系（供 E03, E05, E07, E10, E12 共享） ----------
	type supportEdge struct {
		supporterIdx int
		rect         Rect2D
		area         int64
	}
	supporters := make([][]supportEdge, n)
	for i := range ps {
		a := ps[i]
		if a.Z == 0 {
			continue
		}
		for j := range ps {
			if i == j {
				continue
			}
			b := ps[j]
			if absInt((b.Z+b.H)-a.Z) <= tol {
				rx1 := maxInt(a.X, b.X)
				rx2 := minInt(a.X+a.L, b.X+b.L)
				ry1 := maxInt(a.Y, b.Y)
				ry2 := minInt(a.Y+a.W, b.Y+b.W)
				if rx2 > rx1 && ry2 > ry1 {
					area := int64(rx2-rx1) * int64(ry2-ry1)
					supporters[i] = append(supporters[i], supportEdge{
						supporterIdx: j,
						rect:         Rect2D{X1: rx1, Y1: ry1, X2: rx2, Y2: ry2},
						area:         area,
					})
				}
			}
		}
	}

	// ---------- E03 (支撑率), E05 (BOTTOM), E10 (重心凸包), E12 (装载时支撑) ----------
	for i := range ps {
		a := ps[i]
		if a.Z == 0 {
			continue
		}
		edges := supporters[i]
		baseArea := float64(int64(a.L) * int64(a.W))
		rects := make([]Rect2D, len(edges))
		for k, e := range edges {
			rects[k] = e.rect
		}
		unionArea := float64(UnionRectArea(rects))
		ratio := 0.0
		if baseArea > 0 {
			ratio = unionArea / baseArea
		}
		if ratio+1e-9 < rules.MinSupportRatio {
			addErr("E03", []string{a.ID}, fmt.Sprintf("货物 %s 支撑率 %.2f%% 低于要求 %.2f%%", a.ID, ratio*100, rules.MinSupportRatio*100), map[string]any{
				"supportRatio": ratio, "minSupportRatio": rules.MinSupportRatio,
			})
		} else if rules.RelaxedLayout && ratio+1e-9 < 0.75 {
			relaxedBridgeIDs = append(relaxedBridgeIDs, a.ID)
		}

		// E05: BOTTOM 只能由地面或 BOTTOM 支撑
		if a.LevelTag == model.LevelBottom {
			badSup := make([]string, 0)
			for _, e := range edges {
				if ps[e.supporterIdx].LevelTag != model.LevelBottom {
					badSup = append(badSup, ps[e.supporterIdx].ID)
				}
			}
			if len(badSup) > 0 {
				addPhys("E05", append([]string{a.ID}, badSup...), fmt.Sprintf("BOTTOM 货物 %s 下方存在非 BOTTOM 支撑物", a.ID), nil)
			}
		}

		// E10: 底面中心在支撑凸包内
		if rules.RequireCogInSupport && len(edges) > 0 {
			pts := make([]pt2, 0, len(edges)*4)
			for _, e := range edges {
				pts = append(pts,
					pt2{float64(e.rect.X1), float64(e.rect.Y1)},
					pt2{float64(e.rect.X2), float64(e.rect.Y1)},
					pt2{float64(e.rect.X2), float64(e.rect.Y2)},
					pt2{float64(e.rect.X1), float64(e.rect.Y2)},
				)
			}
			hull := convexHull(pts)
			center := pt2{float64(a.X) + float64(a.L)/2.0, float64(a.Y) + float64(a.W)/2.0}
			if !pointInConvexPolygon(center, hull) {
				addPhys("E10", []string{a.ID}, fmt.Sprintf("货物 %s 底面中心位于支撑凸包之外", a.ID), nil)
			}
		}

		// E12: 装载时支撑（所有支撑物必须先于当前货物装入）
		if a.Seq > 0 {
			lateSup := make([]string, 0)
			for _, e := range edges {
				sup := ps[e.supporterIdx]
				if sup.Seq > 0 && sup.Seq >= a.Seq {
					lateSup = append(lateSup, sup.ID)
				}
			}
			if len(lateSup) > 0 {
				if rules.RelaxedLayout {
					relaxedLateSupIDs = append(relaxedLateSupIDs, a.ID)
				} else {
					addErr("E12", append([]string{a.ID}, lateSup...), fmt.Sprintf("货物 %s 装入时下方支撑物尚未就位", a.ID), nil)
				}
			}
		}
	}

	// ---------- E04: TOP 严格上方禁止（D20: NO_CARGO_ABOVE） ----------
	for i := range ps {
		a := ps[i]
		if a.LevelTag != model.LevelTop {
			continue
		}
		if rules.TopMustBeRaised && a.Z == 0 {
			addPhys("E04", []string{a.ID}, fmt.Sprintf("规则要求 TOP 货物 %s 不得置于地面", a.ID), nil)
		}
		for j := range ps {
			if i == j {
				continue
			}
			b := ps[j]
			if b.Z >= a.Z+a.H-tol &&
				overlap1D(a.X, a.X+a.L, b.X, b.X+b.L) > 0 &&
				overlap1D(a.Y, a.Y+a.W, b.Y, b.Y+b.W) > 0 {
				addPhys("E04", []string{a.ID, b.ID}, fmt.Sprintf("TOP 货物 %s 上方存在货物 %s", a.ID, b.ID), nil)
			}
		}
	}

	// ---------- E07: 多层累计承压校验 ----------
	orderDesc := make([]int, n)
	for i := range orderDesc {
		orderDesc[i] = i
	}
	sort.Slice(orderDesc, func(a, b int) bool {
		ia, ib := orderDesc[a], orderDesc[b]
		topA, topB := ps[ia].Z+ps[ia].H, ps[ib].Z+ps[ib].H
		if topA != topB {
			return topA > topB
		}
		return ps[ia].Z > ps[ib].Z
	})
	loadOnG := make([]float64, n)
	for _, idx := range orderDesc {
		a := ps[idx]
		if a.Z == 0 || len(supporters[idx]) == 0 {
			continue
		}
		selfG := 0.0
		if a.WeightG != nil {
			selfG = float64(*a.WeightG)
		}
		totalDown := selfG + loadOnG[idx]
		var sumArea int64
		for _, e := range supporters[idx] {
			sumArea += e.area
		}
		if sumArea <= 0 {
			continue
		}
		for _, e := range supporters[idx] {
			share := float64(e.area) / float64(sumArea)
			loadOnG[e.supporterIdx] += totalDown * share
		}
	}
	for i := range ps {
		p := ps[i]
		if p.MaxLoadG != nil && loadOnG[i] > float64(*p.MaxLoadG)+1e-6 {
			addPhys("E07", []string{p.ID}, fmt.Sprintf("货物 %s 累计承压 %.2fkg 超过上限 %.2fkg", p.ID, loadOnG[i]/1000.0, float64(*p.MaxLoadG)/1000.0), map[string]any{
				"actualLoadKg": loadOnG[i] / 1000.0,
				"maxLoadKg":    float64(*p.MaxLoadG) / 1000.0,
			})
		}
	}

	// ---------- E08: 装载路径可达性（扫掠体 [x, L] x [y, y+w] x [z, z+h]） ----------
	for i := range ps {
		a := ps[i]
		if a.Seq <= 0 {
			continue
		}
		blocked := false
		for j := range ps {
			if i == j {
				continue
			}
			b := ps[j]
			if b.Seq <= 0 || b.Seq >= a.Seq {
				continue
			}
			// 扫掠体 X:[a.X, L], Y:[a.Y, a.Y+a.W], Z:[a.Z, a.Z+a.H]
			if overlap1D(a.X, container.LengthMm, b.X, b.X+b.L) > 0 &&
				overlap1D(a.Y, a.Y+a.W, b.Y, b.Y+b.W) > 0 &&
				overlap1D(a.Z, a.Z+a.H, b.Z, b.Z+b.H) > 0 {
				if rules.RelaxedLayout {
					blocked = true
					break
				}
				addErr("E08", []string{a.ID, b.ID}, fmt.Sprintf("货物 %s 装入路径被先装货物 %s 阻挡", a.ID, b.ID), nil)
			}
		}
		if blocked {
			relaxedBlockedIDs = append(relaxedBlockedIDs, a.ID)
		}
	}

	// ---------- E09: 门口开口尺寸精确整数校验（§5.12） ----------
	if container.LoadingMode == "" || container.LoadingMode == "DOOR" {
		effDoorW := container.DoorWidthMm - 2*rules.ClearanceMm.Door
		effDoorH := container.DoorHeightMm - rules.ClearanceMm.Door
		for i := range ps {
			p := ps[i]
			if rules.RelaxedLayout {
				if 2*p.Y < container.WidthMm-effDoorW ||
					2*(p.Y+p.W) > container.WidthMm+effDoorW ||
					p.Z < 0 ||
					p.Z+p.H > effDoorH {
					relaxedDoorIDs = append(relaxedDoorIDs, p.ID)
				}
			} else if rules.AllowLiftInsideDoor {
				// 允许箱内举升（单件过门）：单件横截面需能通过有效门口，最终堆叠位置受 E01 箱体内高/内宽约束
				if p.W > effDoorW || p.H > effDoorH || p.Z < 0 {
					addErr("E09", []string{p.ID}, fmt.Sprintf("货物 %s 单件尺寸(%d×%dmm)无法通过集装箱门口开口(%d×%dmm)", p.ID, p.W, p.H, effDoorW, effDoorH), nil)
				}
			} else {
				if 2*p.Y < container.WidthMm-effDoorW ||
					2*(p.Y+p.W) > container.WidthMm+effDoorW ||
					p.Z < 0 ||
					p.Z+p.H > effDoorH {
					addErr("E09", []string{p.ID}, fmt.Sprintf("货物 %s 无法通过集装箱门口开口(%d×%dmm)", p.ID, effDoorW, effDoorH), nil)
				}
			}
		}
	}

	if rules.RelaxedLayout {
		if len(relaxedDoorIDs) > 0 {
			addWarn("E09", relaxedDoorIDs, fmt.Sprintf("自由参考模式：%d 件货物超出直线箱门净空，需箱内举升/侧移装入", len(relaxedDoorIDs)), nil)
		}
		if len(relaxedBridgeIDs) > 0 {
			addWarn("W07", relaxedBridgeIDs, fmt.Sprintf("自由参考模式：%d 件货物采用跨列搭接（支撑率 30%%~75%%），现场请注意垫板/加固", len(relaxedBridgeIDs)), nil)
		}
		if len(relaxedBlockedIDs) > 0 {
			addWarn("E08", relaxedBlockedIDs, fmt.Sprintf("自由参考模式：%d 件货物未限制直线推入顺序，请按现场实际工装安排装入次序", len(relaxedBlockedIDs)), nil)
		}
		if len(relaxedLateSupIDs) > 0 {
			addWarn("E12", relaxedLateSupIDs, fmt.Sprintf("自由参考模式：%d 件货物参考序号与支撑顺序存在交叉", len(relaxedLateSupIDs)), nil)
		}
	}

	// ---------- E14: seq 与 step 连续性与单调性（D25） ----------
	maxStep := 0
	if n > 0 {
		bySeq := make([]model.Placement, n)
		copy(bySeq, ps)
		sort.Slice(bySeq, func(i, j int) bool { return bySeq[i].Seq < bySeq[j].Seq })
		seqBad := false
		for idx, p := range bySeq {
			if p.Seq != idx+1 {
				seqBad = true
				break
			}
		}
		if seqBad {
			addPhys("E14", nil, fmt.Sprintf("装载顺序 seq 不连续（应为 1..%d）", n), nil)
		}
		stepBad := false
		prevStep := 0
		for _, p := range bySeq {
			if p.Step < 1 || p.Step < prevStep || p.Step > prevStep+1 {
				stepBad = true
				break
			}
			prevStep = p.Step
		}
		if stepBad {
			addPhys("E14", nil, "装载步骤 step 不连续或存在倒退", nil)
		}
		maxStep = prevStep
	}

	// ---------- E11 & W01 & W02: 总载重（硬约束）、未知重量与整箱重心 ----------
	var totalVol int64
	var totalWeightG int64
	var sumWX, sumWY, sumWZ float64
	unknownIDs := make([]string, 0)
	for i := range ps {
		p := ps[i]
		totalVol += int64(p.L) * int64(p.W) * int64(p.H)
		if p.WeightG == nil {
			unknownIDs = append(unknownIDs, p.ID)
		} else {
			wg := *p.WeightG
			totalWeightG += wg
			wFloat := float64(wg)
			sumWX += wFloat * (float64(p.X) + float64(p.L)/2.0)
			sumWY += wFloat * (float64(p.Y) + float64(p.W)/2.0)
			sumWZ += wFloat * (float64(p.Z) + float64(p.H)/2.0)
		}
	}

	fullyVerified := true
	if len(unknownIDs) > 0 {
		fullyVerified = false
		if rules.StrictWeightRequired {
			addErr("E11", unknownIDs, "严格重量模式下存在未知重量货物", nil)
		} else {
			addWarn("W01", unknownIDs, fmt.Sprintf("存在 %d 件未知重量货物，载重与重心校验未完整验证", len(unknownIDs)), nil)
		}
	}

	maxWG := container.EffectiveMaxWeightG()
	if maxWG > 0 && totalWeightG > maxWG {
		addErr("E11", nil, fmt.Sprintf("集装箱总载重 %.2fkg 超过最大载重 %.2fkg", float64(totalWeightG)/1000.0, float64(maxWG)/1000.0), map[string]any{
			"totalWeightKg": float64(totalWeightG) / 1000.0,
			"maxWeightKg":   float64(maxWG) / 1000.0,
		})
	}

	var cog *model.Point3D
	if len(unknownIDs) == 0 && totalWeightG > 0 {
		cx := sumWX / float64(totalWeightG)
		cy := sumWY / float64(totalWeightG)
		cz := sumWZ / float64(totalWeightG)
		cog = &model.Point3D{X: round2(cx), Y: round2(cy), Z: round2(cz)}

		offX := math.Abs(cx-float64(container.LengthMm)/2.0) / float64(container.LengthMm)
		offY := math.Abs(cy-float64(container.WidthMm)/2.0) / float64(container.WidthMm)
		if offX > rules.CogLimit.X || offY > rules.CogLimit.Y {
			addWarn("W02", nil, fmt.Sprintf("整箱重心偏移超限（X偏移 %.1f%% / Y偏移 %.1f%%）", offX*100, offY*100), map[string]any{
				"offsetX": offX, "offsetY": offY,
			})
		}
	}

	// ---------- W03: 同分组货物过度分散警告 ----------
	groupSteps := make(map[string]map[int]bool)
	for i := range ps {
		if ps[i].GroupCode != "" && ps[i].Step > 0 {
			if groupSteps[ps[i].GroupCode] == nil {
				groupSteps[ps[i].GroupCode] = make(map[int]bool)
			}
			groupSteps[ps[i].GroupCode][ps[i].Step] = true
		}
	}
	for gCode, stMap := range groupSteps {
		if len(stMap) > 6 {
			addWarn("W03", nil, fmt.Sprintf("分组 %s 货物分散在 %d 个装载步骤中", gCode, len(stMap)), nil)
		}
	}

	errCount, warnCount := 0, 0
	for _, iss := range issues {
		if iss.Level == "ERROR" {
			errCount++
		} else {
			warnCount++
		}
	}

	util := 0.0
	if cVol := container.VolumeMm3(); cVol > 0 {
		util = float64(totalVol) / float64(cVol)
	}
	weightUtil := 0.0
	if maxWG > 0 {
		weightUtil = float64(totalWeightG) / float64(maxWG)
	}

	summary := &model.PlanSummary{
		Utilization:       util,
		PlacedCount:       n,
		StepCount:         maxStep,
		TotalWeightKg:     model.GramsToKg(totalWeightG),
		TotalWeightG:      totalWeightG,
		WeightUtilization: weightUtil,
		COG:               cog,
		ErrorCount:        errCount,
		WarningCount:      warnCount,
		FullyVerified:     fullyVerified,
	}

	return model.ValidationReport{
		Valid:         errCount == 0,
		FullyVerified: fullyVerified,
		ErrorCount:    errCount,
		WarningCount:  warnCount,
		Issues:        issues,
		Summary:       summary,
	}
}

// ValidateSolutionSet 对多箱/单箱完整方案组执行独立校验（包含跨箱 E13 数量守恒与唯一 itemNo 校验、W04/W05/W06）。
func ValidateSolutionSet(
	container model.ContainerType,
	rules model.RuleConfig,
	orderItems []model.OrderItem,
	plans []model.Plan,
	unplaced []model.UnplacedItem,
	partialResult bool,
	outdated bool,
) (model.ValidationReport, []model.ValidationReport) {
	planReports := make([]model.ValidationReport, len(plans))
	allIssues := make([]model.Issue, 0)
	fullyVerified := true

	seenGlobal := make(map[string]int) // code#no -> containerNo
	placedByCode := make(map[string]int)

	for idx, pl := range plans {
		rep := ValidatePlan(container, rules, pl.Placements, orderItems)
		planReports[idx] = rep
		if !rep.FullyVerified {
			fullyVerified = false
		}
		allIssues = append(allIssues, rep.Issues...)
		for _, p := range pl.Placements {
			key := fmt.Sprintf("%s#%d", p.ItemCode, p.ItemNo)
			if prevBox, exists := seenGlobal[key]; exists {
				allIssues = append(allIssues, model.Issue{
					Code:    "E13",
					Level:   "ERROR",
					ItemIDs: []string{p.ID},
					Message: fmt.Sprintf("货物 %s 在第 %d 箱与第 %d 箱重复出现", p.ID, prevBox, pl.ContainerNo),
				})
			} else {
				seenGlobal[key] = pl.ContainerNo
			}
			placedByCode[p.ItemCode]++
		}
	}

	unplacedByCode := make(map[string]int)
	mustUnplaced := 0
	for _, u := range unplaced {
		unplacedByCode[u.ItemCode] += u.Quantity
		if u.Priority == model.PriorityMust {
			mustUnplaced += u.Quantity
		}
	}

	// E13: 全局数量守恒校验
	for _, it := range orderItems {
		total := placedByCode[it.Code] + unplacedByCode[it.Code]
		if total != it.Quantity {
			allIssues = append(allIssues, model.Issue{
				Code:    "E13",
				Level:   "ERROR",
				ItemIDs: []string{it.Code},
				Message: fmt.Sprintf("货物 %s 数量不守恒：已装 %d + 未装 %d != 订单 %d", it.Code, placedByCode[it.Code], unplacedByCode[it.Code], it.Quantity),
			})
		}
	}

	// W04: 未装入 MUST
	if mustUnplaced > 0 {
		allIssues = append(allIssues, model.Issue{
			Code:    "W04",
			Level:   "WARNING",
			Message: fmt.Sprintf("存在 %d 件必装(MUST)货物未能装入，禁止自动采用", mustUnplaced),
		})
	}
	// W05: 部分结果
	if partialResult {
		allIssues = append(allIssues, model.Issue{
			Code:    "W05",
			Level:   "WARNING",
			Message: "求解任务因预算或取消提前结束，当前为部分结果",
		})
	}
	// W06: 订单版本过期
	if outdated {
		allIssues = append(allIssues, model.Issue{
			Code:    "W06",
			Level:   "WARNING",
			Message: "订单在求解后已发生修改，当前方案对应旧版本订单",
		})
	}

	errCount, warnCount := 0, 0
	for _, iss := range allIssues {
		if iss.Level == "ERROR" {
			errCount++
		} else {
			warnCount++
		}
	}

	return model.ValidationReport{
		Valid:         errCount == 0,
		FullyVerified: fullyVerified,
		ErrorCount:    errCount,
		WarningCount:  warnCount,
		Issues:        allIssues,
	}, planReports
}

// ComputeSteps 按附录 C 生成单箱装载步骤说明（使用整步包围盒计算距门/左/右/底距离）。
func ComputeSteps(container model.ContainerType, placements []model.Placement) []model.StepInfo {
	if len(placements) == 0 {
		return []model.StepInfo{}
	}
	grouped := make(map[int][]model.Placement)
	maxStep := 0
	for _, p := range placements {
		p.Normalize()
		st := p.Step
		if st < 1 {
			st = 1
		}
		if st > maxStep {
			maxStep = st
		}
		grouped[st] = append(grouped[st], p)
	}

	steps := make([]model.StepInfo, 0, maxStep)
	for s := 1; s <= maxStep; s++ {
		list := grouped[s]
		if len(list) == 0 {
			continue
		}
		sort.Slice(list, func(i, j int) bool { return list[i].Seq < list[j].Seq })
		first := list[0]
		minX, maxX := first.X, first.X+first.L
		minY, maxY := first.Y, first.Y+first.W
		minZ := first.Z
		xSet := map[int]bool{}
		ySet := map[int]bool{}
		ids := make([]string, 0, len(list))
		var weightSumG int64
		hasUnknown := false
		hasTop, hasBottom, hasMust := false, false, false
		var minMaxLoadG *int64

		for _, p := range list {
			if p.X < minX {
				minX = p.X
			}
			if p.X+p.L > maxX {
				maxX = p.X + p.L
			}
			if p.Y < minY {
				minY = p.Y
			}
			if p.Y+p.W > maxY {
				maxY = p.Y + p.W
			}
			if p.Z < minZ {
				minZ = p.Z
			}
			xSet[p.X] = true
			ySet[p.Y] = true
			ids = append(ids, p.ID)
			if p.WeightG == nil {
				hasUnknown = true
			} else {
				weightSumG += *p.WeightG
			}
			if p.LevelTag == model.LevelTop {
				hasTop = true
			}
			if p.LevelTag == model.LevelBottom {
				hasBottom = true
			}
			if p.Priority == model.PriorityMust {
				hasMust = true
			}
			if p.MaxLoadG != nil {
				if minMaxLoadG == nil || *p.MaxLoadG < *minMaxLoadG {
					v := *p.MaxLoadG
					minMaxLoadG = &v
				}
			}
		}

		distDoor := container.LengthMm - maxX
		distLeft := minY
		distRight := container.WidthMm - maxY
		distFloor := minZ

		var stepWeightKg *float64
		weightText := "未知"
		if !hasUnknown {
			v := round2(model.GramsToKg(weightSumG))
			stepWeightKg = &v
			weightText = fmt.Sprintf("%.2f kg", v)
		}

		warnings := make([]string, 0)
		if hasTop {
			warnings = append(warnings, "顶面禁止叠放其他货物")
		}
		if hasBottom && minZ == 0 {
			warnings = append(warnings, "当前货物放置在集装箱地面")
		} else if hasBottom && minZ > 0 {
			warnings = append(warnings, "当前货物叠放在其他 BOTTOM 货物上")
		}
		if hasMust {
			warnings = append(warnings, "必装货物")
		}
		if minMaxLoadG != nil {
			warnings = append(warnings, fmt.Sprintf("最大允许承压 %.2f kg", model.GramsToKg(*minMaxLoadG)))
		}
		if hasUnknown {
			warnings = append(warnings, "当前货物重量未提供")
		}
		warnText := "无"
		if len(warnings) > 0 {
			warnText = strings.Join(warnings, "；")
		}

		orientDesc := OrientationDescription(first.Orient)
		desc := fmt.Sprintf(
			"第 %d/%d 步：装入货物 %s × %d 件（横向 %d 列，纵深 %d 排，朝向：%s）；位置：距箱门 %dmm，距左壁 %dmm，距右壁 %dmm，距箱底 %dmm；本步骤重量：%s；注意事项：%s",
			s, maxStep, first.ItemCode, len(list), len(ySet), len(xSet), orientDesc,
			distDoor, distLeft, distRight, distFloor, weightText, warnText,
		)

		steps = append(steps, model.StepInfo{
			Step:                   s,
			TotalSteps:             maxStep,
			ItemCode:               first.ItemCode,
			Quantity:               len(list),
			Columns:                len(ySet),
			Rows:                   len(xSet),
			Orient:                 first.Orient,
			OrientationDescription: orientDesc,
			DistanceDoorMm:         distDoor,
			DistanceLeftMm:         distLeft,
			DistanceRightMm:        distRight,
			DistanceFloorMm:        distFloor,
			StepWeightKg:           stepWeightKg,
			Warnings:               warnings,
			Description:            desc,
			ItemIDs:                ids,
		})
	}
	return steps
}

// OrientationDescription 返回附录 B 对应的中文朝向描述。
func OrientationDescription(o model.Orientation) string {
	switch o {
	case model.OrientXYZ:
		return "原始方向（长、宽、高）"
	case model.OrientXZY:
		return "原始长度沿箱长，原始宽度朝上（长、高、宽）"
	case model.OrientYXZ:
		return "水平旋转，原始高度保持不变（宽、长、高）"
	case model.OrientYZX:
		return "原始长度朝上（宽、高、长）"
	case model.OrientZXY:
		return "原始宽度朝上（高、长、宽）"
	case model.OrientZYX:
		return "原始长度朝上（高、宽、长）"
	default:
		return string(o)
	}
}

// ==================== 几何辅助函数 ====================

// UnionRectArea 通过坐标离散化精确计算多个二维轴对齐矩形的并集面积。
func UnionRectArea(rects []Rect2D) int64 {
	if len(rects) == 0 {
		return 0
	}
	if len(rects) == 1 {
		r := rects[0]
		if r.X2 <= r.X1 || r.Y2 <= r.Y1 {
			return 0
		}
		return int64(r.X2-r.X1) * int64(r.Y2-r.Y1)
	}
	xs := make([]int, 0, len(rects)*2)
	ys := make([]int, 0, len(rects)*2)
	for _, r := range rects {
		if r.X2 > r.X1 && r.Y2 > r.Y1 {
			xs = append(xs, r.X1, r.X2)
			ys = append(ys, r.Y1, r.Y2)
		}
	}
	xs = uniqueSortedInts(xs)
	ys = uniqueSortedInts(ys)
	var area int64
	for i := 0; i+1 < len(xs); i++ {
		x1, x2 := xs[i], xs[i+1]
		dx := int64(x2 - x1)
		for j := 0; j+1 < len(ys); j++ {
			y1, y2 := ys[j], ys[j+1]
			covered := false
			for _, r := range rects {
				if r.X1 <= x1 && r.X2 >= x2 && r.Y1 <= y1 && r.Y2 >= y2 {
					covered = true
					break
				}
			}
			if covered {
				area += dx * int64(y2-y1)
			}
		}
	}
	return area
}

func uniqueSortedInts(a []int) []int {
	if len(a) == 0 {
		return a
	}
	sort.Ints(a)
	out := a[:1]
	for _, v := range a[1:] {
		if v != out[len(out)-1] {
			out = append(out, v)
		}
	}
	return out
}

// convexHull 使用 Andrew 单调链算法计算二维点集凸包（逆时针顺序）。
func convexHull(pts []pt2) []pt2 {
	if len(pts) <= 1 {
		return pts
	}
	sorted := make([]pt2, len(pts))
	copy(sorted, pts)
	sort.Slice(sorted, func(i, j int) bool {
		if sorted[i].x != sorted[j].x {
			return sorted[i].x < sorted[j].x
		}
		return sorted[i].y < sorted[j].y
	})
	uniq := sorted[:0]
	for _, p := range sorted {
		if len(uniq) == 0 || uniq[len(uniq)-1] != p {
			uniq = append(uniq, p)
		}
	}
	if len(uniq) <= 2 {
		return uniq
	}
	cross := func(o, a, b pt2) float64 {
		return (a.x-o.x)*(b.y-o.y) - (a.y-o.y)*(b.x-o.x)
	}
	lower := make([]pt2, 0, len(uniq))
	for _, p := range uniq {
		for len(lower) >= 2 && cross(lower[len(lower)-2], lower[len(lower)-1], p) <= 0 {
			lower = lower[:len(lower)-1]
		}
		lower = append(lower, p)
	}
	upper := make([]pt2, 0, len(uniq))
	for i := len(uniq) - 1; i >= 0; i-- {
		p := uniq[i]
		for len(upper) >= 2 && cross(upper[len(upper)-2], upper[len(upper)-1], p) <= 0 {
			upper = upper[:len(upper)-1]
		}
		upper = append(upper, p)
	}
	return append(lower[:len(lower)-1], upper[:len(upper)-1]...)
}

func pointInConvexPolygon(p pt2, hull []pt2) bool {
	if len(hull) == 0 {
		return false
	}
	const eps = 1e-6
	if len(hull) == 1 {
		return math.Abs(p.x-hull[0].x) <= eps && math.Abs(p.y-hull[0].y) <= eps
	}
	if len(hull) == 2 {
		cross := (hull[1].x-hull[0].x)*(p.y-hull[0].y) - (hull[1].y-hull[0].y)*(p.x-hull[0].x)
		if math.Abs(cross) > eps {
			return false
		}
		minX, maxX := math.Min(hull[0].x, hull[1].x), math.Max(hull[0].x, hull[1].x)
		minY, maxY := math.Min(hull[0].y, hull[1].y), math.Max(hull[0].y, hull[1].y)
		return p.x >= minX-eps && p.x <= maxX+eps && p.y >= minY-eps && p.y <= maxY+eps
	}
	for i := 0; i < len(hull); i++ {
		a := hull[i]
		b := hull[(i+1)%len(hull)]
		cross := (b.x-a.x)*(p.y-a.y) - (b.y-a.y)*(p.x-a.x)
		if cross < -eps {
			return false
		}
	}
	return true
}

func overlap1D(a1, a2, b1, b2 int) int {
	lo := maxInt(a1, b1)
	hi := minInt(a2, b2)
	if hi > lo {
		return hi - lo
	}
	return 0
}

func minInt(a, b int) int {
	if a < b {
		return a
	}
	return b
}

func maxInt(a, b int) int {
	if a > b {
		return a
	}
	return b
}

func absInt(a int) int {
	if a < 0 {
		return -a
	}
	return a
}

func round2(v float64) float64 {
	return math.Round(v*100) / 100
}
