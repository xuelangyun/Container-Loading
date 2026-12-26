package model

import (
	"fmt"
	"math"
)

// ==================== 朝向与层级常量（v2.0 规范） ====================

// Orientation 表示原始尺寸 (a,b,c) 映射到集装箱 (X,Y,Z) 的 6 种排列编码（附录 B）。
type Orientation string

const (
	OrientXYZ Orientation = "xyz" // (L, W, H) 原始方向
	OrientXZY Orientation = "xzy" // (L, H, W)
	OrientYXZ Orientation = "yxz" // (W, L, H) 水平旋转 90°
	OrientYZX Orientation = "yzx" // (W, H, L)
	OrientZXY Orientation = "zxy" // (H, L, W)
	OrientZYX Orientation = "zyx" // (H, W, L)
)

var AllOrientations = []Orientation{
	OrientXYZ, OrientXZY, OrientYXZ, OrientYZX, OrientZXY, OrientZYX,
}

func IsValidOrientation(o Orientation) bool {
	switch o {
	case OrientXYZ, OrientXZY, OrientYXZ, OrientYZX, OrientZXY, OrientZYX:
		return true
	default:
		return false
	}
}

// ApplyOrient 根据朝向编码计算旋转后的 (l, w, h)（单位：mm）。
func ApplyOrient(origL, origW, origH int, o Orientation) (int, int, int, bool) {
	switch o {
	case OrientXYZ:
		return origL, origW, origH, true
	case OrientXZY:
		return origL, origH, origW, true
	case OrientYXZ:
		return origW, origL, origH, true
	case OrientYZX:
		return origW, origH, origL, true
	case OrientZXY:
		return origH, origL, origW, true
	case OrientZYX:
		return origH, origW, origL, true
	default:
		return 0, 0, 0, false
	}
}

// LevelTag 货物层级标签（v2.0 规范：ANY / TOP / BOTTOM）。
type LevelTag string

const (
	LevelAny    LevelTag = "ANY"
	LevelTop    LevelTag = "TOP"
	LevelBottom LevelTag = "BOTTOM"
)

func IsValidLevelTag(t LevelTag) bool {
	return t == LevelAny || t == LevelTop || t == LevelBottom
}

// Priority 货物优先级。
type Priority string

const (
	PriorityMust   Priority = "MUST"
	PriorityNormal Priority = "NORMAL"
)

func IsValidPriority(p Priority) bool {
	return p == PriorityMust || p == PriorityNormal
}

// FormatItemUID 生成全方案组唯一货物编号：{itemCode}-{itemNo}（至少2位补零，§3.6）。
func FormatItemUID(code string, itemNo int) string {
	return fmt.Sprintf("%s-%02d", code, itemNo)
}

// ==================== 整数单位换算（§5.2） ====================

// KgToGrams 将千克转换为整数克（四舍五入）。
func KgToGrams(kg float64) int64 {
	return int64(math.Round(kg * 1000.0))
}

// GramsToKg 将整数克转换为千克。
func GramsToKg(g int64) float64 {
	return float64(g) / 1000.0
}

// KgPtrToGramsPtr 可空千克转可空克。
func KgPtrToGramsPtr(kg *float64) *int64 {
	if kg == nil {
		return nil
	}
	v := KgToGrams(*kg)
	return &v
}

// GramsPtrToKgPtr 可空克转可空千克。
func GramsPtrToKgPtr(g *int64) *float64 {
	if g == nil {
		return nil
	}
	v := GramsToKg(*g)
	return &v
}

// ValueToMinor 将金额转换为整数分。
func ValueToMinor(v float64) int64 {
	return int64(math.Round(v * 100.0))
}

// MinorToValue 将整数分转换为金额。
func MinorToValue(m int64) float64 {
	return float64(m) / 100.0
}

func ValuePtrToMinorPtr(v *float64) *int64 {
	if v == nil {
		return nil
	}
	m := ValueToMinor(*v)
	return &m
}

func MinorPtrToValuePtr(m *int64) *float64 {
	if m == nil {
		return nil
	}
	v := MinorToValue(*m)
	return &v
}

// ==================== 集装箱与规则配置 ====================

