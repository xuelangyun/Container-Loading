package api

import (
	"encoding/csv"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strconv"
	"strings"
	"time"

	"container-packing/internal/config"
	"container-packing/internal/model"
	"container-packing/internal/repository"
	"container-packing/internal/service"
	"container-packing/internal/validator"

	"github.com/go-chi/chi/v5"
	"github.com/go-chi/chi/v5/middleware"
)

type fieldError struct {
	Field  string `json:"field"`
	Reason string `json:"reason"`
}

type errorEnvelope struct {
	Code      string       `json:"code"`
	Message   string       `json:"message"`
	RequestID string       `json:"requestId"`
	Details   []fieldError `json:"details,omitempty"`
}

func writeJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}

func writeError(w http.ResponseWriter, r *http.Request, status int, code, msg string, details []fieldError) {
	reqID := middleware.GetReqID(r.Context())
	writeJSON(w, status, errorEnvelope{
		Code:      code,
		Message:   msg,
		RequestID: reqID,
		Details:   details,
	})
}

func parseIDParam(r *http.Request, key string) (int64, error) {
	return strconv.ParseInt(chi.URLParam(r, key), 10, 64)
}

// ==================== 健康检查与版本 ====================

func (s *Server) handleHealth(w http.ResponseWriter, r *http.Request) {
	dbOK := s.Store.Reader.Ping() == nil
	writeJSON(w, http.StatusOK, map[string]any{
		"status": "ok",
		"dbOk":   dbOK,
		"time":   time.Now().UTC().Format(time.RFC3339),
	})
}

func (s *Server) handleVersion(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{
		"appVersion":       config.AppVersion,
		"algorithmVersion": config.AlgorithmVersion,
		"schemaVersion":    config.SchemaVersion,
	})
}

// ==================== 箱型管理 ====================

func (s *Server) handleListContainers(w http.ResponseWriter, r *http.Request) {
	list, err := s.Store.ListContainers()
	if err != nil {
		writeError(w, r, http.StatusInternalServerError, "DB_ERROR", err.Error(), nil)
		return
	}
	writeJSON(w, http.StatusOK, list)
}

func isUnsupportedLoadingMode(mode string) bool {
	return strings.EqualFold(strings.TrimSpace(mode), "TOP")
}

func (s *Server) handleCreateContainer(w http.ResponseWriter, r *http.Request) {
	var c model.ContainerType
	if err := json.NewDecoder(r.Body).Decode(&c); err != nil {
		writeError(w, r, http.StatusBadRequest, "INVALID_JSON", "请求体 JSON 解析失败", nil)
		return
	}
	if isUnsupportedLoadingMode(c.LoadingMode) {
		writeError(w, r, http.StatusUnprocessableEntity, "UNSUPPORTED_FEATURE", "当前版本暂不支持顶部吊入(TOP)装载方式", []fieldError{
			{Field: "loadingMode", Reason: "P0 阶段仅支持 DOOR 装载方式"},
		})
		return
	}
	if errs := validateContainerInput(c); len(errs) > 0 {
		writeError(w, r, http.StatusBadRequest, "VALIDATION_ERROR", "箱型参数校验失败", errs)
		return
	}
	created, err := s.Store.CreateContainer(c)
	if err != nil {
		writeError(w, r, http.StatusConflict, "DB_CONFLICT", err.Error(), nil)
		return
	}
	writeJSON(w, http.StatusCreated, created)
}

func (s *Server) handleUpdateContainer(w http.ResponseWriter, r *http.Request) {
	id, err := parseIDParam(r, "id")
	if err != nil {
		writeError(w, r, http.StatusBadRequest, "INVALID_ID", "无效的箱型 ID", nil)
		return
	}
	var c model.ContainerType
	if err := json.NewDecoder(r.Body).Decode(&c); err != nil {
		writeError(w, r, http.StatusBadRequest, "INVALID_JSON", "请求体 JSON 解析失败", nil)
		return
	}
	if isUnsupportedLoadingMode(c.LoadingMode) {
		writeError(w, r, http.StatusUnprocessableEntity, "UNSUPPORTED_FEATURE", "当前版本暂不支持顶部吊入(TOP)装载方式", []fieldError{
			{Field: "loadingMode", Reason: "P0 阶段仅支持 DOOR 装载方式"},
		})
		return
	}
	if errs := validateContainerInput(c); len(errs) > 0 {
		writeError(w, r, http.StatusBadRequest, "VALIDATION_ERROR", "箱型参数校验失败", errs)
		return
	}
	updated, err := s.Store.UpdateContainer(id, c)
	if errors.Is(err, repository.ErrNotFound) {
		writeError(w, r, http.StatusNotFound, "NOT_FOUND", "箱型不存在", nil)
		return
	}
	if err != nil {
		writeError(w, r, http.StatusConflict, "DB_ERROR", err.Error(), nil)
		return
	}
	writeJSON(w, http.StatusOK, updated)
}

