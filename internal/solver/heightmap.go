package solver

import (
	"math"
	"sort"

	"container-packing/internal/model"
	"container-packing/internal/validator"
)

const gridCellSizeMm = 500

type gridKey struct {
	cx, cy, cz int
}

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

// boxIndex 使用 Uniform Grid（§31.2）+ 顶面 Z 索引 + TOP 索引，加速碰撞、支撑、接触面与可达性查询。
type boxIndex struct {
	boxes      []placedBox
	byTopZ     map[int][]int
	topIDs     []int
	grid       map[gridKey][]int
	visitStamp int
	visited    []int
}

func newBoxIndex(capHint int) *boxIndex {
	if capHint < 16 {
		capHint = 16
	}
	return &boxIndex{
		boxes:   make([]placedBox, 0, capHint),
		byTopZ:  make(map[int][]int, 32),
		topIDs:  make([]int, 0, 16),
		grid:    make(map[gridKey][]int, 64),
		visited: make([]int, 0, capHint),
	}
}

func (idx *boxIndex) Clone() *boxIndex {
	boxes := make([]placedBox, len(idx.boxes))
	for i := range idx.boxes {
		b := idx.boxes[i]
		if len(b.supCounts) > 0 {
			sc := make([]supLink, len(b.supCounts))
			copy(sc, b.supCounts)
			b.supCounts = sc
		}
		boxes[i] = b
	}
	byTopZ := make(map[int][]int, len(idx.byTopZ))
	for k, v := range idx.byTopZ {
		cp := make([]int, len(v))
		copy(cp, v)
		byTopZ[k] = cp
	}
	topIDs := make([]int, len(idx.topIDs))
	copy(topIDs, idx.topIDs)
	grid := make(map[gridKey][]int, len(idx.grid))
	for k, v := range idx.grid {
		cp := make([]int, len(v))
		copy(cp, v)
		grid[k] = cp
	}
	return &boxIndex{
		boxes:   boxes,
		byTopZ:  byTopZ,
		topIDs:  topIDs,
		grid:    grid,
		visited: make([]int, len(boxes)),
	}
}

func cellRange(start, length int) (int, int) {
	if length <= 0 {
		c := start / gridCellSizeMm
		return c, c
	}
	return start / gridCellSizeMm, (start + length - 1) / gridCellSizeMm
}

func (idx *boxIndex) Add(b placedBox) int {
	id := len(idx.boxes)
	idx.boxes = append(idx.boxes, b)
	idx.visited = append(idx.visited, 0)

	topZ := b.z + b.h
	idx.byTopZ[topZ] = append(idx.byTopZ[topZ], id)
	if b.item.LevelTag == model.LevelTop {
		idx.topIDs = append(idx.topIDs, id)
	}

	cx1, cx2 := cellRange(b.x, b.l)
	cy1, cy2 := cellRange(b.y, b.w)
	cz1, cz2 := cellRange(b.z, b.h)
	for cx := cx1; cx <= cx2; cx++ {
		for cy := cy1; cy <= cy2; cy++ {
			for cz := cz1; cz <= cz2; cz++ {
				k := gridKey{cx, cy, cz}
				idx.grid[k] = append(idx.grid[k], id)
			}
		}
	}
	return id
}

func (idx *boxIndex) nextStamp() int {
	idx.visitStamp++
	if idx.visitStamp == 0 {
		for i := range idx.visited {
			idx.visited[i] = 0
		}
		idx.visitStamp = 1
	}
	return idx.visitStamp
}

