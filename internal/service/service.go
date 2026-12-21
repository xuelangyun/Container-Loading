package service

import (
	"fmt"
	"math"
	"sort"
	"strings"

	"container-packing/internal/model"
	"container-packing/internal/repository"
	"container-packing/internal/solver"
	"container-packing/internal/validator"
)

// PackingService 封装跨仓储和校验器的核心业务服务。
type PackingService struct {
	Store *repository.Store
}

func NewPackingService(store *repository.Store) *PackingService {
	return &PackingService{Store: store}
}

// PrecheckOrder 对订单进行求解前预检：检查尺寸、门口、单件超重、未知重量与理论最少箱数。
func (s *PackingService) PrecheckOrder(orderID int64) (*model.PrecheckResult, error) {
	order, err := s.Store.GetOrder(orderID)
	if err != nil {
		return nil, err
	}
	container, err := s.Store.GetContainer(order.ContainerTypeID)
	if err != nil {
		return nil, err
	}
	rs, err := s.Store.GetDefaultRuleSet()
	if err != nil {
		return nil, err
	}
	rules := rs.Config
	effDoorW := container.DoorWidthMm - 2*rules.ClearanceMm.Door
	effDoorH := container.DoorHeightMm - rules.ClearanceMm.Door
	availL := container.LengthMm - rules.ClearanceMm.Rear
	availW := container.WidthMm - rules.ClearanceMm.Left - rules.ClearanceMm.Right
	if !rules.AllowLiftInsideDoor && effDoorW < availW {
		availW = effDoorW
	}
	availH := container.HeightMm - rules.ClearanceMm.Top
	if !rules.AllowLiftInsideDoor && effDoorH < availH {
		availH = effDoorH
	}
	maxWG := container.EffectiveMaxWeightG()

	res := &model.PrecheckResult{
		Pass:           true,
		ContainerVolM3: float64(container.VolumeMm3()) / 1e9,
		Issues:         make([]model.PrecheckIssue, 0),
	}
	if strings.EqualFold(strings.TrimSpace(container.LoadingMode), "TOP") {
		res.Pass = false
		res.Issues = append(res.Issues, model.PrecheckIssue{
			Code:    "UNSUPPORTED_FEATURE",
			Level:   "ERROR",
			Message: "当前版本暂不支持顶部吊入(TOP)装载方式",
		})
	}

	var totalVolMm3 int64
	var knownWeightG int64
	for _, it := range order.Items {
		it.Normalize()
		res.TotalQuantity += it.Quantity
		totalVolMm3 += int64(it.LengthMm) * int64(it.WidthMm) * int64(it.HeightMm) * int64(it.Quantity)

		if it.WeightG == nil {
			res.HasUnknownWeight = true
			res.Issues = append(res.Issues, model.PrecheckIssue{
				Code: "W01", Level: "WARNING", ItemCode: it.Code,
				Message: fmt.Sprintf("货物 %s 重量未知，求解后将标记为未完整验证", it.Code),
			})
		} else {
			knownWeightG += *it.WeightG * int64(it.Quantity)
			if maxWG > 0 && *it.WeightG > maxWG {
				res.Pass = false
				res.Issues = append(res.Issues, model.PrecheckIssue{
					Code: "E11", Level: "ERROR", ItemCode: it.Code,
					Message: fmt.Sprintf("货物 %s 单件重量 %.2fkg 超过集装箱最大载重 %.2fkg", it.Code, model.GramsToKg(*it.WeightG), container.MaxWeightKg),
				})
			}
		}

		fitAny := false
		for _, o := range it.Orientations {
			l, w, h, ok := model.ApplyOrient(it.LengthMm, it.WidthMm, it.HeightMm, o)
			if ok && l <= availL && w <= availW && h <= availH && w <= effDoorW && h <= effDoorH {
				fitAny = true
				break
			}
		}
		if !fitAny {
			res.Pass = false
			res.Issues = append(res.Issues, model.PrecheckIssue{
				Code: "E09", Level: "ERROR", ItemCode: it.Code,
				Message: fmt.Sprintf("货物 %s 在允许朝向下均无法通过门口或装入箱内", it.Code),
			})
		}
		if strings.EqualFold(order.Objective, "VALUE") && it.Value == nil && it.ValueMinor == nil {
			res.Pass = false
			res.Issues = append(res.Issues, model.PrecheckIssue{
				Code: "MISSING_ITEM_VALUE", Level: "ERROR", ItemCode: it.Code,
				Message: fmt.Sprintf("货物 %s 缺少价值，价值优先模式下所有货物必须填写单件价值", it.Code),
			})
		}
	}

	res.TotalVolumeM3 = float64(totalVolMm3) / 1e9
	res.KnownWeightKg = model.GramsToKg(knownWeightG)
	maxLayers, reqFpM2, availFpM2 := solver.ComputeFootprintLowerBound(*container, order.Items)
	res.MaxVerticalLayers = maxLayers
	res.RequiredFootprintM2 = math.Round(reqFpM2*1000) / 1000
	res.AvailableFootprintM2 = math.Round(availFpM2*1000) / 1000

	estByVol := 1
	if res.ContainerVolM3 > 0 {
		estByVol = int(math.Ceil(res.TotalVolumeM3 / res.ContainerVolM3))
	}
	estByWt := 1
	if maxWG > 0 && knownWeightG > 0 {
		estByWt = int(math.Ceil(float64(knownWeightG) / float64(maxWG)))
	}
	estByArea := 1
	if availFpM2 > 0 && reqFpM2 > 0 {
		estByArea = int(math.Ceil(reqFpM2 / availFpM2))
	}
	res.EstMinContainers = estByVol
	if estByWt > res.EstMinContainers {
		res.EstMinContainers = estByWt
	}
	if estByArea > res.EstMinContainers {
		res.EstMinContainers = estByArea
	}
	if res.EstMinContainers < 1 {
		res.EstMinContainers = 1
	}

	if order.Mode == "SINGLE" && availFpM2 > 0 && reqFpM2 > availFpM2+1e-6 {
		res.Issues = append(res.Issues, model.PrecheckIssue{
			Code:  "W_FOOTPRINT_EXCEEDED",
			Level: "WARNING",
			Message: fmt.Sprintf(
				"按允许朝向计算的最小所需总底面积 %.2fm² 超过单箱理论最大 %d 层覆盖面积 %.2fm²（差值 %.2fm²），单箱无法全部装入，将按部分装载求解或请切换多箱模式",
				reqFpM2, maxLayers, availFpM2, reqFpM2-availFpM2,
			),
		})
	}

	if order.Mode == "SINGLE" && maxWG > 0 && knownWeightG > maxWG {
		res.Issues = append(res.Issues, model.PrecheckIssue{
			Code: "W_OVERWEIGHT", Level: "WARNING",
			Message: fmt.Sprintf("订单已知总重量 %.2fkg 超过单箱最大载重 %.2fkg，单箱模式将有部分货物无法装入", res.KnownWeightKg, container.MaxWeightKg),
		})
	}
	return res, nil
}