func (s *Server) handleDeleteContainer(w http.ResponseWriter, r *http.Request) {
	id, err := parseIDParam(r, "id")
	if err != nil {
		writeError(w, r, http.StatusBadRequest, "INVALID_ID", "无效的箱型 ID", nil)
		return
	}
	err = s.Store.DeleteContainer(id)
	if errors.Is(err, repository.ErrBuiltinProtected) {
		writeError(w, r, http.StatusForbidden, "BUILTIN_PROTECTED", "系统内置箱型不可删除", nil)
		return
	}
	if errors.Is(err, repository.ErrNotFound) {
		writeError(w, r, http.StatusNotFound, "NOT_FOUND", "箱型不存在", nil)
		return
	}
	if err != nil {
		writeError(w, r, http.StatusConflict, "DB_ERROR", err.Error(), nil)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func validateContainerInput(c model.ContainerType) []fieldError {
	var errs []fieldError
	if strings.TrimSpace(c.Name) == "" {
		errs = append(errs, fieldError{Field: "name", Reason: "名称不能为空"})
	}
	if c.LengthMm <= 0 || c.WidthMm <= 0 || c.HeightMm <= 0 {
		errs = append(errs, fieldError{Field: "dimensions", Reason: "长宽高必须大于 0"})
	}
	if c.DoorWidthMm <= 0 || c.DoorWidthMm > c.WidthMm {
		errs = append(errs, fieldError{Field: "doorWidthMm", Reason: "门口宽度必须大于 0 且不超过箱体内宽"})
	}
	if c.DoorHeightMm <= 0 || c.DoorHeightMm > c.HeightMm {
		errs = append(errs, fieldError{Field: "doorHeightMm", Reason: "门口高度必须大于 0 且不超过箱体内高"})
	}
	if c.MaxWeightKg <= 0 {
		errs = append(errs, fieldError{Field: "maxWeightKg", Reason: "最大载重必须大于 0"})
	}
	if lm := strings.TrimSpace(c.LoadingMode); lm != "" && !strings.EqualFold(lm, "DOOR") {
		errs = append(errs, fieldError{Field: "loadingMode", Reason: "仅支持 DOOR 装载方式"})
	}
	return errs
}

// ==================== 货物模板 ====================

func (s *Server) handleListTemplates(w http.ResponseWriter, r *http.Request) {
	list, err := s.Store.ListCargoTemplates()
	if err != nil {
		writeError(w, r, http.StatusInternalServerError, "DB_ERROR", err.Error(), nil)
		return
	}
	writeJSON(w, http.StatusOK, list)
}

func (s *Server) handleCreateTemplate(w http.ResponseWriter, r *http.Request) {
	var t model.CargoTemplate
	if err := json.NewDecoder(r.Body).Decode(&t); err != nil {
		writeError(w, r, http.StatusBadRequest, "INVALID_JSON", "请求体解析失败", nil)
		return
	}
	created, err := s.Store.CreateCargoTemplate(t)
	if err != nil {
		writeError(w, r, http.StatusConflict, "DB_ERROR", err.Error(), nil)
		return
	}
	writeJSON(w, http.StatusCreated, created)
}

func (s *Server) handleUpdateTemplate(w http.ResponseWriter, r *http.Request) {
	id, err := parseIDParam(r, "id")
	if err != nil {
		writeError(w, r, http.StatusBadRequest, "INVALID_ID", "无效的模板 ID", nil)
		return
	}
	var t model.CargoTemplate
	if err := json.NewDecoder(r.Body).Decode(&t); err != nil {
		writeError(w, r, http.StatusBadRequest, "INVALID_JSON", "请求体解析失败", nil)
		return
	}
	updated, err := s.Store.UpdateCargoTemplate(id, t)
	if errors.Is(err, repository.ErrNotFound) {
		writeError(w, r, http.StatusNotFound, "NOT_FOUND", "模板不存在", nil)
		return
	}
	if err != nil {
		writeError(w, r, http.StatusConflict, "DB_ERROR", err.Error(), nil)
		return
	}
	writeJSON(w, http.StatusOK, updated)
}

func (s *Server) handleDeleteTemplate(w http.ResponseWriter, r *http.Request) {
	id, err := parseIDParam(r, "id")
	if err != nil {
		writeError(w, r, http.StatusBadRequest, "INVALID_ID", "无效的模板 ID", nil)
		return
	}
	if err := s.Store.DeleteCargoTemplate(id); errors.Is(err, repository.ErrNotFound) {
		writeError(w, r, http.StatusNotFound, "NOT_FOUND", "模板不存在", nil)
		return
	} else if err != nil {
		writeError(w, r, http.StatusInternalServerError, "DB_ERROR", err.Error(), nil)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// ==================== 规则与系统配置 ====================

func (s *Server) handleGetRules(w http.ResponseWriter, r *http.Request) {
	rs, err := s.Store.GetDefaultRuleSet()
	if err != nil {
		writeError(w, r, http.StatusInternalServerError, "DB_ERROR", err.Error(), nil)
		return
	}
	writeJSON(w, http.StatusOK, rs)
}

func (s *Server) handleUpdateRules(w http.ResponseWriter, r *http.Request) {
	var cfg model.RuleConfig
	if err := json.NewDecoder(r.Body).Decode(&cfg); err != nil {
		writeError(w, r, http.StatusBadRequest, "INVALID_JSON", "规则配置解析失败", nil)
		return
	}
	if cfg.MinSupportRatio <= 0 || cfg.MinSupportRatio > 1 {
		writeError(w, r, http.StatusBadRequest, "VALIDATION_ERROR", "最小支撑率必须在 (0, 1] 范围内", nil)
		return
	}
	updated, err := s.Store.UpdateDefaultRules(cfg)
	if err != nil {
		writeError(w, r, http.StatusInternalServerError, "DB_ERROR", err.Error(), nil)
		return
	}
	s.Store.AddAuditLog("UPDATE_RULES", "rule_set", fmt.Sprintf("%d", updated.ID), nil)
	writeJSON(w, http.StatusOK, updated)
}

func (s *Server) handleGetSettings(w http.ResponseWriter, r *http.Request) {
	settings, err := s.Store.GetAppSettings()
	if err != nil {
		writeError(w, r, http.StatusInternalServerError, "DB_ERROR", err.Error(), nil)
		return
	}
	writeJSON(w, http.StatusOK, settings)
}

func (s *Server) handleUpdateSettings(w http.ResponseWriter, r *http.Request) {
	var kv map[string]any
	if err := json.NewDecoder(r.Body).Decode(&kv); err != nil {
		writeError(w, r, http.StatusBadRequest, "INVALID_JSON", "系统配置解析失败", nil)
		return
	}
	if err := s.Store.SaveAppSettings(kv); err != nil {
		writeError(w, r, http.StatusInternalServerError, "DB_ERROR", err.Error(), nil)
		return
	}
	writeJSON(w, http.StatusOK, kv)
}

// ==================== 订单管理 ====================

func (s *Server) handleListOrders(w http.ResponseWriter, r *http.Request) {
	orders, err := s.Store.ListOrders()
	if err != nil {
		writeError(w, r, http.StatusInternalServerError, "DB_ERROR", err.Error(), nil)
		return
	}
	writeJSON(w, http.StatusOK, orders)
}

func (s *Server) handleGetOrder(w http.ResponseWriter, r *http.Request) {
	id, err := parseIDParam(r, "id")
	if err != nil {
		writeError(w, r, http.StatusBadRequest, "INVALID_ID", "无效的订单 ID", nil)
		return
	}
	o, err := s.Store.GetOrder(id)
	if errors.Is(err, repository.ErrNotFound) {
		writeError(w, r, http.StatusNotFound, "NOT_FOUND", "订单不存在", nil)
		return
	}
	if err != nil {
		writeError(w, r, http.StatusInternalServerError, "DB_ERROR", err.Error(), nil)
		return
	}
	writeJSON(w, http.StatusOK, o)
}

func (s *Server) handleCreateOrder(w http.ResponseWriter, r *http.Request) {
	var o model.Order
	if err := json.NewDecoder(r.Body).Decode(&o); err != nil {
		writeError(w, r, http.StatusBadRequest, "INVALID_JSON", "订单 JSON 解析失败", nil)
		return
	}
	if errs := validateOrderInput(o); len(errs) > 0 {
		writeError(w, r, http.StatusBadRequest, "VALIDATION_ERROR", "订单参数校验失败", errs)
		return
	}
	created, err := s.Store.CreateOrder(o)
	if err != nil {
		writeError(w, r, http.StatusBadRequest, "DB_ERROR", err.Error(), nil)
		return
	}
	writeJSON(w, http.StatusCreated, created)
}

func (s *Server) handleUpdateOrder(w http.ResponseWriter, r *http.Request) {
	id, err := parseIDParam(r, "id")
	if err != nil {
		writeError(w, r, http.StatusBadRequest, "INVALID_ID", "无效的订单 ID", nil)
		return
	}
	var req struct {
		model.Order
		OrderRevision int `json:"orderRevision"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeError(w, r, http.StatusBadRequest, "INVALID_JSON", "订单 JSON 解析失败", nil)
		return
	}
	if req.OrderRevision > 0 {
		req.Order.Revision = req.OrderRevision
	}
	if errs := validateOrderInput(req.Order); len(errs) > 0 {
		writeError(w, r, http.StatusBadRequest, "VALIDATION_ERROR", "订单参数校验失败", errs)
		return
	}
	updated, err := s.Store.UpdateOrder(id, req.Order)
	if errors.Is(err, repository.ErrNotFound) {
		writeError(w, r, http.StatusNotFound, "NOT_FOUND", "订单不存在", nil)
		return
	}
	var revErr *repository.OrderRevisionConflictError
	if errors.As(err, &revErr) {
		writeError(w, r, http.StatusConflict, "ORDER_REVISION_CONFLICT", "订单已被修改，请刷新后重试", []fieldError{
			{Field: "orderRevision", Reason: fmt.Sprintf("提交版本为 %d，当前版本为 %d", revErr.Expected, revErr.Current)},
		})
		return
	}
	if err != nil {
		writeError(w, r, http.StatusBadRequest, "DB_ERROR", err.Error(), nil)
		return
	}
	writeJSON(w, http.StatusOK, updated)
}

func (s *Server) handleDuplicateOrder(w http.ResponseWriter, r *http.Request) {
	id, err := parseIDParam(r, "id")
	if err != nil {
		writeError(w, r, http.StatusBadRequest, "INVALID_ID", "无效的订单 ID", nil)
		return
	}
	dup, err := s.Store.DuplicateOrder(id)
	if errors.Is(err, repository.ErrNotFound) {
		writeError(w, r, http.StatusNotFound, "NOT_FOUND", "订单不存在", nil)
		return
	}
	if err != nil {
		writeError(w, r, http.StatusInternalServerError, "DB_ERROR", err.Error(), nil)
		return
	}
	writeJSON(w, http.StatusCreated, dup)
}

func (s *Server) handleDeleteOrder(w http.ResponseWriter, r *http.Request) {
	id, err := parseIDParam(r, "id")
	if err != nil {
		writeError(w, r, http.StatusBadRequest, "INVALID_ID", "无效的订单 ID", nil)
		return
	}
	if err := s.Store.DeleteOrder(id); errors.Is(err, repository.ErrNotFound) {
		writeError(w, r, http.StatusNotFound, "NOT_FOUND", "订单不存在", nil)
		return
	} else if err != nil {
		writeError(w, r, http.StatusInternalServerError, "DB_ERROR", err.Error(), nil)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) handlePrecheckOrder(w http.ResponseWriter, r *http.Request) {
	id, err := parseIDParam(r, "id")
	if err != nil {
		writeError(w, r, http.StatusBadRequest, "INVALID_ID", "无效的订单 ID", nil)
		return
	}
	res, err := s.Service.PrecheckOrder(id)
	if errors.Is(err, repository.ErrNotFound) {
		writeError(w, r, http.StatusNotFound, "NOT_FOUND", "订单不存在", nil)
		return
	}
	if err != nil {
		writeError(w, r, http.StatusInternalServerError, "PRECHECK_ERROR", err.Error(), nil)
		return
	}
	writeJSON(w, http.StatusOK, res)
}

func validateOrderInput(o model.Order) []fieldError {
	var errs []fieldError
	if strings.TrimSpace(o.Name) == "" {
		errs = append(errs, fieldError{Field: "name", Reason: "订单名称不能为空"})
	}
	if o.ContainerTypeID <= 0 {
		errs = append(errs, fieldError{Field: "containerTypeId", Reason: "必须选择集装箱类型"})
	}
	seenCode := map[string]bool{}
	for idx, it := range o.Items {
		if strings.TrimSpace(it.Code) == "" {
			errs = append(errs, fieldError{Field: fmt.Sprintf("items[%d].code", idx), Reason: "货物编码不能为空"})
		} else if seenCode[it.Code] {
			errs = append(errs, fieldError{Field: fmt.Sprintf("items[%d].code", idx), Reason: "同一订单内货物编码不能重复"})
		}
		seenCode[it.Code] = true
		if it.LengthMm <= 0 || it.WidthMm <= 0 || it.HeightMm <= 0 {
			errs = append(errs, fieldError{Field: fmt.Sprintf("items[%d].dimensions", idx), Reason: "货物长宽高必须大于 0"})
		}
		if it.Quantity <= 0 {
			errs = append(errs, fieldError{Field: fmt.Sprintf("items[%d].quantity", idx), Reason: "数量必须大于 0"})
		}
		if it.LevelTag != "" && !model.IsValidLevelTag(it.LevelTag) {
			errs = append(errs, fieldError{Field: fmt.Sprintf("items[%d].levelTag", idx), Reason: "层级标签必须为 ANY/TOP/BOTTOM"})
		}
		for _, ori := range it.Orientations {
			if !model.IsValidOrientation(ori) {
				errs = append(errs, fieldError{Field: fmt.Sprintf("items[%d].orientations", idx), Reason: fmt.Sprintf("非法朝向编码: %s", ori)})
			}
		}
	}
	return errs
}

// ==================== 求解任务与 SSE ====================

func (s *Server) handleSubmitSolve(w http.ResponseWriter, r *http.Request) {
	id, err := parseIDParam(r, "id")
	if err != nil {
		writeError(w, r, http.StatusBadRequest, "INVALID_ID", "无效的订单 ID", nil)
		return
	}
	order, err := s.Store.GetOrder(id)
	if errors.Is(err, repository.ErrNotFound) {
		writeError(w, r, http.StatusNotFound, "NOT_FOUND", "订单不存在", nil)
		return
	}
	if err != nil {
		writeError(w, r, http.StatusInternalServerError, "DB_ERROR", err.Error(), nil)
		return
	}
	if len(order.Items) == 0 {
		writeError(w, r, http.StatusBadRequest, "EMPTY_ORDER", "订单没有任何货物明细", nil)
		return
	}
	container, err := s.Store.GetContainer(order.ContainerTypeID)
	if err != nil {
		writeError(w, r, http.StatusBadRequest, "INVALID_CONTAINER", "订单关联箱型不存在", nil)
		return
	}
	if isUnsupportedLoadingMode(container.LoadingMode) {
		writeError(w, r, http.StatusUnprocessableEntity, "UNSUPPORTED_FEATURE", "当前版本暂不支持顶部吊入(TOP)装载方式", []fieldError{
			{Field: "loadingMode", Reason: "P0 阶段仅支持 DOOR 装载方式"},
		})
		return
	}
	rs, err := s.Store.GetDefaultRuleSet()
	if err != nil {
		writeError(w, r, http.StatusInternalServerError, "DB_ERROR", err.Error(), nil)
		return
	}

	params := model.SolveParams{
		BlockBuild: s.Cfg.Solver.BlockBuild,
	}
	if err := json.NewDecoder(r.Body).Decode(&params); err != nil && !errors.Is(err, io.EOF) {
		writeError(w, r, http.StatusBadRequest, "INVALID_JSON", "求解参数 JSON 解析失败", nil)
		return
	}
	if params.OrderRevision > 0 && params.OrderRevision != order.Revision {
		writeError(w, r, http.StatusConflict, "ORDER_REVISION_CONFLICT", "订单已被修改，请刷新后重试", []fieldError{
			{Field: "orderRevision", Reason: fmt.Sprintf("提交版本为 %d，当前版本为 %d", params.OrderRevision, order.Revision)},
		})
		return
	}
	effObjective := params.Objective
	if effObjective == "" {
		effObjective = order.Objective
	}
	if strings.EqualFold(effObjective, "VALUE") {
		var missing []fieldError
		for idx, it := range order.Items {
			if it.Quantity > 0 && it.Value == nil && it.ValueMinor == nil {
				missing = append(missing, fieldError{
					Field:  fmt.Sprintf("items[%d].value", idx),
					Reason: fmt.Sprintf("货物 %s 缺少单件价值", it.Code),
				})
			}
		}
		if len(missing) > 0 {
			writeError(w, r, http.StatusUnprocessableEntity, "MISSING_ITEM_VALUE", "价值优先模式下所有货物必须填写价值", missing)
			return
		}
	}

	t, err := s.Tasks.Submit(order, container, rs.Config, params)
	if err != nil {
		writeError(w, r, http.StatusTooManyRequests, "SUBMIT_FAILED", err.Error(), nil)
		return
	}
	writeJSON(w, http.StatusAccepted, map[string]any{
		"taskId":        t.ID,
		"orderId":       t.OrderID,
		"orderRevision": t.OrderRevision,
		"status":        t.Status,
		"queuePosition": t.QueuePosition,
		"createdAt":     t.CreatedAt,
	})
}

func (s *Server) handleListTasks(w http.ResponseWriter, r *http.Request) {
	var orderID int64
	if q := r.URL.Query().Get("orderId"); q != "" {
		orderID, _ = strconv.ParseInt(q, 10, 64)
	}
	list, err := s.Store.ListSolveTasks(orderID, 50)
	if err != nil {
		writeError(w, r, http.StatusInternalServerError, "DB_ERROR", err.Error(), nil)
		return
	}
	writeJSON(w, http.StatusOK, list)
}

func (s *Server) handleGetTask(w http.ResponseWriter, r *http.Request) {
	id, err := parseIDParam(r, "id")
	if err != nil {
		writeError(w, r, http.StatusBadRequest, "INVALID_ID", "无效的任务 ID", nil)
		return
	}
	t, err := s.Store.GetSolveTask(id)
	if errors.Is(err, repository.ErrNotFound) {
		writeError(w, r, http.StatusNotFound, "NOT_FOUND", "任务不存在", nil)
		return
	}
	if err != nil {
		writeError(w, r, http.StatusInternalServerError, "DB_ERROR", err.Error(), nil)
		return
	}
	writeJSON(w, http.StatusOK, t)
}

func (s *Server) handleCancelTask(w http.ResponseWriter, r *http.Request) {
	id, err := parseIDParam(r, "id")
	if err != nil {
		writeError(w, r, http.StatusBadRequest, "INVALID_ID", "无效的任务 ID", nil)
		return
	}
	t, err := s.Tasks.Cancel(id)
	if errors.Is(err, repository.ErrNotFound) {
		writeError(w, r, http.StatusNotFound, "NOT_FOUND", "任务不存在", nil)
		return
	}
	if err != nil {
		writeError(w, r, http.StatusInternalServerError, "CANCEL_ERROR", err.Error(), nil)
		return
	}
	writeJSON(w, http.StatusOK, t)
}

func (s *Server) handleTaskEvents(w http.ResponseWriter, r *http.Request) {
	id, err := parseIDParam(r, "id")
	if err != nil {
		writeError(w, r, http.StatusBadRequest, "INVALID_ID", "无效的任务 ID", nil)
		return
	}

	flusher, ok := w.(http.Flusher)
	if !ok {
		writeError(w, r, http.StatusInternalServerError, "SSE_UNSUPPORTED", "当前连接不支持流式推送", nil)
		return
	}

	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("Connection", "keep-alive")
	w.Header().Set("X-Accel-Buffering", "no")

	ch, unsub, found := s.Tasks.Subscribe(id)
	if !found {
		// 任务可能已结束，直接从数据库返回终态事件
		t, err := s.Store.GetSolveTask(id)
		if err != nil {
			fmt.Fprintf(w, "event: failed\ndata: {\"taskId\":%d,\"errorMessage\":\"任务不存在\"}\n\n", id)
			flusher.Flush()
			return
		}
		evName := "done"
		if t.Status == "CANCELED" {
			evName = "canceled"
		} else if t.Status == "FAILED" {
			evName = "failed"
		}
		b, _ := json.Marshal(model.TaskProgress{
			TaskID: t.ID, Status: t.Status, SetID: t.ResultSetID,
			StopReason: t.StopReason, ErrorMessage: t.ErrorMessage,
			ElapsedMs: t.Progress.ElapsedMs, Generation: t.Progress.Generation,
			Evaluations: t.Progress.Evaluations, BestUtilization: t.Progress.BestUtilization,
			PlacedCount: t.Progress.PlacedCount, Containers: t.Progress.Containers,
		})
		fmt.Fprintf(w, "id: 1\nevent: %s\ndata: %s\n\n", evName, string(b))
		flusher.Flush()
		return
	}
	defer unsub()

	heartbeat := time.NewTicker(15 * time.Second)
	defer heartbeat.Stop()

	for {
		select {
		case <-r.Context().Done():
			return
		case <-heartbeat.C:
			fmt.Fprint(w, ": heartbeat\n\n")
			flusher.Flush()
		case ev, open := <-ch:
			if !open {
				return
			}
			fmt.Fprintf(w, "id: %d\nevent: %s\ndata: %s\n\n", ev.ID, ev.Event, ev.Data)
			flusher.Flush()
			if ev.Event == "done" || ev.Event == "canceled" || ev.Event == "failed" {
				return
			}
		}
	}
}

// ==================== 独立校验接口 ====================

func (s *Server) handleValidatePlan(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Container  model.ContainerType `json:"container"`
		Rules      model.RuleConfig    `json:"rules"`
		Items      []model.OrderItem   `json:"items"`
		Placements []model.Placement   `json:"placements"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeError(w, r, http.StatusBadRequest, "INVALID_JSON", "校验请求解析失败", nil)
		return
	}
	if isUnsupportedLoadingMode(req.Container.LoadingMode) {
		writeError(w, r, http.StatusUnprocessableEntity, "UNSUPPORTED_FEATURE", "当前版本暂不支持顶部吊入(TOP)装载方式", []fieldError{
			{Field: "container.loadingMode", Reason: "P0 阶段仅支持 DOOR 装载方式"},
		})
		return
	}
	rep := validator.ValidatePlan(req.Container, req.Rules, req.Placements, req.Items)
	writeJSON(w, http.StatusOK, rep)
}

func (s *Server) handleValidatePlacement(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Container model.ContainerType `json:"container"`
		Rules     model.RuleConfig    `json:"rules"`
		Existing  []model.Placement   `json:"existing"`
		Candidate model.Placement     `json:"candidate"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeError(w, r, http.StatusBadRequest, "INVALID_JSON", "候选校验请求解析失败", nil)
		return
	}
	if isUnsupportedLoadingMode(req.Container.LoadingMode) {
		writeError(w, r, http.StatusUnprocessableEntity, "UNSUPPORTED_FEATURE", "当前版本暂不支持顶部吊入(TOP)装载方式", []fieldError{
			{Field: "container.loadingMode", Reason: "P0 阶段仅支持 DOOR 装载方式"},
		})
		return
	}
	all := append(append([]model.Placement(nil), req.Existing...), req.Candidate)
	rep := validator.ValidatePlan(req.Container, req.Rules, all, nil)
	writeJSON(w, http.StatusOK, rep)
}

// ==================== 方案组与单箱方案 ====================

func (s *Server) handleListSolutions(w http.ResponseWriter, r *http.Request) {
	id, err := parseIDParam(r, "id")
	if err != nil {
		writeError(w, r, http.StatusBadRequest, "INVALID_ID", "无效的订单 ID", nil)
		return
	}
	list, err := s.Store.ListSolutionSets(id)
	if err != nil {
		writeError(w, r, http.StatusInternalServerError, "DB_ERROR", err.Error(), nil)
		return
	}
	writeJSON(w, http.StatusOK, list)
}

func (s *Server) handleGetSolution(w http.ResponseWriter, r *http.Request) {
	id, err := parseIDParam(r, "id")
	if err != nil {
		writeError(w, r, http.StatusBadRequest, "INVALID_ID", "无效的方案组 ID", nil)
		return
	}
	ss, err := s.Store.GetSolutionSet(id)
	if errors.Is(err, repository.ErrNotFound) {
		writeError(w, r, http.StatusNotFound, "NOT_FOUND", "方案组不存在", nil)
		return
	}
	if err != nil {
		writeError(w, r, http.StatusInternalServerError, "DB_ERROR", err.Error(), nil)
		return
	}
	writeJSON(w, http.StatusOK, ss)
}

func (s *Server) handleDeleteSolution(w http.ResponseWriter, r *http.Request) {
	id, err := parseIDParam(r, "id")
	if err != nil {
		writeError(w, r, http.StatusBadRequest, "INVALID_ID", "无效的方案组 ID", nil)
		return
	}
	err = s.Store.DeleteSolutionSet(id)
	if errors.Is(err, repository.ErrNotFound) {
		writeError(w, r, http.StatusNotFound, "NOT_FOUND", "方案组不存在", nil)
		return
	}
	if errors.Is(err, repository.ErrAdoptedProtected) {
		writeError(w, r, http.StatusConflict, "ADOPTED_SOLUTION_PROTECTED", "已采用方案禁止直接删除，请先取消采用", nil)
		return
	}
	if err != nil {
		writeError(w, r, http.StatusInternalServerError, "DB_ERROR", err.Error(), nil)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) handleAdoptSolution(w http.ResponseWriter, r *http.Request) {
	orderID, err := parseIDParam(r, "id")
	if err != nil {
		writeError(w, r, http.StatusBadRequest, "INVALID_ID", "无效的订单 ID", nil)
		return
	}
	setID, err := parseIDParam(r, "setId")
	if err != nil {
		writeError(w, r, http.StatusBadRequest, "INVALID_ID", "无效的方案组 ID", nil)
		return
	}
	if err := s.Store.AdoptSolution(orderID, setID); err != nil {
		writeError(w, r, http.StatusBadRequest, "ADOPT_FAILED", err.Error(), nil)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"orderId": orderID, "adoptedSetId": setID})
}

func (s *Server) handleCancelAdoption(w http.ResponseWriter, r *http.Request) {
	orderID, err := parseIDParam(r, "id")
	if err != nil {
		writeError(w, r, http.StatusBadRequest, "INVALID_ID", "无效的订单 ID", nil)
		return
	}
	if err := s.Store.CancelAdoption(orderID); err != nil {
		writeError(w, r, http.StatusInternalServerError, "DB_ERROR", err.Error(), nil)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) handleRevalidateSolution(w http.ResponseWriter, r *http.Request) {
	id, err := parseIDParam(r, "id")
	if err != nil {
		writeError(w, r, http.StatusBadRequest, "INVALID_ID", "无效的方案组 ID", nil)
		return
	}
	rep, err := s.Service.RevalidateSolution(id)
	if errors.Is(err, repository.ErrNotFound) {
		writeError(w, r, http.StatusNotFound, "NOT_FOUND", "方案组不存在", nil)
		return
	}
	if err != nil {
		writeError(w, r, http.StatusInternalServerError, "VALIDATE_ERROR", err.Error(), nil)
		return
	}
	writeJSON(w, http.StatusOK, rep)
}

func (s *Server) handleImportSolution(w http.ResponseWriter, r *http.Request) {
	orderID, err := parseIDParam(r, "id")
	if err != nil {
		writeError(w, r, http.StatusBadRequest, "INVALID_ID", "无效的订单 ID", nil)
		return
	}
	var req struct {
		Name     string               `json:"name"`
		Plans    []model.Plan         `json:"plans"`
		Unplaced []model.UnplacedItem `json:"unplaced"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeError(w, r, http.StatusBadRequest, "INVALID_JSON", "导入方案 JSON 解析失败", nil)
		return
	}
	saved, rep, err := s.Service.ImportSolution(orderID, req.Name, req.Plans, req.Unplaced)
	if err != nil {
		writeError(w, r, http.StatusBadRequest, "IMPORT_FAILED", err.Error(), nil)
		return
	}
	writeJSON(w, http.StatusCreated, map[string]any{"solution": saved, "report": rep})
}

func (s *Server) handleDeriveSolution(w http.ResponseWriter, r *http.Request) {
	id, err := parseIDParam(r, "id")
	if err != nil {
		writeError(w, r, http.StatusBadRequest, "INVALID_ID", "无效的方案组 ID", nil)
		return
	}
	var req struct {
		Name      string             `json:"name"`
		PlanEdits []service.PlanEdit `json:"planEdits"`
	}
	_ = json.NewDecoder(r.Body).Decode(&req)
	derived, err := s.Service.DeriveSolution(id, req.Name, req.PlanEdits)
	if errors.Is(err, repository.ErrNotFound) {
		writeError(w, r, http.StatusNotFound, "NOT_FOUND", "原方案组不存在", nil)
		return
	}
	if err != nil {
		writeError(w, r, http.StatusInternalServerError, "DERIVE_ERROR", err.Error(), nil)
		return
	}
	writeJSON(w, http.StatusCreated, derived)
}

func (s *Server) handleGetPlan(w http.ResponseWriter, r *http.Request) {
	id, err := parseIDParam(r, "id")
	if err != nil {
		writeError(w, r, http.StatusBadRequest, "INVALID_ID", "无效的单箱 ID", nil)
		return
	}
	pl, err := s.Store.GetPlan(id)
	if errors.Is(err, repository.ErrNotFound) {
		writeError(w, r, http.StatusNotFound, "NOT_FOUND", "单箱方案不存在", nil)
		return
	}
	if err != nil {
		writeError(w, r, http.StatusInternalServerError, "DB_ERROR", err.Error(), nil)
		return
	}
	writeJSON(w, http.StatusOK, pl)
}

func (s *Server) handleGetPlanPlacements(w http.ResponseWriter, r *http.Request) {
	id, err := parseIDParam(r, "id")
	if err != nil {
		writeError(w, r, http.StatusBadRequest, "INVALID_ID", "无效的单箱 ID", nil)
		return
	}
	list, err := s.Store.GetPlanPlacements(id)
	if err != nil {
		writeError(w, r, http.StatusInternalServerError, "DB_ERROR", err.Error(), nil)
		return
	}
	writeJSON(w, http.StatusOK, list)
}

func (s *Server) handleGetPlanSteps(w http.ResponseWriter, r *http.Request) {
	id, err := parseIDParam(r, "id")
	if err != nil {
		writeError(w, r, http.StatusBadRequest, "INVALID_ID", "无效的单箱 ID", nil)
		return
	}
	pl, err := s.Store.GetPlan(id)
	if errors.Is(err, repository.ErrNotFound) {
		writeError(w, r, http.StatusNotFound, "NOT_FOUND", "单箱方案不存在", nil)
		return
	}
	if err != nil {
		writeError(w, r, http.StatusInternalServerError, "DB_ERROR", err.Error(), nil)
		return
	}
	steps := validator.ComputeSteps(pl.Container, pl.Placements)
	writeJSON(w, http.StatusOK, steps)
}

// ==================== 导出、审计与热备份 ====================

func (s *Server) handleExportPlan(w http.ResponseWriter, r *http.Request) {
	id, err := parseIDParam(r, "id")
	if err != nil {
		writeError(w, r, http.StatusBadRequest, "INVALID_ID", "无效的单箱 ID", nil)
		return
	}
	pl, err := s.Store.GetPlan(id)
	if errors.Is(err, repository.ErrNotFound) {
		writeError(w, r, http.StatusNotFound, "NOT_FOUND", "单箱方案不存在", nil)
		return
	}
	if err != nil {
		writeError(w, r, http.StatusInternalServerError, "DB_ERROR", err.Error(), nil)
		return
	}
	format := strings.ToLower(r.URL.Query().Get("format"))
	if format == "csv" {
		w.Header().Set("Content-Type", "text/csv; charset=utf-8")
		w.Header().Set("Content-Disposition", fmt.Sprintf(`attachment; filename="plan-%d.csv"`, id))
		_, _ = w.Write([]byte{0xEF, 0xBB, 0xBF}) // UTF-8 BOM 方便 Excel 打开中文
		cw := csv.NewWriter(w)
		_ = cw.Write([]string{"序号seq", "步骤step", "唯一编号", "货物编码", "X(mm)", "Y(mm)", "Z(mm)", "长L(mm)", "宽W(mm)", "高H(mm)", "朝向", "重量(kg)", "层级", "优先级"})
		for _, p := range pl.Placements {
			wt := ""
			if p.WeightKg != nil {
				wt = fmt.Sprintf("%.2f", *p.WeightKg)
			}
			_ = cw.Write([]string{
				strconv.Itoa(p.Seq), strconv.Itoa(p.Step), p.ID, p.ItemCode,
				strconv.Itoa(p.X), strconv.Itoa(p.Y), strconv.Itoa(p.Z),
				strconv.Itoa(p.L), strconv.Itoa(p.W), strconv.Itoa(p.H),
				string(p.Orient), wt, string(p.LevelTag), string(p.Priority),
			})
		}
		cw.Flush()
		return
	}
	w.Header().Set("Content-Disposition", fmt.Sprintf(`attachment; filename="plan-%d.json"`, id))
	writeJSON(w, http.StatusOK, pl)
}

func (s *Server) handleExportSolution(w http.ResponseWriter, r *http.Request) {
	id, err := parseIDParam(r, "id")
	if err != nil {
		writeError(w, r, http.StatusBadRequest, "INVALID_ID", "无效的方案组 ID", nil)
		return
	}
	ss, err := s.Store.GetSolutionSet(id)
	if errors.Is(err, repository.ErrNotFound) {
		writeError(w, r, http.StatusNotFound, "NOT_FOUND", "方案组不存在", nil)
		return
	}
	if err != nil {
		writeError(w, r, http.StatusInternalServerError, "DB_ERROR", err.Error(), nil)
		return
	}
	for i := range ss.Plans {
		if full, err := s.Store.GetPlan(ss.Plans[i].ID); err == nil {
			ss.Plans[i] = *full
		}
	}
	w.Header().Set("Content-Disposition", fmt.Sprintf(`attachment; filename="solution-%d.json"`, id))
	writeJSON(w, http.StatusOK, ss)
}

func (s *Server) handleListAuditLogs(w http.ResponseWriter, r *http.Request) {
	logs, err := s.Store.ListAuditLogs(100)
	if err != nil {
		writeError(w, r, http.StatusInternalServerError, "DB_ERROR", err.Error(), nil)
		return
	}
	writeJSON(w, http.StatusOK, logs)
}

func (s *Server) handleCreateBackup(w http.ResponseWriter, r *http.Request) {
	rec, err := s.Store.VacuumBackup("MANUAL")
	if err != nil {
		writeError(w, r, http.StatusInternalServerError, "BACKUP_FAILED", err.Error(), nil)
		return
	}
	s.Store.AddAuditLog("CREATE_BACKUP", "backup", fmt.Sprintf("%d", rec.ID), map[string]any{"path": rec.FilePath, "integrityOk": rec.IntegrityOK})
	writeJSON(w, http.StatusCreated, rec)
}

func (s *Server) handleListBackups(w http.ResponseWriter, r *http.Request) {
	list, err := s.Store.ListBackupRecords(50)
	if err != nil {
		writeError(w, r, http.StatusInternalServerError, "DB_ERROR", err.Error(), nil)
		return
	}
	writeJSON(w, http.StatusOK, list)
}

func (s *Server) handleShutdown(w http.ResponseWriter, r *http.Request) {
	if s.OnShutdown == nil {
		writeError(w, r, http.StatusServiceUnavailable, "SHUTDOWN_UNAVAILABLE", "当前运行模式不支持页面远程关闭服务", nil)
		return
	}
	s.Store.AddAuditLog("SYSTEM_SHUTDOWN", "system", "server", map[string]any{
		"remoteAddr": r.RemoteAddr,
	})
	writeJSON(w, http.StatusOK, map[string]any{
		"status":  "shutting_down",
		"message": "服务正在安全关闭",
	})
	if flusher, ok := w.(http.Flusher); ok {
		flusher.Flush()
	}
	cb := s.OnShutdown
	go func() {
		time.Sleep(120 * time.Millisecond)
		cb()
	}()
}