type ContainerType struct {
	ID           int64   `json:"id"`
	Name         string  `json:"name"`
	LengthMm     int     `json:"lengthMm"`
	WidthMm      int     `json:"widthMm"`
	HeightMm     int     `json:"heightMm"`
	DoorWidthMm  int     `json:"doorWidthMm"`
	DoorHeightMm int     `json:"doorHeightMm"`
	MaxWeightKg  float64 `json:"maxWeightKg"`
	MaxWeightG   int64   `json:"-"`
	LoadingMode  string  `json:"loadingMode"`
	Builtin      bool    `json:"builtin"`
	CreatedAt    string  `json:"createdAt,omitempty"`
	UpdatedAt    string  `json:"updatedAt,omitempty"`
}

func (c ContainerType) VolumeMm3() int64 {
	return int64(c.LengthMm) * int64(c.WidthMm) * int64(c.HeightMm)
}

func (c ContainerType) EffectiveMaxWeightG() int64 {
	if c.MaxWeightG > 0 {
		return c.MaxWeightG
	}
	if c.MaxWeightKg > 0 {
		return KgToGrams(c.MaxWeightKg)
	}
	return 0
}

type COGLimit struct {
	X float64 `json:"x"`
	Y float64 `json:"y"`
}

type ClearanceMm struct {
	Rear  int `json:"rear"`
	Left  int `json:"left"`
	Right int `json:"right"`
	Top   int `json:"top"`
	Door  int `json:"door"`
}

type RuleConfig struct {
	MinSupportRatio      float64     `json:"minSupportRatio"`
	ToleranceMm          int         `json:"toleranceMm"`
	RequireCogInSupport  bool        `json:"requireCogInSupport"`
	TopPolicy            string      `json:"topPolicy"` // NO_CARGO_ABOVE
	TopMustBeRaised      bool        `json:"topMustBeRaised"`
	StrictWeightRequired bool        `json:"strictWeightRequired"`
	AllowLiftInsideDoor  bool        `json:"allowLiftInsideDoor"` // 允许单件过门后在箱内举升/平移，按箱体内高/内宽堆叠
	RelaxedLayout        bool        `json:"relaxedLayout,omitempty"` // 自由极限参考模式：仅保留箱内边界/不重叠/朝向/数量/载重与最低支撑(>=30%)，忽略装入顺序/门高/严格物理硬约束（降级为提示）
	MaxItemsPerStep      int         `json:"maxItemsPerStep"`
	CogLimit             COGLimit    `json:"cogLimit"`
	ClearanceMm          ClearanceMm `json:"clearanceMm"`
}

func DefaultRuleConfig() RuleConfig {
	return RuleConfig{
		MinSupportRatio:      0.75,
		ToleranceMm:          1,
		RequireCogInSupport:  true,
		TopPolicy:            "NO_CARGO_ABOVE",
		TopMustBeRaised:      false,
		StrictWeightRequired: false,
		AllowLiftInsideDoor:  false,
		MaxItemsPerStep:      12,
		CogLimit:             COGLimit{X: 0.10, Y: 0.05},
		ClearanceMm:          ClearanceMm{},
	}
}

type RuleSet struct {
	ID        int64      `json:"id"`
	Name      string     `json:"name"`
	Version   int        `json:"version"`
	IsDefault bool       `json:"isDefault"`
	Config    RuleConfig `json:"config"`
	CreatedAt string     `json:"createdAt,omitempty"`
	UpdatedAt string     `json:"updatedAt,omitempty"`
}

// ==================== 货物模板与订单 ====================

type CargoTemplate struct {
	ID           int64         `json:"id"`
	Code         string        `json:"code"`
	Name         string        `json:"name"`
	LengthMm     int           `json:"lengthMm"`
	WidthMm      int           `json:"widthMm"`
	HeightMm     int           `json:"heightMm"`
	WeightKg     *float64      `json:"weightKg"`
	WeightG      *int64        `json:"-"`
	MaxLoadKg    *float64      `json:"maxLoadKg"`
	MaxLoadG     *int64        `json:"-"`
	Value        *float64      `json:"value"`
	ValueMinor   *int64        `json:"-"`
	LevelTag     LevelTag      `json:"levelTag"`
	Priority     Priority      `json:"priority"`
	Orientations []Orientation `json:"orientations"`
	GroupCode    string        `json:"groupCode"`
	Remark       string        `json:"remark"`
	CreatedAt    string        `json:"createdAt,omitempty"`
	UpdatedAt    string        `json:"updatedAt,omitempty"`
}

