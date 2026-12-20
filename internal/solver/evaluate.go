package solver

// fitnessMetrics 完整方案的字典序评价指标（§8.11）。
type fitnessMetrics struct {
	valid          bool
	placedMust     int
	totalVolMm3    int64
	totalValMinor  int64
	placedCount    int
	containerCount int
	mustBoxSum     int // MUST 货物所在箱号之和（越小表示越靠前）
	cogOffset      float64
	topWastedVol   int64
	stepCount      int
}

// isBetterSolution 按照 §8.11 严格字典序比较方案 a 是否优于方案 b。
func isBetterSolution(a, b fitnessMetrics, objective string, multiBox bool) bool {
	// 1. 合法方案永远优于非法方案
	if a.valid != b.valid {
		return a.valid
	}
	// 2. 已装 MUST 数量越多越优
	if a.placedMust != b.placedMust {
		return a.placedMust > b.placedMust
	}
	// 3. 主目标（VOLUME 或 VALUE）
	if objective == "VALUE" {
		if a.totalValMinor != b.totalValMinor {
			return a.totalValMinor > b.totalValMinor
		}
		if a.totalVolMm3 != b.totalVolMm3 {
			return a.totalVolMm3 > b.totalVolMm3
		}
	} else {
		if a.totalVolMm3 != b.totalVolMm3 {
			return a.totalVolMm3 > b.totalVolMm3
		}
	}
	// 4. 已装总件数
	if a.placedCount != b.placedCount {
		return a.placedCount > b.placedCount
	}
	// 5. 多箱模式：箱数越少越优，MUST 越靠前越优
	if multiBox {
		if a.containerCount != b.containerCount {
			return a.containerCount < b.containerCount
		}
		if a.mustBoxSum != b.mustBoxSum {
			return a.mustBoxSum < b.mustBoxSum
		}
	}
	// 6. 重心偏移越小越优
	if absFloat(a.cogOffset-b.cogOffset) > 1e-4 {
		return a.cogOffset < b.cogOffset
	}
	// 7. TOP 上方浪费体积越小越优
	if !multiBox && objective != "VALUE" && a.topWastedVol != b.topWastedVol {
		return a.topWastedVol < b.topWastedVol
	}
	// 8. 装载步骤数越少越优
	return a.stepCount < b.stepCount
}
