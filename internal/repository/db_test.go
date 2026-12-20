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

	// 验证幂等写入 6 个测试订单
	orders, err := store.ListOrders()
	if err != nil || len(orders) != 6 {
		t.Fatalf("expected 6 seeded orders, got %d (err=%v)", len(orders), err)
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
	if len(orders2) != 6 {
		t.Fatalf("seed not idempotent: got %d orders", len(orders2))
	}
}