// HasOverlap 使用 Uniform Grid 检查候选长方体是否与任何已装货物发生 3D 正体积重叠（E02）。
func (idx *boxIndex) HasOverlap(x, y, z, l, w, h int) bool {
	if len(idx.boxes) == 0 {
		return false
	}
	x2, y2, z2 := x+l, y+w, z+h
	cx1, cx2 := cellRange(x, l)
	cy1, cy2 := cellRange(y, w)
	cz1, cz2 := cellRange(z, h)
	stamp := idx.nextStamp()

	for cx := cx1; cx <= cx2; cx++ {
		for cy := cy1; cy <= cy2; cy++ {
			for cz := cz1; cz <= cz2; cz++ {
				for _, id := range idx.grid[gridKey{cx, cy, cz}] {
					if idx.visited[id] == stamp {
						continue
					}
					idx.visited[id] = stamp
					b := &idx.boxes[id]
					if b.x < x2 && b.x+b.l > x &&
						b.y < y2 && b.y+b.w > y &&
						b.z < z2 && b.z+b.h > z {
						return true
					}
				}
			}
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

// CheckSupport 检查 E03（支撑率）、E05（BOTTOM 支撑类型）、E10（重心凸包），
// 返回支撑边列表、实际支撑率 [0,1] 与是否通过。
func (idx *boxIndex) CheckSupport(x, y, z, l, w int, level model.LevelTag, rules model.RuleConfig) ([]supLink, float64, bool) {
	if z == 0 {
		return nil, 1.0, true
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
				if !rules.RelaxedLayout {
					// E04: TOP 上方不可支撑
					if b.item.LevelTag == model.LevelTop {
						return nil, 0, false
					}
					// E05: BOTTOM 只能由 BOTTOM 支撑
					if level == model.LevelBottom && b.item.LevelTag != model.LevelBottom {
						return nil, 0, false
					}
				}
				area := int64(rx2-rx1) * int64(ry2-ry1)
				links = append(links, supLink{idx: sid, area: area})
				rects = append(rects, validator.Rect2D{X1: rx1, Y1: ry1, X2: rx2, Y2: ry2})
			}
		}
	}
	if len(links) == 0 {
		return nil, 0, false
	}

	unionArea := validator.UnionRectArea(rects)
	baseArea := int64(l) * int64(w)
	ratio := float64(unionArea) / float64(baseArea)
	if ratio+1e-9 < rules.MinSupportRatio {
		return nil, ratio, false
	}

	// E10: 底面中心必须在支撑凸包内
	if rules.RequireCogInSupport {
		cx := float64(x) + float64(l)/2.0
		cy := float64(y) + float64(w)/2.0
		if !centerInRectsConvexHull(cx, cy, rects) {
			return nil, ratio, false
		}
	}

	return links, ratio, true
}

// contactMetrics 候选位置局部贴合与对齐特征（§21.4 - §21.6 & §21A）。
type contactMetrics struct {
	wallScore          float64 // [0,1] 贴箱壁或已有货物侧面的比例
	sameTypeScore      float64 // [0,1] 与同类同朝向货物侧面贴合比例
	sameModelSideScore float64 // [0,1] 与同型号（含水平不同朝向）货物侧面贴合比例
	rowScore           float64 // [0,1] 与邻近货物形成整齐排/顶面平齐的比例
}

// ComputeContactMetrics 基于 Uniform Grid 快速计算候选位置与有效箱壁及邻近货物的贴合度。
func (idx *boxIndex) ComputeContactMetrics(x, y, z, l, w, h int, code string, orient model.Orientation, b effectiveBounds) contactMetrics {
	totalSideArea := float64(2*int64(l)*int64(h) + 2*int64(w)*int64(h))
	if totalSideArea <= 0 {
		return contactMetrics{}
	}
	var wallArea int64
	var sameArea int64
	var sameModelArea int64
	alignHits := 0

	// 有效箱壁贴合
	if x == b.minX {
		wallArea += int64(w) * int64(h)
	}
	if y == b.minY {
		wallArea += int64(l) * int64(h)
	}
	if y+w == b.maxY {
		wallArea += int64(l) * int64(h)
	}

	// 查询扩展 1mm 的邻接网格，寻找面接触的已有货物
	x2, y2, z2 := x+l, y+w, z+h
	cx1, cx2 := cellRange(maxInt(0, x-1), l+2)
	cy1, cy2 := cellRange(maxInt(0, y-1), w+2)
	cz1, cz2 := cellRange(maxInt(0, z-1), h+2)
	stamp := idx.nextStamp()

	for cx := cx1; cx <= cx2; cx++ {
		for cy := cy1; cy <= cy2; cy++ {
			for cz := cz1; cz <= cz2; cz++ {
				for _, id := range idx.grid[gridKey{cx, cy, cz}] {
					if idx.visited[id] == stamp {
						continue
					}
					idx.visited[id] = stamp
					nb := &idx.boxes[id]
					nbx2, nby2, nbz2 := nb.x+nb.l, nb.y+nb.w, nb.z+nb.h
					oz := minInt(z2, nbz2) - maxInt(z, nb.z)
					if oz <= 0 {
						continue
					}

					var faceArea int64
					// X 方向面接触
					if nb.x == x2 || nbx2 == x {
						oy := minInt(y2, nby2) - maxInt(y, nb.y)
						if oy > 0 {
							faceArea = int64(oy) * int64(oz)
						}
					} else if nb.y == y2 || nby2 == y {
						// Y 方向面接触
						ox := minInt(x2, nbx2) - maxInt(x, nb.x)
						if ox > 0 {
							faceArea = int64(ox) * int64(oz)
						}
					}
					if faceArea > 0 {
						wallArea += faceArea
						if nb.item.Code == code {
							sameModelArea += faceArea
							if nb.orient == orient {
								sameArea += faceArea
							}
						}
						if nb.z == z && nbz2 == z2 {
							alignHits++
						}
						if nb.x == x && nbx2 == x2 {
							alignHits++
						}
						if nb.y == y && nby2 == y2 {
							alignHits++
						}
					}
				}
			}
		}
	}

	ws := float64(wallArea) / totalSideArea
	if ws > 1.0 {
		ws = 1.0
	}
	ss := float64(sameArea) / totalSideArea
	if ss > 1.0 {
		ss = 1.0
	}
	sms := float64(sameModelArea) / totalSideArea
	if sms > 1.0 {
		sms = 1.0
	}
	rs := float64(alignHits) / 4.0
	if rs > 1.0 {
		rs = 1.0
	}
	return contactMetrics{
		wallScore:          ws,
		sameTypeScore:      ss,
		sameModelSideScore: sms,
		rowScore:           rs,
	}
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
