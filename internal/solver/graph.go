package solver

import (
	"errors"
	"sort"
)

// ErrDependencyCycle 表示装载依赖图存在有向环，布局不可按直线推入顺序执行（§25.6 / ALG-T050）。
var ErrDependencyCycle = errors.New("loading dependency graph contains a directed cycle")

// LoadingGraph 表示单箱货物的装载依赖有向图（§25）。
type LoadingGraph struct {
	NodeCount int
	Adj       [][]int // Adj[u] = 所有必须晚于 u 装入的节点 v
	InDegree  []int
}

// BuildLoadingGraph 根据最终坐标构建无重复边的装载依赖图：
// 1) SUPPORT 边：若 lower 直接支撑 upper，则 lower -> upper；
// 2) PATH 边：若 B 与 A 的门口水平推入扫掠体 [A.x, L]×[A.y, A.y+A.w]×[A.z, A.z+A.h] 相交，则 A -> B。
func BuildLoadingGraph(boxes []placedBox, containerL, tol int) *LoadingGraph {
	n := len(boxes)
	g := &LoadingGraph{
		NodeCount: n,
		Adj:       make([][]int, n),
		InDegree:  make([]int, n),
	}
	if n <= 1 {
		return g
	}
	if tol < 0 {
		tol = 0
	}

	seenEdge := make(map[uint64]struct{}, n*4)
	addEdge := func(u, v int) {
		if u == v {
			return
		}
		key := (uint64(u) << 32) | uint64(v)
		if _, ok := seenEdge[key]; ok {
			return
		}
		seenEdge[key] = struct{}{}
		g.Adj[u] = append(g.Adj[u], v)
		g.InDegree[v]++
	}

	for i := 0; i < n; i++ {
		a := &boxes[i]
		ax2, ay2, az2 := a.x+a.l, a.y+a.w, a.z+a.h
		for j := 0; j < n; j++ {
			if i == j {
				continue
			}
			b := &boxes[j]
			bx2, by2, bz2 := b.x+b.l, b.y+b.w, b.z+b.h

			// 1. SUPPORT: a 支撑 b (a.topZ ≈ b.z 且 XY 投影有正面积重叠)
			if b.z > 0 && az2 >= b.z-tol && az2 <= b.z+tol &&
				a.x < bx2 && ax2 > b.x && a.y < by2 && ay2 > b.y {
				addEdge(i, j)
			}

			// 2. PATH: b 位于 a 的门口扫掠体 [a.x, containerL]×[a.y, ay2]×[a.z, az2] 内 => a 必须先于 b 装入
			if b.x+b.l > a.x && b.x < containerL &&
				b.y < ay2 && by2 > a.y &&
				b.z < az2 && bz2 > a.z {
				addEdge(i, j)
			}
		}
	}
	return g
}

// GenerateLoadingSequence 使用 Kahn 拓扑排序（§26）生成可执行装载顺序；
// 多个节点同时就绪时按 §26.2 业务优先级选择（连续排 -> 深处 -> 底层 -> 同类 -> 朝向 -> 卸货序 -> Y小 -> 编号）。
func GenerateLoadingSequence(boxes []placedBox, containerL, tol int) ([]int, error) {
	n := len(boxes)
	if n == 0 {
		return nil, nil
	}
	if n == 1 {
		return []int{0}, nil
	}

	g := BuildLoadingGraph(boxes, containerL, tol)
	inDeg := make([]int, n)
	copy(inDeg, g.InDegree)

	ready := make([]int, 0, n)
	for i := 0; i < n; i++ {
		if inDeg[i] == 0 {
			ready = append(ready, i)
		}
	}

	order := make([]int, 0, n)
	var prev *placedBox

	for len(ready) > 0 {
		// 从 ready 集合中按 §26.2 挑选最优的下一个装入节点
		bestPos := 0
		for k := 1; k < len(ready); k++ {
			if isBetterReadyNode(&boxes[ready[k]], &boxes[ready[bestPos]], prev) {
				bestPos = k
			}
		}
		u := ready[bestPos]
		ready[bestPos] = ready[len(ready)-1]
		ready = ready[:len(ready)-1]

		order = append(order, u)
		prev = &boxes[u]

		for _, v := range g.Adj[u] {
			inDeg[v]--
			if inDeg[v] == 0 {
				ready = append(ready, v)
			}
		}
	}

	if len(order) != n {
		return nil, ErrDependencyCycle
	}
	return order, nil
}

