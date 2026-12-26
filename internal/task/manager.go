package task

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"sync"
	"time"

	"container-packing/internal/config"
	"container-packing/internal/model"
	"container-packing/internal/repository"
	"container-packing/internal/solver"
)

// SSEEvent 表示一条推送给前端的 SSE 事件。
type SSEEvent struct {
	ID    int64
	Event string
	Data  string
}

type taskRuntime struct {
	id          int64
	orderID     int64
	orderRev    int
	snapshot    model.InputSnapshot
	params      model.SolveParams
	cancel      context.CancelFunc
	canceled    bool
	mu          sync.Mutex
	subs        map[chan SSEEvent]struct{}
	eventSeq    int64
	lastEvent   *SSEEvent
	done        bool
}

func (tr *taskRuntime) broadcast(event string, payload any) {
	b, _ := json.Marshal(payload)
	tr.mu.Lock()
	tr.eventSeq++
	ev := SSEEvent{ID: tr.eventSeq, Event: event, Data: string(b)}
	tr.lastEvent = &ev
	isTerminal := event == "done" || event == "canceled" || event == "failed"
	if isTerminal {
		tr.done = true
	}
	for ch := range tr.subs {
		select {
		case ch <- ev:
		default:
			// 慢消费者丢弃非终态旧进度，终态事件尽力阻塞投递
			if isTerminal {
				select {
				case ch <- ev:
				case <-time.After(200 * time.Millisecond):
				}
			}
		}
		if isTerminal {
			close(ch)
			delete(tr.subs, ch)
		}
	}
	tr.mu.Unlock()
}

// Manager 管理异步求解队列、全局并行令牌、取消与 SSE 订阅（第 16 章）。
type Manager struct {
	store     *repository.Store
	cfg       config.SolverConfig
	queue     chan *taskRuntime
	workerSem chan struct{}

	mu           sync.RWMutex
	active       map[int64]*taskRuntime
	stopCh       chan struct{}
	shutdownOnce sync.Once
	wg           sync.WaitGroup
}

func NewManager(store *repository.Store, cfg config.SolverConfig) *Manager {
	if cfg.MaxConcurrentTasks <= 0 {
		cfg.MaxConcurrentTasks = 2
	}
	if cfg.QueueCapacity <= 0 {
		cfg.QueueCapacity = 100
	}
	if cfg.WorkerCount <= 0 {
		cfg.WorkerCount = 4
	}
	m := &Manager{
		store:     store,
		cfg:       cfg,
		queue:     make(chan *taskRuntime, cfg.QueueCapacity),
		workerSem: make(chan struct{}, cfg.WorkerCount),
		active:    make(map[int64]*taskRuntime),
		stopCh:    make(chan struct{}),
	}
	for i := 0; i < cfg.MaxConcurrentTasks; i++ {
		m.wg.Add(1)
		go m.runSlot(i)
	}
	return m
}

func (m *Manager) Shutdown() {
	m.shutdownOnce.Do(func() {
		close(m.stopCh)
		m.mu.RLock()
		for _, tr := range m.active {
			tr.mu.Lock()
			if tr.cancel != nil {
				tr.cancel()
			}
			tr.mu.Unlock()
		}
		m.mu.RUnlock()
		m.wg.Wait()
	})
}

