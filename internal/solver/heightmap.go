package solver

import (
	"math"
	"sort"

	"container-packing/internal/model"
	"container-packing/internal/validator"
)

// placedBox 求解过程中已装入箱内的轻量货物结构。
type placedBox struct {
	item      expandedItem
	x, y, z   int
	l, w, h   int
	orient    model.Orientation
	seq       int
	step      int
	loadOnG   float64 // 当前上方累计承压（克）
	supCounts []supLink
}

type supLink struct {
	idx  int
	area int64
}

// boxIndex 按顶面 Z 高度与 TOP 货物维护轻量索引，加速支撑与 E04 检查。
type boxIndex struct {
	boxes  []placedBox
	byTopZ map[int][]int
	topIDs []int // 所有 LevelTop 货物的索引
}

func newBoxIndex(capHint int) *boxIndex {
	return &boxIndex{
		boxes:  make([]placedBox, 0, capHint),
		byTopZ: make(map[int][]int, 32),
		topIDs: make([]int, 0, 16),
	}
}

func (idx *boxIndex) Add(b placedBox) int {
	id := len(idx.boxes)
	idx.boxes = append(idx.boxes, b)
	topZ := b.z + b.h
	idx.byTopZ[topZ] = append(idx.byTopZ[topZ], id)
	if b.item.LevelTag == model.LevelTop {
		idx.topIDs = append(idx.topIDs, id)
	}
	return id
}

// HasOverlap 检查候选长方体是否与任何已装货物发生 3D 正体积重叠（E02）。
func (idx *boxIndex) HasOverlap(x, y, z, l, w, h int) bool {
	x2, y2, z2 := x+l, y+w, z+h
	for i := range idx.boxes {
		b := &idx.boxes[i]
		if b.x < x2 && b.x+b.l > x &&
			b.y < y2 && b.y+b.w > y &&
			b.z < z2 && b.z+b.h > z {
			return true
		}
	}
	return false
}

// ViolatesStrictTop 检查严格 TOP 约束（E04: NO_CARGO_ABOVE）：
// 1) 新货物不能位于任何已装 TOP 货物上方（含架空）；
// 2) 若新货物本身是 TOP，不能位于任何已装货物下方（含架空）。
func (idx *boxIndex) ViolatesStrictTop(x, y, z, l, w, h int, level model.LevelTag, tol int) bool {
	x2, y2 := x+l, y+w
	for _, tid := range idx.topIDs {
		t := &idx.boxes[tid]
		if z >= t.z+t.h-tol &&
			t.x < x2 && t.x+t.l > x &&
			t.y < y2 && t.y+t.w > y {
			return true
		}
	}
	if level == model.LevelTop {
		topZ := z + h
		for i := range idx.boxes {
			b := &idx.boxes[i]
			if b.z >= topZ-tol &&
				b.x < x2 && b.x+b.l > x &&
				b.y < y2 && b.y+b.w > y {
				return true
			}
		}
	}
	return false
}

// CheckSupport 检查 E03（支撑率）、E05（BOTTOM 支撑类型）、E10（重心凸包），并返回支撑边列表。
func (idx *boxIndex) CheckSupport(x, y, z, l, w int, level model.LevelTag, rules model.RuleConfig) ([]supLink, bool) {
	if z == 0 {
		return nil, true
	}
	tol := rules.ToleranceMm
	if tol < 0 {
		tol = 0
	}
	links := make([]supLink, 0, 4)
	rects := make([]validator.Rect2D, 0, 4)

	for tz := z - tol; tz <= z+tol; tz++ {
		for _, sid := range idx.byTopZ[tz] {
			b := &idx.boxes[sid]
			rx1 := maxInt(x, b.x)
			rx2 := minInt(x+l, b.x+b.l)
			ry1 := maxInt(y, b.y)
			ry2 := minInt(y+w, b.y+b.w)
			if rx2 > rx1 && ry2 > ry1 {
				// E04: TOP 上方不可支撑
				if b.item.LevelTag == model.LevelTop {
					return nil, false
				}
				// E05: BOTTOM 只能由 BOTTOM 支撑
				if level == model.LevelBottom && b.item.LevelTag != model.LevelBottom {
					return nil, false
				}
				area := int64(rx2-rx1) * int64(ry2-ry1)
				links = append(links, supLink{idx: sid, area: area})
				rects = append(rects, validator.Rect2D{X1: rx1, Y1: ry1, X2: rx2, Y2: ry2})
			}
		}
	}
	if len(links) == 0 {
		return nil, false
	}

	unionArea := validator.UnionRectArea(rects)
	baseArea := int64(l) * int64(w)
	ratio := float64(unionArea) / float64(baseArea)
	if ratio+1e-9 < rules.MinSupportRatio {
		return nil, false
	}

	// E10: 底面中心必须在支撑凸包内
	if rules.RequireCogInSupport {
		cx := float64(x) + float64(l)/2.0
		cy := float64(y) + float64(w)/2.0
		if !centerInRectsConvexHull(cx, cy, rects) {
			return nil, false
		}
	}

	return links, true
}

type hullPt struct{ x, y float64 }

func centerInRectsConvexHull(cx, cy float64, rects []validator.Rect2D) bool {
	if len(rects) == 1 {
		r := rects[0]
		return cx >= float64(r.X1)-1e-6 && cx <= float64(r.X2)+1e-6 &&
			cy >= float64(r.Y1)-1e-6 && cy <= float64(r.Y2)+1e-6
	}
	pts := make([]hullPt, 0, len(rects)*4)
	for _, r := range rects {
		pts = append(pts,
			hullPt{float64(r.X1), float64(r.Y1)},
			hullPt{float64(r.X2), float64(r.Y1)},
			hullPt{float64(r.X2), float64(r.Y2)},
			hullPt{float64(r.X1), float64(r.Y2)},
		)
	}
	sort.Slice(pts, func(i, j int) bool {
		if pts[i].x != pts[j].x {
			return pts[i].x < pts[j].x
		}
		return pts[i].y < pts[j].y
	})
	uniq := pts[:0]
	for _, p := range pts {
		if len(uniq) == 0 || uniq[len(uniq)-1] != p {
			uniq = append(uniq, p)
		}
	}
	if len(uniq) < 3 {
		return false
	}
	cross := func(o, a, b hullPt) float64 {
		return (a.x-o.x)*(b.y-o.y) - (a.y-o.y)*(b.x-o.x)
	}
	lower := make([]hullPt, 0, len(uniq))
	for _, p := range uniq {
		for len(lower) >= 2 && cross(lower[len(lower)-2], lower[len(lower)-1], p) <= 0 {
			lower = lower[:len(lower)-1]
		}
		lower = append(lower, p)
	}
	upper := make([]hullPt, 0, len(uniq))
	for i := len(uniq) - 1; i >= 0; i-- {
		p := uniq[i]
		for len(upper) >= 2 && cross(upper[len(upper)-2], upper[len(upper)-1], p) <= 0 {
			upper = upper[:len(upper)-1]
		}
		upper = append(upper, p)
	}
	hull := append(lower[:len(lower)-1], upper[:len(upper)-1]...)
	const eps = 1e-6
	for i := 0; i < len(hull); i++ {
		a := hull[i]
		b := hull[(i+1)%len(hull)]
		if (b.x-a.x)*(cy-a.y)-(b.y-a.y)*(cx-a.x) < -eps {
			return false
		}
	}
	return true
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

func absFloat(v float64) float64 {
	return math.Abs(v)
}