// RevalidateSolution 重新校验历史方案组，返回最新的权威校验报告。
func (s *PackingService) RevalidateSolution(setID int64) (*model.ValidationReport, error) {
	ss, err := s.Store.GetSolutionSet(setID)
	if err != nil {
		return nil, err
	}
	if ss.InputSnapshot == nil {
		return nil, fmt.Errorf("方案组缺少输入快照，无法重新校验")
	}
	fullPlans := make([]model.Plan, len(ss.Plans))
	for i, pl := range ss.Plans {
		full, err := s.Store.GetPlan(pl.ID)
		if err != nil {
			return nil, err
		}
		fullPlans[i] = *full
	}
	rep, _ := validator.ValidateSolutionSet(
		ss.InputSnapshot.Container,
		ss.InputSnapshot.Rules,
		ss.InputSnapshot.Items,
		fullPlans,
		ss.Unplaced,
		ss.PartialResult,
		ss.Outdated,
	)
	return &rep, nil
}

// ImportSolution 导入外部 JSON 方案并经独立 Validator 权威校验后作为新方案组落库（不修改原历史方案）。
func (s *PackingService) ImportSolution(orderID int64, name string, plans []model.Plan, unplaced []model.UnplacedItem) (*model.SolutionSet, model.ValidationReport, error) {
	order, err := s.Store.GetOrder(orderID)
	if err != nil {
		return nil, model.ValidationReport{}, err
	}
	container, err := s.Store.GetContainer(order.ContainerTypeID)
	if err != nil {
		return nil, model.ValidationReport{}, err
	}
	rs, err := s.Store.GetDefaultRuleSet()
	if err != nil {
		return nil, model.ValidationReport{}, err
	}

	rep, planReps := validator.ValidateSolutionSet(*container, rs.Config, order.Items, plans, unplaced, false, false)
	for i := range plans {
		if plans[i].ContainerNo <= 0 {
			plans[i].ContainerNo = i + 1
		}
		if planReps[i].Summary != nil {
			plans[i].Summary = *planReps[i].Summary
		}
		plans[i].Issues = planReps[i].Issues
	}
	if name == "" {
		name = "导入方案"
	}
	snap := model.InputSnapshot{
		OrderID:       order.ID,
		OrderName:     order.Name,
		OrderRevision: order.Revision,
		Container:     *container,
		Rules:         rs.Config,
		Items:         order.Items,
	}
	saved, err := s.Store.SaveSolutionSet(order.ID, order.Revision, nil, name, "IMPORT", nil, snap, nil, plans, unplaced, rep, false)
	if err != nil {
		return nil, rep, err
	}
	s.Store.AddAuditLog("IMPORT_SOLUTION", "solution_set", fmt.Sprintf("%d", saved.ID), map[string]any{"orderId": orderID, "valid": rep.Valid})
	return saved, rep, nil
}