type OrderItem struct {
	ID           int64         `json:"id,omitempty"`
	OrderID      int64         `json:"orderId,omitempty"`
	Code         string        `json:"code"`
	Name         string        `json:"name"`
	LengthMm     int           `json:"lengthMm"`
	WidthMm      int           `json:"widthMm"`
	HeightMm     int           `json:"heightMm"`
	Quantity     int           `json:"quantity"`
	WeightKg     *float64      `json:"weightKg"`
	WeightG      *int64        `json:"-"`
	Value        *float64      `json:"value"`
	ValueMinor   *int64        `json:"-"`
	MaxLoadKg    *float64      `json:"maxLoadKg"`
	MaxLoadG     *int64        `json:"-"`
	LevelTag     LevelTag      `json:"levelTag"`
	Orientations []Orientation `json:"orientations"`
	Priority     Priority      `json:"priority"`
	GroupCode    string        `json:"groupCode"`
	UnloadSeq    int           `json:"unloadSeq"`
	SortOrder    int           `json:"sortOrder,omitempty"`
}

func (it *OrderItem) Normalize() {
	if it.WeightG == nil && it.WeightKg != nil {
		it.WeightG = KgPtrToGramsPtr(it.WeightKg)
	} else if it.WeightKg == nil && it.WeightG != nil {
		it.WeightKg = GramsPtrToKgPtr(it.WeightG)
	}
	if it.MaxLoadG == nil && it.MaxLoadKg != nil {
		it.MaxLoadG = KgPtrToGramsPtr(it.MaxLoadKg)
	} else if it.MaxLoadKg == nil && it.MaxLoadG != nil {
		it.MaxLoadKg = GramsPtrToKgPtr(it.MaxLoadG)
	}
	if it.ValueMinor == nil && it.Value != nil {
		it.ValueMinor = ValuePtrToMinorPtr(it.Value)
	} else if it.Value == nil && it.ValueMinor != nil {
		it.Value = MinorPtrToValuePtr(it.ValueMinor)
	}
	if it.LevelTag == "" {
		it.LevelTag = LevelAny
	}
	if it.Priority == "" {
		it.Priority = PriorityNormal
	}
	if len(it.Orientations) == 0 {
		it.Orientations = append([]Orientation(nil), AllOrientations...)
	}
}

type Order struct {
	ID              int64       `json:"id"`
	Name            string      `json:"name"`
	ContainerTypeID int64       `json:"containerTypeId"`
	ContainerName   string      `json:"containerName,omitempty"`
	Mode            string      `json:"mode"`      // SINGLE | MULTI
	Objective       string      `json:"objective"` // VOLUME | VALUE
	MaxContainers   int         `json:"maxContainers"`
	Revision        int         `json:"revision"`
	Status          string      `json:"status"` // DRAFT | SOLVING | SOLVED | ADOPTED | ARCHIVED
	Remark          string      `json:"remark"`
	AdoptedSetID    *int64      `json:"adoptedSetId,omitempty"`
	ItemTypeCount   int         `json:"itemTypeCount,omitempty"`
	TotalQuantity   int         `json:"totalQuantity,omitempty"`
	Items           []OrderItem `json:"items,omitempty"`
	CreatedAt       string      `json:"createdAt"`
	UpdatedAt       string      `json:"updatedAt"`
}

// ==================== 摆放、方案与校验报告 ====================

