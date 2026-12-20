package solver

import "sort"

// EmptySpace 表示最大剩余空长方体空间（EMS, §17.2）。
type EmptySpace struct {
	X, Y, Z int
	L, W, H int
}

func (s EmptySpace) Volume() int64 {
	return int64(s.L) * int64(s.W) * int64(s.H)
}

func (s EmptySpace) Fits(l, w, h int) bool {
	return s.L >= l && s.W >= w && s.H >= h
}

func (s EmptySpace) Contains(o EmptySpace) bool {
	return s.X <= o.X && s.Y <= o.Y && s.Z <= o.Z &&
		s.X+s.L >= o.X+o.L && s.Y+s.W >= o.Y+o.W && s.Z+s.H >= o.Z+o.H
}

// emsSet 维护当前集装箱的最大剩余空间集合（§17）。
type emsSet struct {
	spaces []EmptySpace
	bounds effectiveBounds
	minDim int
	maxCap int
}

func newEMSSet(b effectiveBounds, minDim int) *emsSet {
	if minDim < 1 {
		minDim = 1
	}
	s := &emsSet{
		spaces: make([]EmptySpace, 0, 64),
		bounds: b,
		minDim: minDim,
		maxCap: 240,
	}
	initL := b.maxX - b.minX
	initW := b.maxY - b.minY
	initH := b.maxZ - b.minZ
	if initL > 0 && initW > 0 && initH > 0 {
		s.spaces = append(s.spaces, EmptySpace{
			X: b.minX,
			Y: b.minY,
			Z: b.minZ,
			L: initL,
			W: initW,
			H: initH,
		})
	}
	return s
}

func (e *emsSet) Clone() *emsSet {
	cp := make([]EmptySpace, len(e.spaces))
	copy(cp, e.spaces)
	return &emsSet{
		spaces: cp,
		bounds: e.bounds,
		minDim: e.minDim,
		maxCap: e.maxCap,
	}
}

// UpdateAfterPlace 放入货物后执行六方向切割（§17.5）；
// 若为 TOP 货物，额外切除其正上方至箱顶的禁放柱体（§17 / ALG-T037）。
func (e *emsSet) UpdateAfterPlace(x, y, z, l, w, h int, isTop bool) {
	e.subtractBox(x, y, z, l, w, h)
	if isTop && z+h < e.bounds.maxZ {
		e.subtractBox(x, y, z+h, l, w, e.bounds.maxZ-(z+h))
	}
}

func (e *emsSet) subtractBox(bx, by, bz, bl, bw, bh int) {
	bx2, by2, bz2 := bx+bl, by+bw, bz+bh
	next := make([]EmptySpace, 0, len(e.spaces)+6)

	for _, sp := range e.spaces {
		sx2, sy2, sz2 := sp.X+sp.L, sp.Y+sp.W, sp.Z+sp.H
		// 判断正体积交集
		ix1 := maxInt(sp.X, bx)
		ix2 := minInt(sx2, bx2)
		iy1 := maxInt(sp.Y, by)
		iy2 := minInt(sy2, by2)
		iz1 := maxInt(sp.Z, bz)
		iz2 := minInt(sz2, bz2)
		if ix2 <= ix1 || iy2 <= iy1 || iz2 <= iz1 {
			next = append(next, sp)
			continue
		}

		// 六方向切割（§17.5）
		// 1. X 负方向
		if ix1 > sp.X {
			c := EmptySpace{X: sp.X, Y: sp.Y, Z: sp.Z, L: ix1 - sp.X, W: sp.W, H: sp.H}
			if e.isUsable(c) {
				next = append(next, c)
			}
		}
		// 2. X 正方向
		if sx2 > ix2 {
			c := EmptySpace{X: ix2, Y: sp.Y, Z: sp.Z, L: sx2 - ix2, W: sp.W, H: sp.H}
			if e.isUsable(c) {
				next = append(next, c)
			}
		}
		// 3. Y 负方向
		if iy1 > sp.Y {
			c := EmptySpace{X: sp.X, Y: sp.Y, Z: sp.Z, L: sp.L, W: iy1 - sp.Y, H: sp.H}
			if e.isUsable(c) {
				next = append(next, c)
			}
		}
		// 4. Y 正方向
		if sy2 > iy2 {
			c := EmptySpace{X: sp.X, Y: iy2, Z: sp.Z, L: sp.L, W: sy2 - iy2, H: sp.H}
			if e.isUsable(c) {
				next = append(next, c)
			}
		}
		// 5. Z 负方向
		if iz1 > sp.Z {
			c := EmptySpace{X: sp.X, Y: sp.Y, Z: sp.Z, L: sp.L, W: sp.W, H: iz1 - sp.Z}
			if e.isUsable(c) {
				next = append(next, c)
			}
		}
		// 6. Z 正方向
		if sz2 > iz2 {
			c := EmptySpace{X: sp.X, Y: sp.Y, Z: iz2, L: sp.L, W: sp.W, H: sz2 - iz2}
			if e.isUsable(c) {
				next = append(next, c)
			}
		}
	}

	e.spaces = pruneEMS(next, e.maxCap)
}

func (e *emsSet) isUsable(s EmptySpace) bool {
	return s.L >= e.minDim && s.W >= e.minDim && s.H >= e.minDim
}

// pruneEMS 去重、移除被其他 EMS 完全包含的冗余空间（§17.7），并按容量上限裁剪。
func pruneEMS(spaces []EmptySpace, maxCap int) []EmptySpace {
	if len(spaces) <= 1 {
		return spaces
	}
	// 按体积降序排列，这样较大的空间在前，方便包含关系剪枝
	sort.Slice(spaces, func(i, j int) bool {
		vi, vj := spaces[i].Volume(), spaces[j].Volume()
		if vi != vj {
			return vi > vj
		}
		if spaces[i].X != spaces[j].X {
			return spaces[i].X < spaces[j].X
		}
		if spaces[i].Z != spaces[j].Z {
			return spaces[i].Z < spaces[j].Z
		}
		return spaces[i].Y < spaces[j].Y
	})

	kept := make([]EmptySpace, 0, len(spaces))
	for i := range spaces {
		cand := spaces[i]
		contained := false
		for j := range kept {
			if kept[j].Contains(cand) {
				contained = true
				break
			}
		}
		if !contained {
			kept = append(kept, cand)
			if maxCap > 0 && len(kept) >= maxCap {
				break
			}
		}
	}
	return kept
}

// FindEnclosingSpace 查找覆盖指定起点且体积最大的 EMS（用于同类成块 §19.5）。
func (e *emsSet) FindEnclosingSpace(x, y, z, l, w, h int) (EmptySpace, bool) {
	var best EmptySpace
	found := false
	for _, sp := range e.spaces {
		if sp.X <= x && sp.Y <= y && sp.Z <= z &&
			sp.X+sp.L >= x+l && sp.Y+sp.W >= y+w && sp.Z+sp.H >= z+h {
			avail := EmptySpace{
				X: x,
				Y: y,
				Z: z,
				L: sp.X + sp.L - x,
				W: sp.Y + sp.W - y,
				H: sp.Z + sp.H - z,
			}
			if !found || avail.Volume() > best.Volume() {
				best = avail
				found = true
			}
		}
	}
	return best, found
}