func isContiguousWithPrev(b, prev *placedBox) bool {
	if prev == nil {
		return false
	}
	if b.item.Code != prev.item.Code || b.orient != prev.orient || b.z != prev.z {
		return false
	}
	// 同排(Y相邻且X相等) 或 同列(X相邻且Y相等)
	sameRow := b.x == prev.x && (b.y == prev.y+prev.w || b.y+b.w == prev.y)
	sameCol := b.y == prev.y && (b.x == prev.x+prev.l || b.x+b.l == prev.x)
	return sameRow || sameCol
}

func isBetterReadyNode(a, b, prev *placedBox) bool {
	// 1. 与上一个装载货物形成连续排
	ca, cb := isContiguousWithPrev(a, prev), isContiguousWithPrev(b, prev)
	if ca != cb {
		return ca
	}
	// 2. 位于更深的位置（X 更小）
	if a.x != b.x {
		return a.x < b.x
	}
	// 3. 位于更低的位置（Z 更小）
	if a.z != b.z {
		return a.z < b.z
	}
	// 4. 与上一步同类型
	if prev != nil {
		sa, sb := a.item.Code == prev.item.Code, b.item.Code == prev.item.Code
		if sa != sb {
			return sa
		}
		oa, ob := a.orient == prev.orient && a.h == prev.h, b.orient == prev.orient && b.h == prev.h
		if oa != ob {
			return oa
		}
	}
	// 5. 卸货顺序（后卸先装：UnloadSeq 大的先装，0 视为不指定）
	if a.item.UnloadSeq != b.item.UnloadSeq {
		return a.item.UnloadSeq > b.item.UnloadSeq
	}
	// 6. Y 较小优先
	if a.y != b.y {
		return a.y < b.y
	}
	// 7. 稳定货物编码与编号
	if a.item.Code != b.item.Code {
		return a.item.Code < b.item.Code
	}
	return a.item.ItemNo < b.item.ItemNo
}

// isCompleteGridRect 检查同尺寸、同高度的一组货物是否构成完整矩形或连续排（§27.3）。
func isCompleteGridRect(group []placedBox) bool {
	n := len(group)
	if n <= 1 {
		return true
	}
	l, w := group[0].l, group[0].w
	xsMap := make(map[int]struct{}, n)
	ysMap := make(map[int]struct{}, n)
	pts := make(map[[2]int]struct{}, n)

	for i := range group {
		b := &group[i]
		if b.l != l || b.w != w || b.h != group[0].h || b.z != group[0].z {
			return false
		}
		xsMap[b.x] = struct{}{}
		ysMap[b.y] = struct{}{}
		pts[[2]int{b.x, b.y}] = struct{}{}
	}
	if len(xsMap)*len(ysMap) != n || len(pts) != n {
		return false
	}

	xs := make([]int, 0, len(xsMap))
	for x := range xsMap {
		xs = append(xs, x)
	}
	sort.Ints(xs)
	for i := 1; i < len(xs); i++ {
		if xs[i]-xs[i-1] != l {
			return false
		}
	}

	ys := make([]int, 0, len(ysMap))
	for y := range ysMap {
		ys = append(ys, y)
	}
	sort.Ints(ys)
	for i := 1; i < len(ys); i++ {
		if ys[i]-ys[i-1] != w {
			return false
		}
	}
	return true
}
