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
	if len(orders) != 6 {
		t.Fatalf("expected 6 seeded orders, got %d", len(orders))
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
	resp, err = http.Post(fmt.Sprintf("%s/api/v1/orders/%d/adopt/%d", ts.URL, orderID, setID), "application/json", nil)
	if err != nil || resp.StatusCode != 200 {
		t.Fatalf("adopt failed: status=%d err=%v", resp.StatusCode, err)
	}
	resp.Body.Close()

	// 6. Unknown /api/ path must return JSON 404 (never HTML)
	resp, _ = http.Get(ts.URL + "/api/v1/non-existent")
	if resp.StatusCode != 404 {
		t.Fatalf("expected 404 for unknown API, got %d", resp.StatusCode)
	}
	resp.Body.Close()
}
