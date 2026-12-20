package solver

import "sort"

// Point3i 表示整数毫米三维极值点。
type Point3i struct {
	X, Y, Z int
}

// epSet 维护极值点列表并进行去重、投影与排序（§16）。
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
	s.Add(Point3i{X: b.minX, Y: b.minY, Z: b.minZ})
	return s
}

func (s *epSet) Clone() *epSet {
	pts := make([]Point3i, len(s.pts))
	copy(pts, s.pts)
	seen := make(map[Point3i]struct{}, len(s.seen))
	for k := range s.seen {
		seen[k] = struct{}{}
	}
	return &epSet{
		pts:    pts,
		seen:   seen,
		bounds: s.bounds,
	}
}

func (s *epSet) Add(p Point3i) {
	if p.X < s.bounds.minX || p.X >= s.bounds.maxX ||
		p.Y < s.bounds.minY || p.Y >= s.bounds.maxY ||
		p.Z < s.bounds.minZ || p.Z >= s.bounds.maxZ {
		return
	}
	if _, ok := s.seen[p]; ok {
		return
	}
	s.seen[p] = struct{}{}
	s.pts = append(s.pts, p)
}

// UpdateAfterPlace 在放入新货物 [x,x+l]×[y,y+w]×[z,z+h] 后更新极值点、执行三向投影并移除被覆盖的点（§16）。
func (s *epSet) UpdateAfterPlace(x, y, z, l, w, h int, placed []placedBox) {
	kept := s.pts[:0]
	for _, p := range s.pts {
		if p.X >= x && p.X < x+l && p.Y >= y && p.Y < y+w && p.Z >= z && p.Z < z+h {
			delete(s.seen, p)
			continue
		}
		kept = append(kept, p)
	}
	s.pts = kept

	// 3 个基础极值点：前方(X+L)、右侧(Y+W)、顶部(Z+H)
	pX := Point3i{X: x + l, Y: y, Z: z}
	pY := Point3i{X: x, Y: y + w, Z: z}
	pZ := Point3i{X: x, Y: y, Z: z + h}
	s.Add(pX)
	s.Add(pY)
	s.Add(pZ)

	// 投影到已有箱体表面及有效箱壁（§16.3：Z向下投影、Y向左投影、X向深处投影）
	maxProjX_Y := s.bounds.minX
	maxProjZ_X := s.bounds.minZ
	maxProjZ_Y := s.bounds.minZ
	maxProjY_X := s.bounds.minY
	maxProjY_Z := s.bounds.minY
	maxProjX_Z := s.bounds.minX

	for i := range placed {
		b := &placed[i]
		bx2, by2, bz2 := b.x+b.l, b.y+b.w, b.z+b.h
		// pX=(x+l, y, z) 向下投影到支撑面 Z，向左投影到 Y
		if x+l >= b.x && x+l < bx2 {
			if y >= b.y && y < by2 && bz2 <= z && bz2 > maxProjZ_X {
				maxProjZ_X = bz2
			}
			if z >= b.z && z < bz2 && by2 <= y && by2 > maxProjY_X {
				maxProjY_X = by2
			}
		}
		// pY=(x, y+w, z) 向下投影到支撑面 Z，向深处投影到 X
		if y+w >= b.y && y+w < by2 {
			if x >= b.x && x < bx2 && bz2 <= z && bz2 > maxProjZ_Y {
				maxProjZ_Y = bz2
			}
			if z >= b.z && z < bz2 && bx2 <= x && bx2 > maxProjX_Y {
				maxProjX_Y = bx2
			}
		}
		// pZ=(x, y, z+h) 向左投影到 Y，向深处投影到 X
		if z+h >= b.z && z+h < bz2 {
			if x >= b.x && x < bx2 && by2 <= y && by2 > maxProjY_Z {
				maxProjY_Z = by2
			}
			if y >= b.y && y < by2 && bx2 <= x && bx2 > maxProjX_Z {
				maxProjX_Z = bx2
			}
		}
	}

	if z > s.bounds.minZ {
		s.Add(Point3i{X: x + l, Y: y, Z: maxProjZ_X})
		s.Add(Point3i{X: x, Y: y + w, Z: maxProjZ_Y})
	}
	if y > s.bounds.minY {
		s.Add(Point3i{X: x + l, Y: maxProjY_X, Z: z})
		s.Add(Point3i{X: x, Y: maxProjY_Z, Z: z + h})
	}
	if x > s.bounds.minX {
		s.Add(Point3i{X: maxProjX_Y, Y: y + w, Z: z})
		s.Add(Point3i{X: maxProjX_Z, Y: y, Z: z + h})
	}

	// 限制极值点总数避免超大规模退化
	if len(s.pts) > 600 {
		s.Sort()
		for _, p := range s.pts[400:] {
			delete(s.seen, p)
		}
		s.pts = s.pts[:400]
	}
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