type Placement struct {
	ID         string      `json:"id"` // {itemCode}-{itemNo}
	ItemCode   string      `json:"itemCode"`
	ItemNo     int         `json:"itemNo"`
	X          int         `json:"x"`
	Y          int         `json:"y"`
	Z          int         `json:"z"`
	L          int         `json:"l"`
	W          int         `json:"w"`
	H          int         `json:"h"`
	Orient     Orientation `json:"orient"`
	WeightKg   *float64    `json:"weightKg"`
	WeightG    *int64      `json:"-"`
	MaxLoadKg  *float64    `json:"maxLoadKg"`
	MaxLoadG   *int64      `json:"-"`
	Value      *float64    `json:"value,omitempty"`
	ValueMinor *int64      `json:"-"`
	LevelTag   LevelTag    `json:"levelTag"`
	Priority   Priority    `json:"priority"`
	GroupCode  string      `json:"groupCode,omitempty"`
	UnloadSeq  int         `json:"unloadSeq,omitempty"`
	Seq        int         `json:"seq"`
	Step       int         `json:"step"`
}

func (p *Placement) Normalize() {
	if p.ID == "" && p.ItemCode != "" && p.ItemNo > 0 {
		p.ID = FormatItemUID(p.ItemCode, p.ItemNo)
	}
	if p.WeightG == nil && p.WeightKg != nil {
		p.WeightG = KgPtrToGramsPtr(p.WeightKg)
	} else if p.WeightKg == nil && p.WeightG != nil {
		p.WeightKg = GramsPtrToKgPtr(p.WeightG)
	}
	if p.MaxLoadG == nil && p.MaxLoadKg != nil {
		p.MaxLoadG = KgPtrToGramsPtr(p.MaxLoadKg)
	} else if p.MaxLoadKg == nil && p.MaxLoadG != nil {
		p.MaxLoadKg = GramsPtrToKgPtr(p.MaxLoadG)
	}
	if p.ValueMinor == nil && p.Value != nil {
		p.ValueMinor = ValuePtrToMinorPtr(p.Value)
	} else if p.Value == nil && p.ValueMinor != nil {
		p.Value = MinorPtrToValuePtr(p.ValueMinor)
	}
	if p.LevelTag == "" {
		p.LevelTag = LevelAny
	}
	if p.Priority == "" {
		p.Priority = PriorityNormal
	}
}

type Point3D struct {
	X float64 `json:"x"`
	Y float64 `json:"y"`
	Z float64 `json:"z"`
}

type PlanSummary struct {
	Utilization       float64  `json:"utilization"`
	PlacedCount       int      `json:"placedCount"`
	StepCount         int      `json:"stepCount"`
	TotalWeightKg     float64  `json:"totalWeightKg"`
	TotalWeightG      int64    `json:"-"`
	WeightUtilization float64  `json:"weightUtilization"`
	COG               *Point3D `json:"cog"`
	ErrorCount        int      `json:"errorCount"`
	WarningCount      int      `json:"warningCount"`
	FullyVerified     bool     `json:"fullyVerified"`
}

type Issue struct {
	Code    string         `json:"code"`
	Level   string         `json:"level"` // ERROR | WARNING
	ItemIDs []string       `json:"itemIds"`
	Message string         `json:"message"`
	Details map[string]any `json:"details,omitempty"`
}

type ValidationReport struct {
	Valid         bool         `json:"valid"`
	FullyVerified bool         `json:"fullyVerified"`
	ErrorCount    int          `json:"errorCount"`
	WarningCount  int          `json:"warningCount"`
	Issues        []Issue      `json:"issues"`
	Summary       *PlanSummary `json:"summary,omitempty"`
}

// UnplacedReason 8 种标准未装原因码（§9.5）。
type UnplacedReason string

const (
	ReasonTooLarge       UnplacedReason = "TOO_LARGE"
	ReasonOverweight     UnplacedReason = "OVERWEIGHT"
	ReasonRuleConflict   UnplacedReason = "RULE_CONFLICT"
	ReasonUnreachable    UnplacedReason = "UNREACHABLE"
	ReasonNoSpace        UnplacedReason = "NO_SPACE"
	ReasonMaxContainers  UnplacedReason = "MAX_CONTAINERS"
	ReasonTimeLimit      UnplacedReason = "TIME_LIMIT"
	ReasonCanceled       UnplacedReason = "CANCELED"
)

