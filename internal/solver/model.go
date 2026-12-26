package solver

import (
	"fmt"
	"strconv"

	"container-packing/internal/model"
)

// ProgressEvent 求解过程中的实时进度回调数据。
type ProgressEvent struct {
	ElapsedMs       int64
	Generation      int
	Evaluations     int
	BestUtilization float64
	PlacedCount     int
	Containers      int
	IsNewBest       bool
}

// ProgressCallback 进度回调类型。
type ProgressCallback func(ev ProgressEvent)

// SolveRequest 求解器统一输入（完全独立于 HTTP 和 SQLite）。
type SolveRequest struct {
	Container       model.ContainerType
	Rules           model.RuleConfig
	Items           []model.OrderItem
	Params          model.SolveParams
	WorkerSemaphore chan struct{} // 可选：全局并行令牌
	OnProgress      ProgressCallback
}

// AlternativeSolution 表示一次求解产出的备选合法方案（不同堆叠策略权衡）。
type AlternativeSolution struct {
	StrategyCode       string // MAX_UTIL | BALANCED | SAME_MODEL | MAX_COUNT | FREE_LAYOUT
	StrategyLabel      string
	Relaxed            bool              // true 表示自由极限参考方案（放宽顺序/门高/支撑率至>=30%）
	Rules              *model.RuleConfig // 非 nil 时覆盖该备选方案落库与复检使用的规则快照
	SameModelStackRate float64
	HasVerticalStack   bool
	Plans              []model.Plan
	Unplaced           []model.UnplacedItem
	Report             model.ValidationReport
	TotalPlaced        int
	TotalUnplaced      int
	MustUnplaced       int
	TotalUtil          float64
	TotalWeightG       int64
	TotalValueMinor    int64
}

// SolveResult 求解器最终输出（已通过独立 Validator 门禁校验）。
type SolveResult struct {
	Plans           []model.Plan
	Unplaced        []model.UnplacedItem
	Report          model.ValidationReport
	Alternatives    []AlternativeSolution
	StopReason      string // COMPLETED | TIME_LIMIT | EVALUATION_LIMIT | STAGNATION | CANCELED
	PartialResult   bool
	Generations     int
	Evaluations     int
	ElapsedMs       int64
	TotalPlaced     int
	TotalUnplaced   int
	MustUnplaced    int
	TotalUtil       float64
	TotalWeightG    int64
	TotalValueMinor int64
}

// expandedItem 展开后的单件待装货物实例。
type expandedItem struct {
	Code         string
	Name         string
	ItemNo       int // 全局唯一序号（跨箱不重置）
	OrigL        int
	OrigW        int
	OrigH        int
	WeightG      *int64
	MaxLoadG     *int64
	ValueMinor   *int64
	LevelTag     model.LevelTag
	Priority     model.Priority
	GroupCode    string
	UnloadSeq    int
	Orientations []orientCandidate
}

type orientCandidate struct {
	Orient model.Orientation
	L, W, H int
}

// effectiveBounds 计算结合箱体净空与门口净空后的单箱有效几何边界。
type effectiveBounds struct {
	minX, maxX int
	minY, maxY int
	minZ, maxZ int
	doorMinY   int
	doorMaxY   int
	doorMaxW   int
	doorMaxZ   int
}

func computeEffectiveBounds(c model.ContainerType, r model.RuleConfig) effectiveBounds {
	effDoorW := c.DoorWidthMm - 2*r.ClearanceMm.Door
	effDoorH := c.DoorHeightMm - r.ClearanceMm.Door
	// 精确整数门口边界：2*y >= W - effDoorW  =>  y >= ceil((W - effDoorW)/2)
	doorMinY := (c.WidthMm - effDoorW + 1) / 2
	if doorMinY < 0 {
		doorMinY = 0
	}
	// 2*(y+w) <= W + effDoorW => y+w <= floor((W + effDoorW)/2)
	doorMaxY := (c.WidthMm + effDoorW) / 2
	if doorMaxY > c.WidthMm {
		doorMaxY = c.WidthMm
	}
	minY := r.ClearanceMm.Left
	maxY := c.WidthMm - r.ClearanceMm.Right
	maxZ := c.HeightMm - r.ClearanceMm.Top
	if !r.AllowLiftInsideDoor && !r.RelaxedLayout {
		if doorMinY > minY {
			minY = doorMinY
		}
		if doorMaxY < maxY {
			maxY = doorMaxY
		}
		if effDoorH < maxZ {
			maxZ = effDoorH
		}
	}
	return effectiveBounds{
		minX:     r.ClearanceMm.Rear,
		maxX:     c.LengthMm,
		minY:     minY,
		maxY:     maxY,
		minZ:     0,
		maxZ:     maxZ,
		doorMinY: doorMinY,
		doorMaxY: doorMaxY,
		doorMaxW: effDoorW,
		doorMaxZ: effDoorH,
	}
}

