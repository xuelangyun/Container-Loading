package solver

import "sort"

// Point3i 表示整数毫米三维极值点。
type Point3i struct {
	X, Y, Z int
}

// epSet 维护极值点列表并进行去重与排序。
type epSet struct {
	pts    []Point3i
	seen   map[Point3i]struct{}
	bounds effectiveBounds
}

func newEPSet(b effectiveBounds) *epSet {
	s := &epSet{
		pts:    make([]Point3i, 0, 64),
		seen:   make(map[Point3i]struct{}, 64),
		bounds: b,
	}
	s.Add(Point3i{X: b.minX, Y: b.minY, Z: 0})
	return s
}

func (s *epSet) Add(p Point3i) {
	if p.X < s.bounds.minX || p.X >= s.bounds.maxX ||
		p.Y < s.bounds.minY || p.Y >= s.bounds.maxY ||
		p.Z < 0 || p.Z >= s.bounds.maxZ {
		return
	}
	if _, ok := s.seen[p]; ok {
		return
	}
	s.seen[p] = struct{}{}
	s.pts = append(s.pts, p)
}

// UpdateAfterPlace 在放入新货物 [x,x+l]×[y,y+w]×[z,z+h] 后更新极值点并移除被覆盖的点。
func (s *epSet) UpdateAfterPlace(x, y, z, l, w, h int, placed []placedBox) {
	// 移除落入新货物内部或正好被新货物占用的极值点
	kept := s.pts[:0]
	for _, p := range s.pts {
		if p.X >= x && p.X < x+l && p.Y >= y && p.Y < y+w && p.Z >= z && p.Z < z+h {
			delete(s.seen, p)
			continue
		}
		kept = append(kept, p)
	}
	s.pts = kept

	// 生成 3 个基础极值点：前方(X+L)、右侧(Y+W)、顶部(Z+H)
	s.Add(Point3i{X: x + l, Y: y, Z: z})
	s.Add(Point3i{X: x, Y: y + w, Z: z})
	s.Add(Point3i{X: x, Y: y, Z: z + h})

	// 投影到地面与左侧，提升紧凑度
	if z > 0 {
		s.Add(Point3i{X: x + l, Y: y, Z: 0})
		s.Add(Point3i{X: x, Y: y + w, Z: 0})
	}
	if y > s.bounds.minY {
		s.Add(Point3i{X: x + l, Y: s.bounds.minY, Z: z})
	}

	// 限制极值点总数避免超大规模退化
	if len(s.pts) > 600 {
		s.Sort()
		for _, p := range s.pts[400:] {
			delete(s.seen, p)
		}
		s.pts = s.pts[:400]
	}
	_ = placed
}

// Sort 按深处优先(X小) -> 底层优先(Z小) -> 靠左优先(Y小)排序。
func (s *epSet) Sort() {
	sort.Slice(s.pts, func(i, j int) bool {
		a, b := s.pts[i], s.pts[j]
		if a.X != b.X {
			return a.X < b.X
		}
		if a.Z != b.Z {
			return a.Z < b.Z
		}
		return a.Y < b.Y
	})
}
