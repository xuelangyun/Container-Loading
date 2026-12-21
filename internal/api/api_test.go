package api

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"testing"
	"time"

	"container-packing/internal/config"
	"container-packing/internal/model"
	"container-packing/internal/repository"
	"container-packing/internal/service"
	"container-packing/internal/task"
)

func TestAPIEndToEndWorkflow(t *testing.T) {
	tmp := t.TempDir()
	cfg := config.Default()
	cfg.Database.Path = filepath.Join(tmp, "api_v2.db")
	cfg.Backup.Directory = filepath.Join(tmp, "backups")
	cfg.OpenUI = false

	store, err := repository.Open(cfg)
	if err != nil {
		t.Fatalf("open db: %v", err)
	}
	defer store.Close()

	mgr := task.NewManager(store, cfg.Solver)
	defer mgr.Shutdown()

	srv := &Server{Store: store, Service: service.NewPackingService(store), Tasks: mgr, Cfg: cfg}
	ts := httptest.NewServer(NewRouter(srv, nil))
	defer ts.Close()

	// 1. Health & Version
	resp, err := http.Get(ts.URL + "/api/v1/health")
	if err != nil || resp.StatusCode != 200 {
		t.Fatalf("health failed: status=%v err=%v", resp, err)
	}
	resp.Body.Close()

	// 2. List container-types (v2.0 route)
	resp, err = http.Get(ts.URL + "/api/v1/container-types")
	if err != nil || resp.StatusCode != 200 {
		t.Fatalf("container-types failed")
	}
	var cts []model.ContainerType
	_ = json.NewDecoder(resp.Body).Decode(&cts)
	resp.Body.Close()
	if len(cts) != 3 {
		t.Fatalf("expected 3 builtin containers, got %d", len(cts))
	}

	// 3. List seeded orders & precheck order 1
	resp, _ = http.Get(ts.URL + "/api/v1/orders")
	var orders []model.Order
	_ = json.NewDecoder(resp.Body).Decode(&orders)
	resp.Body.Close()
	if len(orders) != 8 {
		t.Fatalf("expected 8 seeded orders, got %d", len(orders))
	}
	orderID := orders[0].ID

	resp, err = http.Post(fmt.Sprintf("%s/api/v1/orders/%d/precheck", ts.URL, orderID), "application/json", nil)
	if err != nil || resp.StatusCode != 200 {
		t.Fatalf("precheck failed: %v", err)
	}
	resp.Body.Close()

	// 4. Submit solve task (EVALUATIONS deterministic mode)
	solveBody, _ := json.Marshal(map[string]any{
		"budgetMode":     "EVALUATIONS",
		"maxEvaluations": 10,
		"seed":           "20261220",
		"blockBuild":     true,
	})
	resp, err = http.Post(fmt.Sprintf("%s/api/v1/orders/%d/solve", ts.URL, orderID), "application/json", bytes.NewReader(solveBody))
	if err != nil || resp.StatusCode != http.StatusAccepted {
		t.Fatalf("submit solve failed: status=%d err=%v", resp.StatusCode, err)
	}
	var subResp struct {
		TaskID int64 `json:"taskId"`
	}
	_ = json.NewDecoder(resp.Body).Decode(&subResp)
	resp.Body.Close()

	// Poll task until finished
	var setID int64
	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		r, _ := http.Get(fmt.Sprintf("%s/api/v1/tasks/%d", ts.URL, subResp.TaskID))
		var tk model.SolveTask
		_ = json.NewDecoder(r.Body).Decode(&tk)
		r.Body.Close()
		if tk.Status == "SUCCEEDED" && tk.ResultSetID != nil {
			setID = *tk.ResultSetID
			break
		}
		if tk.Status == "FAILED" {
			t.Fatalf("solve task failed: %s", tk.ErrorMessage)
		}
		time.Sleep(50 * time.Millisecond)
	}
	if setID == 0 {
		t.Fatalf("solve task did not succeed in time")
	}

	// 5. Adopt solution & check solution detail
	resp, err = http.Get(fmt.Sprintf("%s/api/v1/solutions/%d", ts.URL, setID))
	if err != nil || resp.StatusCode != 200 {
		t.Fatalf("get solution failed: status=%v err=%v", resp, err)
	}
	var sol model.SolutionSet
	_ = json.NewDecoder(resp.Body).Decode(&sol)
	resp.Body.Close()
	if !sol.CanAdopt || sol.TotalPlaced == 0 || sol.TotalUtilization <= 0 {
		t.Fatalf("unexpected solution fields: canAdopt=%v placed=%d util=%v", sol.CanAdopt, sol.TotalPlaced, sol.TotalUtilization)
	}

	resp, err = http.Post(fmt.Sprintf("%s/api/v1/orders/%d/adopt/%d", ts.URL, orderID, setID), "application/json", nil)
	if err != nil || resp.StatusCode != 200 {
		t.Fatalf("adopt failed: status=%d err=%v", resp.StatusCode, err)
	}
	resp.Body.Close()

	// 5.5 Derive solution with 3D manual planEdits (must allow source='MANUAL' in SQLite)
	if len(sol.Plans) == 0 {
		t.Fatalf("expected at least 1 plan in solution")
	}
	resp, err = http.Get(fmt.Sprintf("%s/api/v1/plans/%d", ts.URL, sol.Plans[0].ID))
	if err != nil || resp.StatusCode != 200 {
		t.Fatalf("get plan failed: status=%v err=%v", resp, err)
	}
	var fullPlan model.Plan
	_ = json.NewDecoder(resp.Body).Decode(&fullPlan)
	resp.Body.Close()

	deriveBody, _ := json.Marshal(map[string]any{
		"name": "3D微调测试",
		"planEdits": []map[string]any{
			{
				"containerNo": fullPlan.ContainerNo,
				"placements":  fullPlan.Placements,
			},
		},
	})
	resp, err = http.Post(fmt.Sprintf("%s/api/v1/solutions/%d/derive", ts.URL, setID), "application/json", bytes.NewReader(deriveBody))
	if err != nil || resp.StatusCode != http.StatusCreated {
		t.Fatalf("derive manual solution failed: status=%v err=%v", resp.StatusCode, err)
	}
	var derived model.SolutionSet
	_ = json.NewDecoder(resp.Body).Decode(&derived)
	resp.Body.Close()
	if derived.Source != "MANUAL" || derived.ParentSetID == nil || *derived.ParentSetID != setID {
		t.Fatalf("unexpected derived solution: source=%s parent=%v", derived.Source, derived.ParentSetID)
	}

	// 6. Adopted solution must be protected from direct deletion (409 ADOPTED_SOLUTION_PROTECTED)
	delReq, _ := http.NewRequest(http.MethodDelete, fmt.Sprintf("%s/api/v1/solutions/%d", ts.URL, setID), nil)
	resp, err = http.DefaultClient.Do(delReq)
	if err != nil || resp.StatusCode != http.StatusConflict {
		t.Fatalf("expected 409 deleting adopted solution, got status=%v err=%v", resp.StatusCode, err)
	}
	var errEnv errorEnvelope
	_ = json.NewDecoder(resp.Body).Decode(&errEnv)
	resp.Body.Close()
	if errEnv.Code != "ADOPTED_SOLUTION_PROTECTED" {
		t.Fatalf("expected ADOPTED_SOLUTION_PROTECTED, got %s", errEnv.Code)
	}

	// 7. Order revision conflict on PUT /orders/{id} and POST /orders/{id}/solve (409 ORDER_REVISION_CONFLICT)
	staleUpdateBody, _ := json.Marshal(map[string]any{
		"name":            orders[0].Name,
		"containerTypeId": orders[0].ContainerTypeID,
		"orderRevision":   orders[0].Revision + 99,
	})
	putReq, _ := http.NewRequest(http.MethodPut, fmt.Sprintf("%s/api/v1/orders/%d", ts.URL, orderID), bytes.NewReader(staleUpdateBody))
	putReq.Header.Set("Content-Type", "application/json")
	resp, err = http.DefaultClient.Do(putReq)
	if err != nil || resp.StatusCode != http.StatusConflict {
		t.Fatalf("expected 409 on stale order update, got status=%v err=%v", resp.StatusCode, err)
	}
	errEnv = errorEnvelope{}
	_ = json.NewDecoder(resp.Body).Decode(&errEnv)
	resp.Body.Close()
	if errEnv.Code != "ORDER_REVISION_CONFLICT" {
		t.Fatalf("expected ORDER_REVISION_CONFLICT on update, got %s", errEnv.Code)
	}

	staleSolveBody, _ := json.Marshal(map[string]any{
		"orderRevision": orders[0].Revision + 99,
	})
	resp, err = http.Post(fmt.Sprintf("%s/api/v1/orders/%d/solve", ts.URL, orderID), "application/json", bytes.NewReader(staleSolveBody))
	if err != nil || resp.StatusCode != http.StatusConflict {
		t.Fatalf("expected 409 on stale solve, got status=%v err=%v", resp.StatusCode, err)
	}
	errEnv = errorEnvelope{}
	_ = json.NewDecoder(resp.Body).Decode(&errEnv)
	resp.Body.Close()
	if errEnv.Code != "ORDER_REVISION_CONFLICT" {
		t.Fatalf("expected ORDER_REVISION_CONFLICT on solve, got %s", errEnv.Code)
	}

	// 8. Reject loadingMode=TOP (422 UNSUPPORTED_FEATURE) and VALUE without item value (422 MISSING_ITEM_VALUE)
	topCtBody, _ := json.Marshal(map[string]any{
		"name": "OPEN-TOP", "lengthMm": 5898, "widthMm": 2352, "heightMm": 2393,
		"doorWidthMm": 2340, "doorHeightMm": 2280, "maxWeightKg": 28000, "loadingMode": "TOP",
	})
	resp, err = http.Post(ts.URL+"/api/v1/container-types", "application/json", bytes.NewReader(topCtBody))
	if err != nil || resp.StatusCode != http.StatusUnprocessableEntity {
		t.Fatalf("expected 422 for loadingMode=TOP, got status=%v err=%v", resp.StatusCode, err)
	}
	errEnv = errorEnvelope{}
	_ = json.NewDecoder(resp.Body).Decode(&errEnv)
	resp.Body.Close()
	if errEnv.Code != "UNSUPPORTED_FEATURE" {
		t.Fatalf("expected UNSUPPORTED_FEATURE, got %s", errEnv.Code)
	}

	noValOrderBody, _ := json.Marshal(map[string]any{
		"name":            "无价值订单",
		"containerTypeId": cts[0].ID,
		"mode":            "SINGLE",
		"objective":       "VOLUME",
		"items": []map[string]any{
			{"code": "NV1", "name": "无价值件", "lengthMm": 500, "widthMm": 500, "heightMm": 500, "quantity": 1, "levelTag": "ANY", "orientations": []string{"xyz"}, "priority": "NORMAL"},
		},
	})
	resp, err = http.Post(ts.URL+"/api/v1/orders", "application/json", bytes.NewReader(noValOrderBody))
	if err != nil || resp.StatusCode != http.StatusCreated {
		t.Fatalf("create no-value order failed: status=%v err=%v", resp.StatusCode, err)
	}
	var nvOrder model.Order
	_ = json.NewDecoder(resp.Body).Decode(&nvOrder)
	resp.Body.Close()

	valSolveBody, _ := json.Marshal(map[string]any{
		"orderRevision": nvOrder.Revision,
		"objective":     "VALUE",
	})
	resp, err = http.Post(fmt.Sprintf("%s/api/v1/orders/%d/solve", ts.URL, nvOrder.ID), "application/json", bytes.NewReader(valSolveBody))
	if err != nil || resp.StatusCode != http.StatusUnprocessableEntity {
		t.Fatalf("expected 422 for VALUE missing item value, got status=%v err=%v", resp.StatusCode, err)
	}
	errEnv = errorEnvelope{}
	_ = json.NewDecoder(resp.Body).Decode(&errEnv)
	resp.Body.Close()
	if errEnv.Code != "MISSING_ITEM_VALUE" {
		t.Fatalf("expected MISSING_ITEM_VALUE, got %s", errEnv.Code)
	}

	// 9. Unknown /api/ path must return JSON 404 (never HTML)
	resp, _ = http.Get(ts.URL + "/api/v1/non-existent")
	if resp.StatusCode != 404 {
		t.Fatalf("expected 404 for unknown API, got %d", resp.StatusCode)
	}
	resp.Body.Close()

	// 10. Safe shutdown endpoint: returns 503 when callback absent, 200 and invokes callback when wired
	resp, err = http.Post(ts.URL+"/api/v1/admin/shutdown", "application/json", nil)
	if err != nil || resp.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("expected 503 when OnShutdown is nil, got status=%v err=%v", resp.StatusCode, err)
	}
	resp.Body.Close()

	shutdownCalled := make(chan struct{}, 1)
	srv.OnShutdown = func() {
		select {
		case shutdownCalled <- struct{}{}:
		default:
		}
	}
	resp, err = http.Post(ts.URL+"/api/v1/admin/shutdown", "application/json", nil)
	if err != nil || resp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 on shutdown, got status=%v err=%v", resp.StatusCode, err)
	}
	resp.Body.Close()
	select {
	case <-shutdownCalled:
	case <-time.After(2 * time.Second):
		t.Fatalf("expected OnShutdown callback to be invoked")
	}
}