func parseSeed(seedStr string) int64 {
	if seedStr == "" {
		return 20260101
	}
	v, err := strconv.ParseInt(seedStr, 10, 64)
	if err != nil {
		var h int64 = 1469598103934665603
		for i := 0; i < len(seedStr); i++ {
			h ^= int64(seedStr[i])
			h *= 1099511628211
		}
		return h
	}
	return v
}

// preprocessItems 展开订单货物并预过滤几何/载重必然不可装的件，返回可装候选与必然未装清单。
func preprocessItems(c model.ContainerType, r model.RuleConfig, items []model.OrderItem) ([]expandedItem, []model.UnplacedItem) {
	b := computeEffectiveBounds(c, r)
	availL := b.maxX - b.minX
	availW := b.maxY - b.minY
	availH := b.maxZ - b.minZ
	maxWG := c.EffectiveMaxWeightG()

	expanded := make([]expandedItem, 0)
	impossible := make([]model.UnplacedItem, 0)

	for _, raw := range items {
		it := raw
		it.Normalize()
		if it.Quantity <= 0 {
			continue
		}
		// 严格重量模式下，重量未知不可装
		if r.StrictWeightRequired && it.WeightG == nil {
			impossible = append(impossible, model.UnplacedItem{
				ItemCode:         it.Code,
				ItemName:         it.Name,
				Quantity:         it.Quantity,
				Priority:         it.Priority,
				ReasonCode:       model.ReasonRuleConflict,
				ReasonMessage:    "严格重量模式下缺少货物重量",
				ProvenImpossible: true,
			})
			continue
		}
		// 单件超重（E11）
		if maxWG > 0 && it.WeightG != nil && *it.WeightG > maxWG {
			impossible = append(impossible, model.UnplacedItem{
				ItemCode:         it.Code,
				ItemName:         it.Name,
				Quantity:         it.Quantity,
				Priority:         it.Priority,
				ReasonCode:       model.ReasonOverweight,
				ReasonMessage:    fmt.Sprintf("单件重量 %.2fkg 超过集装箱最大载重 %.2fkg", model.GramsToKg(*it.WeightG), model.GramsToKg(maxWG)),
				ProvenImpossible: true,
			})
			continue
		}

		// 去重生成合法朝向候选
		seenDim := make(map[[3]int]bool)
		cands := make([]orientCandidate, 0, len(it.Orientations))
		for _, o := range it.Orientations {
			l, w, h, ok := model.ApplyOrient(it.LengthMm, it.WidthMm, it.HeightMm, o)
			if !ok {
				continue
			}
			if l > availL || w > availW || h > availH {
				continue
			}
			if !r.RelaxedLayout && (c.LoadingMode == "" || c.LoadingMode == "DOOR") && (w > b.doorMaxW || h > b.doorMaxZ) {
				continue
			}
			dimKey := [3]int{l, w, h}
			if seenDim[dimKey] {
				continue
			}
			seenDim[dimKey] = true
			cands = append(cands, orientCandidate{Orient: o, L: l, W: w, H: h})
		}
		if len(cands) == 0 {
			impossible = append(impossible, model.UnplacedItem{
				ItemCode:         it.Code,
				ItemName:         it.Name,
				Quantity:         it.Quantity,
				Priority:         it.Priority,
				ReasonCode:       model.ReasonTooLarge,
				ReasonMessage:    fmt.Sprintf("货物尺寸(%d×%d×%dmm)在允许朝向下均无法通过门口或放入箱内有效空间(%d×%d×%dmm)", it.LengthMm, it.WidthMm, it.HeightMm, availL, availW, availH),
				ProvenImpossible: true,
			})
			continue
		}

		for no := 1; no <= it.Quantity; no++ {
			expanded = append(expanded, expandedItem{
				Code:         it.Code,
				Name:         it.Name,
				ItemNo:       no,
				OrigL:        it.LengthMm,
				OrigW:        it.WidthMm,
				OrigH:        it.HeightMm,
				WeightG:      it.WeightG,
				MaxLoadG:     it.MaxLoadG,
				ValueMinor:   it.ValueMinor,
				LevelTag:     it.LevelTag,
				Priority:     it.Priority,
				GroupCode:    it.GroupCode,
				UnloadSeq:    it.UnloadSeq,
				Orientations: cands,
			})
		}
	}
	return expanded, impossible
}