// Submit 提交异步求解任务，持久化输入快照后立即返回任务记录（202 Accepted）。
func (m *Manager) Submit(order *model.Order, container *model.ContainerType, rules model.RuleConfig, params model.SolveParams) (*model.SolveTask, error) {
	if params.Mode == "" {
		params.Mode = order.Mode
	}
	if params.Objective == "" {
		params.Objective = order.Objective
	}
	if params.MaxContainers <= 0 {
		params.MaxContainers = order.MaxContainers
	}
	if params.Mode == "SINGLE" {
		params.MaxContainers = 1
	}
	if params.BudgetMode == "" {
		params.BudgetMode = "TIME"
	}
	if params.TimeBudgetSec <= 0 {
		params.TimeBudgetSec = m.cfg.DefaultTimeBudgetSec
	}
	if params.TimeBudgetSec < m.cfg.MinTimeBudgetSec {
		params.TimeBudgetSec = m.cfg.MinTimeBudgetSec
	}
	if params.TimeBudgetSec > m.cfg.MaxTimeBudgetSec {
		params.TimeBudgetSec = m.cfg.MaxTimeBudgetSec
	}
	if params.Seed == "" {
		params.Seed = fmt.Sprintf("%d", time.Now().Unix())
	}
	if params.MaxItemsPerStep <= 0 {
		params.MaxItemsPerStep = rules.MaxItemsPerStep
		if params.MaxItemsPerStep <= 0 {
			params.MaxItemsPerStep = 12
		}
	}
	if params.AllowLiftInsideDoor != nil {
		rules.AllowLiftInsideDoor = *params.AllowLiftInsideDoor
	}

	snapshot := model.InputSnapshot{
		OrderID:       order.ID,
		OrderName:     order.Name,
		OrderRevision: order.Revision,
		Container:     *container,
		Rules:         rules,
		Items:         order.Items,
	}

	rec, err := m.store.CreateSolveTask(order.ID, order.Revision, params.Seed, params, snapshot)
	if err != nil {
		return nil, err
	}

	tr := &taskRuntime{
		id:       rec.ID,
		orderID:  order.ID,
		orderRev: order.Revision,
		snapshot: snapshot,
		params:   params,
		subs:     make(map[chan SSEEvent]struct{}),
	}

	m.mu.Lock()
	m.active[rec.ID] = tr
	qPos := len(m.queue) + 1
	m.mu.Unlock()

	select {
	case m.queue <- tr:
		rec.QueuePosition = qPos
		tr.broadcast("pending", model.TaskProgress{TaskID: rec.ID, Status: "PENDING", QueuePosition: qPos})
		_ = m.store.UpdateOrderStatus(order.ID, "SOLVING")
		m.store.AddAuditLog("SUBMIT_SOLVE_TASK", "solve_task", fmt.Sprintf("%d", rec.ID), map[string]any{"orderId": order.ID, "seed": params.Seed})
		return rec, nil
	default:
		m.mu.Lock()
		delete(m.active, rec.ID)
		m.mu.Unlock()
		_ = m.store.FinishTask(rec.ID, "FAILED", "", "QUEUE_FULL", "任务队列已满，请稍后再试", nil, model.TaskProgress{TaskID: rec.ID})
		return nil, errors.New("任务队列已满，请稍后再试")
	}
}

// Cancel 取消排队中或运行中的任务（§16.3）。
func (m *Manager) Cancel(taskID int64) (*model.SolveTask, error) {
	m.mu.RLock()
	tr, ok := m.active[taskID]
	m.mu.RUnlock()
	if ok {
		tr.mu.Lock()
		tr.canceled = true
		if tr.cancel != nil {
			tr.cancel()
		}
		tr.mu.Unlock()
		_ = m.store.UpdateTaskCanceling(taskID)
	}
	return m.store.GetSolveTask(taskID)
}

// Subscribe 订阅指定任务的 SSE 事件流。
func (m *Manager) Subscribe(taskID int64) (chan SSEEvent, func(), bool) {
	m.mu.RLock()
	tr, ok := m.active[taskID]
	m.mu.RUnlock()
	if !ok {
		return nil, nil, false
	}
	ch := make(chan SSEEvent, 16)
	tr.mu.Lock()
	if tr.done {
		if tr.lastEvent != nil {
			ch <- *tr.lastEvent
		}
		close(ch)
		tr.mu.Unlock()
		return ch, func() {}, true
	}
	tr.subs[ch] = struct{}{}
	if tr.lastEvent != nil {
		select {
		case ch <- *tr.lastEvent:
		default:
		}
	}
	tr.mu.Unlock()

	unsub := func() {
		tr.mu.Lock()
		if _, exists := tr.subs[ch]; exists {
			delete(tr.subs, ch)
			close(ch)
		}
		tr.mu.Unlock()
	}
	return ch, unsub, true
}