type UnplacedItem struct {
	ItemCode         string         `json:"itemCode"`
	ItemName         string         `json:"itemName"`
	Quantity         int            `json:"quantity"`
	Priority         Priority       `json:"priority"`
	ReasonCode       UnplacedReason `json:"reasonCode"`
	ReasonMessage    string         `json:"reasonMessage"`
	ProvenImpossible bool           `json:"provenImpossible"`
}

type Plan struct {
	ID            int64         `json:"planId"`
	SetID         int64         `json:"setId"`
	SchemaVersion string        `json:"schemaVersion,omitempty"`
	ContainerNo   int           `json:"containerNo"`
	Container     ContainerType `json:"container"`
	Rules         RuleConfig    `json:"rules"`
	Items         []OrderItem   `json:"items,omitempty"`
	Summary       PlanSummary   `json:"summary"`
	Placements    []Placement   `json:"placements"`
	Issues        []Issue       `json:"issues"`
}

type InputSnapshot struct {
	OrderID       int64         `json:"orderId"`
	OrderName     string        `json:"orderName"`
	OrderRevision int           `json:"orderRevision"`
	Container     ContainerType `json:"container"`
	Rules         RuleConfig    `json:"rules"`
	Items         []OrderItem   `json:"items"`
}

type SolutionSet struct {
	ID               int64          `json:"id"`
	OrderID          int64          `json:"orderId"`
	OrderRevision    int            `json:"orderRevision"`
	CurrentOrderRev  int            `json:"currentOrderRevision,omitempty"`
	TaskID           *int64         `json:"taskId,omitempty"`
	Name             string         `json:"name"`
	Source           string         `json:"source"`
	ParentSetID      *int64         `json:"parentSetId,omitempty"`
	SchemaVersion    string         `json:"schemaVersion"`
	AlgorithmVersion string         `json:"algorithmVersion"`
	InputSnapshot    *InputSnapshot `json:"inputSnapshot,omitempty"`
	ParamsSnapshot   *SolveParams   `json:"paramsSnapshot,omitempty"`
	ContainerCount   int            `json:"containerCount"`
	TotalPlaced      int            `json:"totalPlaced"`
	TotalUnplaced    int            `json:"totalUnplaced"`
	MustUnplaced     int            `json:"mustUnplaced"`
	TotalUtilization float64        `json:"totalUtilization"`
	TotalWeightKg    float64        `json:"totalWeightKg"`
	TotalWeightG     int64          `json:"-"`
	TotalValue       float64        `json:"totalValue"`
	TotalValueMinor  int64          `json:"-"`
	ErrorCount       int            `json:"errorCount"`
	WarningCount     int            `json:"warningCount"`
	FullyVerified    bool           `json:"fullyVerified"`
	PartialResult    bool           `json:"partialResult"`
	Adopted          bool           `json:"adopted"`
	Outdated         bool           `json:"outdated"`
	CanAdopt         bool           `json:"canAdopt"`
	Plans            []Plan         `json:"plans,omitempty"`
	Unplaced         []UnplacedItem `json:"unplaced,omitempty"`
	Issues           []Issue        `json:"issues,omitempty"`
	CreatedAt        string         `json:"createdAt"`
}

// ==================== 求解参数与任务状态 ====================

type SolveParams struct {
	OrderRevision   int    `json:"orderRevision,omitempty"`
	Mode            string `json:"mode"`       // SINGLE | MULTI
	Objective       string `json:"objective"`  // VOLUME | VALUE
	MaxContainers   int    `json:"maxContainers"`
	BudgetMode      string `json:"budgetMode"` // TIME | EVALUATIONS
	TimeBudgetSec   int    `json:"timeBudgetSec"`
	MaxEvaluations  int    `json:"maxEvaluations,omitempty"`
	Seed                string `json:"seed"`
	BlockBuild          bool   `json:"blockBuild"`
	AllowLiftInsideDoor *bool  `json:"allowLiftInsideDoor,omitempty"`
	MaxItemsPerStep     int    `json:"maxItemsPerStep"`
	PopulationSize  int    `json:"populationSize,omitempty"`
	MaxGenerations  int    `json:"maxGenerations,omitempty"`
}