// PlanEdit 描述手工微调时覆盖某一集装箱的全部摆放记录。
type PlanEdit struct {
	ContainerNo int               `json:"containerNo"`
	Placements  []model.Placement `json:"placements"`
}

// DeriveSolution 从既有方案组派生新的不可变历史方案组（支持携带 3D 手工微调后的摆放坐标）。
func (s *PackingService) DeriveSolution(parentSetID int64, name string, edits []PlanEdit) (*model.SolutionSet, error) {
	orig, err := s.Store.GetSolutionSet(parentSetID)
	if err != nil {
		return nil, err
	}
	if orig.InputSnapshot == nil {
		return nil, fmt.Errorf("原方案组缺少快照")
	}
	fullPlans := make([]model.Plan, len(orig.Plans))
	for i, pl := range orig.Plans {
		full, err := s.Store.GetPlan(pl.ID)
		if err != nil {
			return nil, err
		}
		fullPlans[i] = *full
	}

	source := "DERIVED"
	itemByCode := make(map[string]model.OrderItem, len(orig.InputSnapshot.Items))
	for _, it := range orig.InputSnapshot.Items {
		it.Normalize()
		itemByCode[it.Code] = it
	}
	if len(edits) > 0 {
		source = "MANUAL"
		editByNo := make(map[int][]model.Placement, len(edits))
		for _, ed := range edits {
			editByNo[ed.ContainerNo] = ed.Placements
		}
		for i := range fullPlans {
			newPlacements, ok := editByNo[fullPlans[i].ContainerNo]
			if !ok {
				continue
			}
			// 保留原记录中的精确克重与货值字段，防止前端往返精度丢失；新补装的件自动继承订单快照元数据
			origByID := make(map[string]model.Placement, len(fullPlans[i].Placements))
			for _, op := range fullPlans[i].Placements {
				origByID[op.ID] = op
			}
			merged := make([]model.Placement, len(newPlacements))
			for j, np := range newPlacements {
				if op, found := origByID[np.ID]; found {
					if np.WeightG == nil {
						np.WeightG = op.WeightG
					}
					if np.MaxLoadG == nil {
						np.MaxLoadG = op.MaxLoadG
					}
					if np.ValueMinor == nil {
						np.ValueMinor = op.ValueMinor
					}
					if np.GroupCode == "" {
						np.GroupCode = op.GroupCode
					}
				} else if ordIt, ok := itemByCode[np.ItemCode]; ok {
					if np.WeightG == nil {
						np.WeightG = ordIt.WeightG
					}
					if np.MaxLoadG == nil {
						np.MaxLoadG = ordIt.MaxLoadG
					}
					if np.ValueMinor == nil {
						np.ValueMinor = ordIt.ValueMinor
					}
					if np.LevelTag == "" {
						np.LevelTag = ordIt.LevelTag
					}
					if np.Priority == "" {
						np.Priority = ordIt.Priority
					}
					if np.GroupCode == "" {
						np.GroupCode = ordIt.GroupCode
					}
					if np.UnloadSeq == 0 {
						np.UnloadSeq = ordIt.UnloadSeq
					}
				}
				if np.WeightG == nil && np.WeightKg != nil {
					g := model.KgToGrams(*np.WeightKg)
					np.WeightG = &g
				}
				if np.MaxLoadG == nil && np.MaxLoadKg != nil {
					g := model.KgToGrams(*np.MaxLoadKg)
					np.MaxLoadG = &g
				}
				np.Normalize()
				merged[j] = np
			}
			// 手工微调后按物理装载顺序 (X ASC, Z ASC, Y ASC) 重排 seq 与 step，防止误报 E08/E12
			maxPerStep := orig.InputSnapshot.Rules.MaxItemsPerStep
			if maxPerStep <= 0 {
				maxPerStep = 12
			}
			reorderPlacementsForLoading(merged, maxPerStep)
			fullPlans[i].Placements = merged
		}
	}

	// 手工增删货物后按订单快照自动重算未装清单，保证数量守恒（E13）
	unplacedList := orig.Unplaced
	if len(edits) > 0 && len(orig.InputSnapshot.Items) > 0 {
		placedByCode := make(map[string]int, len(orig.InputSnapshot.Items))
		for _, pl := range fullPlans {
			for _, p := range pl.Placements {
				placedByCode[p.ItemCode]++
			}
		}
		origReasonByCode := make(map[string]model.UnplacedItem, len(orig.Unplaced))
		for _, u := range orig.Unplaced {
			origReasonByCode[u.ItemCode] = u
		}
		recomputed := make([]model.UnplacedItem, 0)
		for _, it := range orig.InputSnapshot.Items {
			rem := it.Quantity - placedByCode[it.Code]
			if rem <= 0 {
				continue
			}
			if prev, ok := origReasonByCode[it.Code]; ok {
				prev.Quantity = rem
				recomputed = append(recomputed, prev)
			} else {
				recomputed = append(recomputed, model.UnplacedItem{
					ItemCode:      it.Code,
					ItemName:      it.Name,
					Quantity:      rem,
					Priority:      it.Priority,
					ReasonCode:    model.ReasonNoSpace,
					ReasonMessage: "手工调整后移出箱外",
				})
			}
		}
		unplacedList = recomputed
	}

	rep, planReps := validator.ValidateSolutionSet(
		orig.InputSnapshot.Container,
		orig.InputSnapshot.Rules,
		orig.InputSnapshot.Items,
		fullPlans,
		unplacedList,
		orig.PartialResult,
		false,
	)
	for i := range fullPlans {
		if planReps[i].Summary != nil {
			fullPlans[i].Summary = *planReps[i].Summary
		}
		fullPlans[i].Issues = planReps[i].Issues
	}
	if name == "" {
		if source == "MANUAL" {
			name = fmt.Sprintf("%s (手动调整)", orig.Name)
		} else {
			name = fmt.Sprintf("%s (派生)", orig.Name)
		}
	}
	pid := parentSetID
	saved, err := s.Store.SaveSolutionSet(
		orig.OrderID,
		orig.OrderRevision,
		nil,
		name,
		source,
		&pid,
		*orig.InputSnapshot,
		orig.ParamsSnapshot,
		fullPlans,
		unplacedList,
		rep,
		orig.PartialResult,
	)
	if err != nil {
		return nil, err
	}
	s.Store.AddAuditLog("DERIVE_SOLUTION", "solution_set", fmt.Sprintf("%d", saved.ID), map[string]any{
		"parentSetId": parentSetID,
		"source":      source,
		"valid":       rep.Valid,
		"errorCount":  rep.ErrorCount,
	})
	return saved, nil
}

// reorderPlacementsForLoading 按从里到外、从底到顶、从左到右的物理顺序重排 seq 与 step。
func reorderPlacementsForLoading(list []model.Placement, maxPerStep int) {
	sort.SliceStable(list, func(i, j int) bool {
		if list[i].X != list[j].X {
			return list[i].X < list[j].X
		}
		if list[i].Z != list[j].Z {
			return list[i].Z < list[j].Z
		}
		if list[i].Y != list[j].Y {
			return list[i].Y < list[j].Y
		}
		return list[i].ID < list[j].ID
	})
	step := 1
	stepCount := 0
	for i := range list {
		if i > 0 {
			prev := list[i-1]
			sameGroup := list[i].ItemCode == prev.ItemCode &&
				list[i].Orient == prev.Orient &&
				list[i].Z == prev.Z &&
				stepCount < maxPerStep
			if !sameGroup {
				step++
				stepCount = 0
			}
		}
		stepCount++
		list[i].Seq = i + 1
		list[i].Step = step
	}
}
