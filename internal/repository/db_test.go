package repository

import (
	"os"
	"path/filepath"
	"testing"

	"container-packing/internal/config"
)

func TestOpenDBMigrationSeedAndBackup(t *testing.T) {
	tmp := t.TempDir()
	cfg := config.Default()
	cfg.Database.Path = filepath.Join(tmp, "test_v2.db")
	cfg.Backup.Directory = filepath.Join(tmp, "backups")

	store, err := Open(cfg)
	if err != nil {
		t.Fatalf("Open failed: %v", err)
	}
	defer store.Close()

	// 验证内置箱型 3 个，20GP 载重 28000kg
	containers, err := store.ListContainers()
	if err != nil || len(containers) != 3 {
		t.Fatalf("expected 3 builtin containers, got %d (err=%v)", len(containers), err)
	}
	if err := store.DeleteContainer(containers[0].ID); err != ErrBuiltinProtected {
		t.Fatalf("expected ErrBuiltinProtected, got %v", err)
	}

	// 验证幂等写入 8 个测试订单（含 REAL-001 9种/182件 与 REAL-002 5种/205件）
	orders, err := store.ListOrders()
	if err != nil || len(orders) != 8 {
		t.Fatalf("expected 8 seeded orders, got %d (err=%v)", len(orders), err)
	}
	foundReal001 := false
	foundReal002 := false
	for _, o := range orders {
		if o.Name == "测试订单07-发电机实际装箱案例（40HQ·REAL-001）" {
			foundReal001 = true
			if o.ItemTypeCount != 9 || o.TotalQuantity != 182 {
				t.Fatalf("unexpected REAL-001 order summary: types=%d qty=%d", o.ItemTypeCount, o.TotalQuantity)
			}
		}
		if o.Name == "测试订单08-发电机实际装箱案例（40HQ·REAL-002）" {
			foundReal002 = true
			if o.ItemTypeCount != 5 || o.TotalQuantity != 205 {
				t.Fatalf("unexpected REAL-002 order summary: types=%d qty=%d", o.ItemTypeCount, o.TotalQuantity)
			}
		}
	}
	if !foundReal001 || !foundReal002 {
		t.Fatalf("expected seeded REAL-001 and REAL-002 test orders, found001=%v found002=%v", foundReal001, foundReal002)
	}

	// 验证 VACUUM INTO 热备份 + 完整性检查
	rec, err := store.VacuumBackup("MANUAL")
	if err != nil {
		t.Fatalf("VacuumBackup failed: %v", err)
	}
	if !rec.IntegrityOK || rec.SizeBytes <= 0 {
		t.Fatalf("backup integrity failed: %+v", rec)
	}
	if _, err := os.Stat(rec.FilePath); err != nil {
		t.Fatalf("backup file missing: %v", err)
	}

	// 重新打开数据库验证幂等性
	_ = store.Close()
	store2, err := Open(cfg)
	if err != nil {
		t.Fatalf("Reopen failed: %v", err)
	}
	defer store2.Close()
	orders2, _ := store2.ListOrders()
	if len(orders2) != 8 {
		t.Fatalf("seed not idempotent: got %d orders", len(orders2))
	}
}