type TaskProgress struct {
	TaskID          int64   `json:"taskId"`
	Status          string  `json:"status,omitempty"`
	QueuePosition   int     `json:"queuePosition,omitempty"`
	ElapsedMs       int64   `json:"elapsedMs"`
	Generation      int     `json:"generation"`
	Evaluations     int     `json:"evaluations"`
	BestUtilization float64 `json:"bestUtilization"`
	PlacedCount     int     `json:"placedCount"`
	Containers      int     `json:"containers"`
	SetID           *int64  `json:"setId,omitempty"`
	SetIDs          []int64 `json:"setIds,omitempty"`
	StopReason      string  `json:"stopReason,omitempty"`
	ErrorMessage    string  `json:"errorMessage,omitempty"`
}

type SolveTask struct {
	ID               int64        `json:"id"`
	OrderID          int64        `json:"orderId"`
	OrderRevision    int          `json:"orderRevision"`
	Status           string       `json:"status"`
	AlgorithmVersion string       `json:"algorithmVersion"`
	Seed             string       `json:"seed"`
	Params           SolveParams  `json:"params"`
	Progress         TaskProgress `json:"progress"`
	ErrorCode        string       `json:"errorCode,omitempty"`
	ErrorMessage     string       `json:"errorMessage,omitempty"`
	StopReason       string       `json:"stopReason,omitempty"`
	ResultSetID      *int64       `json:"resultSetId,omitempty"`
	QueuePosition    int          `json:"queuePosition,omitempty"`
	CreatedAt        string       `json:"createdAt"`
	StartedAt        *string      `json:"startedAt,omitempty"`
	FinishedAt       *string      `json:"finishedAt,omitempty"`
}

// ==================== 装载步骤、审计与备份 ====================

type StepInfo struct {
	Step                   int         `json:"step"`
	TotalSteps             int         `json:"totalSteps"`
	ItemCode               string      `json:"itemCode"`
	Quantity               int         `json:"quantity"`
	Columns                int         `json:"columns"`
	Rows                   int         `json:"rows"`
	Orient                 Orientation `json:"orient"`
	OrientationDescription string      `json:"orientationDescription"`
	DistanceDoorMm         int         `json:"distanceDoorMm"`
	DistanceLeftMm         int         `json:"distanceLeftMm"`
	DistanceRightMm        int         `json:"distanceRightMm"`
	DistanceFloorMm        int         `json:"distanceFloorMm"`
	StepWeightKg           *float64    `json:"stepWeightKg"`
	Warnings               []string    `json:"warnings"`
	Description            string      `json:"description"`
	ItemIDs                []string    `json:"itemIds"`
}

type AuditLog struct {
	ID         int64          `json:"id"`
	Action     string         `json:"action"`
	EntityType string         `json:"entityType"`
	EntityID   string         `json:"entityId"`
	Detail     map[string]any `json:"detail,omitempty"`
	CreatedAt  string         `json:"createdAt"`
}

type BackupRecord struct {
	ID          int64  `json:"id"`
	FilePath    string `json:"filePath"`
	SizeBytes   int64  `json:"sizeBytes"`
	IntegrityOK bool   `json:"integrityOk"`
	TriggerType string `json:"triggerType"`
	CreatedAt   string `json:"createdAt"`
}

type PrecheckIssue struct {
	Code     string `json:"code"`
	Level    string `json:"level"`
	ItemCode string `json:"itemCode,omitempty"`
	Message  string `json:"message"`
}

type PrecheckResult struct {
	Pass                 bool            `json:"pass"`
	TotalQuantity        int             `json:"totalQuantity"`
	TotalVolumeM3        float64         `json:"totalVolumeM3"`
	ContainerVolM3       float64         `json:"containerVolumeM3"`
	EstMinContainers     int             `json:"estimatedMinContainers"`
	KnownWeightKg        float64         `json:"knownWeightKg"`
	HasUnknownWeight     bool            `json:"hasUnknownWeight"`
	MaxVerticalLayers    int             `json:"maxVerticalLayers,omitempty"`
	RequiredFootprintM2  float64         `json:"requiredFootprintM2,omitempty"`
	AvailableFootprintM2 float64         `json:"availableFootprintM2,omitempty"`
	Issues               []PrecheckIssue `json:"issues"`
}