func (m *Manager) runSlot(slotIdx int) {
	defer m.wg.Done()
	for {
		select {
		case <-m.stopCh:
			return
		case tr := <-m.queue:
			m.executeTask(tr, slotIdx)
		}
	}
}

func (m *Manager) executeTask(tr *taskRuntime, slotIdx int) {
	defer func() {
		// 延迟 30 秒从 active map 清理，便于刚刚结束时客户端获取终态 SSE
		go func(id int64) {
			time.Sleep(30 * time.Second)
			m.mu.Lock()
			delete(m.active, id)
			m.mu.Unlock()
		}(tr.id)
	}()

	tr.mu.Lock()
	if tr.canceled {
		tr.mu.Unlock()
		prog := model.TaskProgress{TaskID: tr.id, Status: "CANCELED", StopReason: "CANCELED"}
		_ = m.store.FinishTask(tr.id, "CANCELED", "CANCELED", "", "", nil, prog)
		tr.broadcast("canceled", prog)
		return
	}
	ctx, cancel := context.WithCancel(context.Background())
	tr.cancel = cancel
	tr.mu.Unlock()
	defer cancel()

	_ = m.store.UpdateTaskRunning(tr.id)
	tr.broadcast("started", model.TaskProgress{TaskID: tr.id, Status: "RUNNING"})

	var lastDBWrite time.Time
	var lastSSEWrite time.Time
	var latestProg model.TaskProgress
	latestProg.TaskID = tr.id

	onProg := func(ev solver.ProgressEvent) {
		now := time.Now()
		prog := model.TaskProgress{
			TaskID:          tr.id,
			Status:          "RUNNING",
			ElapsedMs:       ev.ElapsedMs,
			Generation:      ev.Generation,
			Evaluations:     ev.Evaluations,
			BestUtilization: ev.BestUtilization,
			PlacedCount:     ev.PlacedCount,
			Containers:      ev.Containers,
		}
		latestProg = prog
		if ev.IsNewBest || now.Sub(lastSSEWrite) >= 250*time.Millisecond {
			lastSSEWrite = now
			evName := "progress"
			if ev.IsNewBest {
				evName = "best"
			}
			tr.broadcast(evName, prog)
		}
		// §16.6: SQLite 最多每秒持久化一次进度快照
		if now.Sub(lastDBWrite) >= time.Second {
			lastDBWrite = now
			_ = m.store.UpdateTaskProgress(tr.id, prog)
		}
	}

	res, err := solver.Solve(ctx, solver.SolveRequest{
		Container:       tr.snapshot.Container,
		Rules:           tr.snapshot.Rules,
		Items:           tr.snapshot.Items,
		Params:          tr.params,
		WorkerSemaphore: m.workerSem,
		OnProgress:      onProg,
	})

	slog.Info("solve_task_finished",
		"slot", slotIdx,
		"taskId", tr.id,
		"orderId", tr.orderID,
		"orderRevision", tr.orderRev,
		"seed", tr.params.Seed,
		"err", err,
	)

	if err != nil {
		if errors.Is(err, context.Canceled) {
			prog := latestProg
			prog.Status = "CANCELED"
			prog.StopReason = "CANCELED"
			_ = m.store.FinishTask(tr.id, "CANCELED", "CANCELED", "", "", nil, prog)
			tr.broadcast("canceled", prog)
			return
		}
		prog := latestProg
		prog.Status = "FAILED"
		prog.ErrorMessage = err.Error()
		_ = m.store.FinishTask(tr.id, "FAILED", "", "SOLVER_ERROR", err.Error(), nil, prog)
		tr.broadcast("failed", prog)
		return
	}

	// 保存方案组（支持一次求解保存多套不同堆叠策略的合法对比方案；主方案仍为第一套最高利用率方案）
	taskIDCopy := tr.id
	alts := res.Alternatives
	if len(alts) == 0 {
		alts = []solver.AlternativeSolution{
			{
				StrategyCode:  "MAX_UTIL",
				StrategyLabel: tr.params.Objective,
				Plans:         res.Plans,
				Unplaced:      res.Unplaced,
				Report:        res.Report,
				TotalPlaced:   res.TotalPlaced,
				TotalUnplaced: res.TotalUnplaced,
				MustUnplaced:  res.MustUnplaced,
				TotalUtil:     res.TotalUtil,
			},
		}
	}

	savedIDs := make([]int64, 0, len(alts))
	var primarySetID int64
	// 倒序保存以便主方案 (idx=0) 拥有最大 ID，在按 id DESC 排序的列表中最先展示
	for idx := len(alts) - 1; idx >= 0; idx-- {
		alt := alts[idx]
		solName := fmt.Sprintf("求解方案 #%d (%s)", tr.id, tr.params.Objective)
		if alt.StrategyLabel != "" && alt.StrategyLabel != tr.params.Objective {
			if alt.Relaxed {
				solName = fmt.Sprintf("方案 #%d · %s", tr.id, alt.StrategyLabel)
			} else if alt.HasVerticalStack {
				solName = fmt.Sprintf("方案 #%d · %s · 同型号%.0f%%", tr.id, alt.StrategyLabel, alt.SameModelStackRate*100)
			} else {
				solName = fmt.Sprintf("方案 #%d · %s", tr.id, alt.StrategyLabel)
			}
		}
		altSnap := tr.snapshot
		if alt.Rules != nil {
			altSnap.Rules = *alt.Rules
		}
		saved, saveErr := m.store.SaveSolutionSet(
			tr.orderID,
			tr.orderRev,
			&taskIDCopy,
			solName,
			"SOLVER",
			nil,
			altSnap,
			&tr.params,
			alt.Plans,
			alt.Unplaced,
			alt.Report,
			res.PartialResult,
		)
		if saveErr != nil {
			if idx == 0 && primarySetID == 0 {
				prog := latestProg
				prog.Status = "FAILED"
				prog.ErrorMessage = saveErr.Error()
				_ = m.store.FinishTask(tr.id, "FAILED", "", "DB_SAVE_ERROR", saveErr.Error(), nil, prog)
				tr.broadcast("failed", prog)
				return
			}
			slog.Warn("save_alternative_solution_failed", "taskId", tr.id, "strategy", alt.StrategyCode, "err", saveErr)
			continue
		}
		savedIDs = append(savedIDs, saved.ID)
		if idx == 0 {
			primarySetID = saved.ID
		}
	}
	if primarySetID == 0 && len(savedIDs) > 0 {
		primarySetID = savedIDs[len(savedIDs)-1]
	}
	// 将 savedIDs 反转为主方案在前的顺序
	for i, j := 0, len(savedIDs)-1; i < j; i, j = i+1, j-1 {
		savedIDs[i], savedIDs[j] = savedIDs[j], savedIDs[i]
	}

	finalStatus := "SUCCEEDED"
	eventName := "done"
	if res.StopReason == "CANCELED" {
		finalStatus = "CANCELED"
		eventName = "canceled"
	}

	setID := primarySetID
	finalProg := model.TaskProgress{
		TaskID:          tr.id,
		Status:          finalStatus,
		ElapsedMs:       res.ElapsedMs,
		Generation:      res.Generations,
		Evaluations:     res.Evaluations,
		BestUtilization: res.TotalUtil,
		PlacedCount:     res.TotalPlaced,
		Containers:      len(res.Plans),
		SetID:           &setID,
		SetIDs:          savedIDs,
		StopReason:      res.StopReason,
	}
	_ = m.store.FinishTask(tr.id, finalStatus, res.StopReason, "", "", &setID, finalProg)
	_ = m.store.UpdateOrderStatus(tr.orderID, "SOLVED")
	tr.broadcast(eventName, finalProg)
}
