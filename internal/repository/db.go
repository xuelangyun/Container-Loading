package repository

import (
	"database/sql"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"container-packing/internal/config"
	"container-packing/internal/model"
	"container-packing/migrations"

	"github.com/pressly/goose/v3"
	_ "modernc.org/sqlite"
)

// Store 封装读写分离的 SQLite 连接池（§2.4）。
type Store struct {
	Writer *sql.DB
	Reader *sql.DB
	DBPath string
	Cfg    config.Config
}

func nowUTC() string {
	return time.Now().UTC().Format(time.RFC3339)
}

// Open 初始化 SQLite 数据库（Writer 单连接 WAL + Reader 只读连接池），执行 goose 迁移并幂等写入内置数据与测试订单。
func Open(cfg config.Config) (*Store, error) {
	dbPath := cfg.Database.Path
	isMemory := dbPath == ":memory:" || strings.HasPrefix(dbPath, "file::memory:")

	if !isMemory {
		dir := filepath.Dir(dbPath)
		if dir != "" && dir != "." {
			if err := os.MkdirAll(dir, 0o755); err != nil {
				return nil, fmt.Errorf("create db dir: %w", err)
			}
		}
	}

	busyMs := cfg.Database.BusyTimeoutMs
	if busyMs <= 0 {
		busyMs = 5000
	}

	var writerDSN, readerDSN string
	if isMemory {
		writerDSN = ":memory:"
	} else {
		slashPath := filepath.ToSlash(dbPath)
		writerDSN = fmt.Sprintf("file:%s?_pragma=busy_timeout(%d)&_pragma=journal_mode(WAL)&_pragma=foreign_keys(1)&_pragma=synchronous(NORMAL)&_txlock=immediate", slashPath, busyMs)
		readerDSN = fmt.Sprintf("file:%s?mode=ro&_pragma=busy_timeout(%d)&_pragma=foreign_keys(1)", slashPath, busyMs)
	}

	writer, err := sql.Open("sqlite", writerDSN)
	if err != nil {
		return nil, fmt.Errorf("open sqlite writer: %w", err)
	}
	writer.SetMaxOpenConns(1)
	writer.SetMaxIdleConns(1)

	if err := writer.Ping(); err != nil {
		_ = writer.Close()
		return nil, fmt.Errorf("ping sqlite writer: %w", err)
	}
	if isMemory {
		_, _ = writer.Exec("PRAGMA foreign_keys = ON;")
	}

	// 执行 goose 迁移
	goose.SetBaseFS(migrations.FS)
	goose.SetLogger(goose.NopLogger())
	if err := goose.SetDialect("sqlite3"); err != nil {
		_ = writer.Close()
		return nil, fmt.Errorf("goose dialect: %w", err)
	}
	if err := goose.Up(writer, "."); err != nil {
		_ = writer.Close()
		return nil, fmt.Errorf("goose up: %w", err)
	}

	var reader *sql.DB
	if isMemory {
		reader = writer
	} else {
		reader, err = sql.Open("sqlite", readerDSN)
		if err != nil {
			_ = writer.Close()
			return nil, fmt.Errorf("open sqlite reader: %w", err)
		}
		maxRead := cfg.Database.MaxReadConnections
		if maxRead <= 0 {
			maxRead = 8
		}
		reader.SetMaxOpenConns(maxRead)
		reader.SetMaxIdleConns(minInt(4, maxRead))
		if err := reader.Ping(); err != nil {
			_ = reader.Close()
			_ = writer.Close()
			return nil, fmt.Errorf("ping sqlite reader: %w", err)
		}
	}

	s := &Store{
		Writer: writer,
		Reader: reader,
		DBPath: dbPath,
		Cfg:    cfg,
	}
	if err := s.seedDefaults(); err != nil {
		_ = s.Close()
		return nil, fmt.Errorf("seed defaults: %w", err)
	}
	return s, nil
}

func (s *Store) Close() error {
	var err1, err2 error
	if s.Reader != nil && s.Reader != s.Writer {
		err1 = s.Reader.Close()
	}
	if s.Writer != nil {
		if s.DBPath != ":memory:" && !strings.HasPrefix(s.DBPath, "file::memory:") {
			// 安全退出前将 WAL 日志完整落盘并截断，避免残留未合并事务
			_, _ = s.Writer.Exec("PRAGMA wal_checkpoint(TRUNCATE);")
		}
		err2 = s.Writer.Close()
	}
	if err2 != nil {
		return err2
	}
	return err1
}

// VacuumBackup 使用 SQLite VACUUM INTO 执行热备份并校验备份文件完整性（§21.9）。
func (s *Store) VacuumBackup(triggerType string) (*model.BackupRecord, error) {
	if s.DBPath == ":memory:" || strings.HasPrefix(s.DBPath, "file::memory:") {
		return nil, fmt.Errorf("内存数据库不支持文件备份")
	}
	backupDir := s.Cfg.Backup.Directory
	if backupDir == "" {
		backupDir = "./backups"
	}
	if err := os.MkdirAll(backupDir, 0o755); err != nil {
		return nil, fmt.Errorf("create backup dir: %w", err)
	}
	filename := fmt.Sprintf("packing-backup-%s.db", time.Now().Format("20060102-150405.000"))
	targetPath := filepath.Join(backupDir, filename)
	absTarget, err := filepath.Abs(targetPath)
	if err != nil {
		return nil, err
	}
	absActive, _ := filepath.Abs(s.DBPath)
	if strings.EqualFold(absTarget, absActive) {
		return nil, fmt.Errorf("禁止覆盖当前活动数据库")
	}

	// 不在已有写事务中执行 VACUUM INTO
	escaped := strings.ReplaceAll(filepath.ToSlash(absTarget), "'", "''")
	if _, err := s.Writer.Exec(fmt.Sprintf("VACUUM INTO '%s'", escaped)); err != nil {
		return nil, fmt.Errorf("vacuum into: %w", err)
	}

	// 校验备份完整性
	integrityOK := false
	chkDB, err := sql.Open("sqlite", fmt.Sprintf("file:%s?mode=ro", filepath.ToSlash(absTarget)))
	if err == nil {
		var res string
		if err := chkDB.QueryRow("PRAGMA integrity_check;").Scan(&res); err == nil && strings.EqualFold(res, "ok") {
			integrityOK = true
		}
		_ = chkDB.Close()
	}

	var sizeBytes int64
	if fi, err := os.Stat(absTarget); err == nil {
		sizeBytes = fi.Size()
	}

	now := nowUTC()
	okInt := 0
	if integrityOK {
		okInt = 1
	}
	res, err := s.Writer.Exec(
		`INSERT INTO backup_records(file_path, size_bytes, integrity_ok, trigger_type, created_at) VALUES(?,?,?,?,?)`,
		absTarget, sizeBytes, okInt, triggerType, now,
	)
	if err != nil {
		return nil, err
	}
	id, _ := res.LastInsertId()

	// 按 keepCount 清理旧备份文件
	keep := s.Cfg.Backup.KeepCount
	if keep <= 0 {
		keep = 10
	}
	s.pruneOldBackups(backupDir, keep)

	return &model.BackupRecord{
		ID:          id,
		FilePath:    absTarget,
		SizeBytes:   sizeBytes,
		IntegrityOK: integrityOK,
		TriggerType: triggerType,
		CreatedAt:   now,
	}, nil
}

func (s *Store) pruneOldBackups(dir string, keep int) {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return
	}
	files := make([]os.DirEntry, 0)
	for _, e := range entries {
		if !e.IsDir() && strings.HasPrefix(e.Name(), "packing-backup-") && strings.HasSuffix(e.Name(), ".db") {
			files = append(files, e)
		}
	}
	if len(files) <= keep {
		return
	}
	sort.Slice(files, func(i, j int) bool { return files[i].Name() > files[j].Name() })
	for _, f := range files[keep:] {
		_ = os.Remove(filepath.Join(dir, f.Name()))
	}
}

func (s *Store) seedDefaults() error {
	now := nowUTC()

	// 1. 内置箱型（§6.2：20GP=28000kg, 40GP=26000kg, 40HQ=26000kg）
	builtins := []struct {
		name              string
		l, w, h, dw, dh   int
		maxWeightG        int64
	}{
		{"20GP", 5898, 2352, 2393, 2340, 2280, 28_000_000},
		{"40GP", 12032, 2352, 2393, 2340, 2280, 26_000_000},
		{"40HQ", 12032, 2352, 2698, 2340, 2585, 26_000_000},
	}
	for _, c := range builtins {
		_, err := s.Writer.Exec(`
			INSERT OR IGNORE INTO container_types
			(name, length_mm, width_mm, height_mm, door_width_mm, door_height_mm, max_weight_g, loading_mode, builtin, created_at, updated_at)
			VALUES (?, ?, ?, ?, ?, ?, ?, 'DOOR', 1, ?, ?)`,
			c.name, c.l, c.w, c.h, c.dw, c.dh, c.maxWeightG, now, now,
		)
		if err != nil {
			return err
		}
	}

	// 2. 默认规则集
	defRules := model.DefaultRuleConfig()
	rulesJSON, _ := json.Marshal(defRules)
	_, err := s.Writer.Exec(`
		INSERT OR IGNORE INTO rule_sets (name, version, is_default, config_json, created_at, updated_at)
		VALUES ('默认装箱规则 v2.0', 1, 1, ?, ?, ?)`,
		string(rulesJSON), now, now,
	)
	if err != nil {
		return err
	}

	// 3. 默认货物模板（幂等）
	templates := []struct {
		code, name        string
		l, w, h           int
		wtG, maxLoadG, vm *int64
		level, prio       string
		orients, group    string
	}{
		{"HVY-01", "重型机械木箱", 1200, 800, 700, i64(180000), i64(600000), i64(250000), "BOTTOM", "MUST", `["xyz","yxz"]`, "G-HEAVY"},
		{"STD-01", "标准出口纸箱", 600, 400, 400, i64(18000), i64(120000), i64(45000), "ANY", "NORMAL", `["xyz","xzy","yxz","yzx","zxy","zyx"]`, "G-STD"},
		{"FRG-01", "精密仪表易碎箱", 500, 400, 350, i64(8500), i64(0), i64(380000), "TOP", "MUST", `["xyz","yxz"]`, "G-FRAGILE"},
		{"PAL-01", "欧标托盘货", 1200, 800, 900, i64(320000), i64(800000), i64(180000), "BOTTOM", "NORMAL", `["xyz","yxz"]`, "G-PALLET"},
		{"LGT-01", "轻抛纺织包", 700, 500, 450, i64(6000), i64(25000), i64(32000), "ANY", "NORMAL", `["xyz","xzy","yxz","yzx","zxy","zyx"]`, "G-LIGHT"},
	}
	for _, t := range templates {
		_, err := s.Writer.Exec(`
			INSERT OR IGNORE INTO cargo_templates
			(code, name, length_mm, width_mm, height_mm, weight_g, max_load_g, value_minor, level_tag, priority, orientations_json, group_code, remark, created_at, updated_at)
			VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?, ?,?)`,
			t.code, t.name, t.l, t.w, t.h, t.wtG, t.maxLoadG, t.vm, t.level, t.prio, t.orients, t.group, "系统预置模板", now, now,
		)
		if err != nil {
			return err
		}
	}

	// 4. 幂等写入 6 种典型业务测试订单（仅当 orders 表为空时写入）
	var orderCnt int
	if err := s.Writer.QueryRow(`SELECT COUNT(*) FROM orders`).Scan(&orderCnt); err != nil {
		return err
	}

	c20, _ := s.containerIDByName("20GP")
	c40, _ := s.containerIDByName("40GP")
	c40hq, _ := s.containerIDByName("40HQ")

	type seedOrder struct {
		name          string
		containerID   int64
		mode          string
		objective     string
		maxContainers int
		remark        string
		items         []model.OrderItem
	}

	if orderCnt == 0 {
		seedOrders := []seedOrder{
			{
				name:          "测试订单01-标准混装（40HQ单箱·全层级约束）",
				containerID:   c40hq,
				mode:          "SINGLE",
				objective:     "VOLUME",
				maxContainers: 1,
				remark:        "覆盖 BOTTOM/ANY/TOP 三层级、MUST 必装与承压限制的标准 40HQ 混装订单",
				items: []model.OrderItem{
					{Code: "A", Name: "重型底箱", LengthMm: 1000, WidthMm: 800, HeightMm: 600, Quantity: 24, WeightG: i64(85000), MaxLoadG: i64(400000), ValueMinor: i64(120000), LevelTag: model.LevelBottom, Orientations: []model.Orientation{model.OrientXYZ, model.OrientYXZ}, Priority: model.PriorityMust, GroupCode: "G01", UnloadSeq: 1},
					{Code: "B", Name: "标准中箱", LengthMm: 600, WidthMm: 450, HeightMm: 450, Quantity: 80, WeightG: i64(16000), MaxLoadG: i64(100000), ValueMinor: i64(48000), LevelTag: model.LevelAny, Orientations: model.AllOrientations, Priority: model.PriorityNormal, GroupCode: "G02", UnloadSeq: 2},
					{Code: "C", Name: "易碎顶箱", LengthMm: 500, WidthMm: 400, HeightMm: 350, Quantity: 30, WeightG: i64(7500), MaxLoadG: i64(0), ValueMinor: i64(210000), LevelTag: model.LevelTop, Orientations: []model.Orientation{model.OrientXYZ, model.OrientYXZ}, Priority: model.PriorityNormal, GroupCode: "G03", UnloadSeq: 3},
				},
			},
			{
				name:          "测试订单02-多箱连装（40HQ多箱·跨箱连续编号）",
				containerID:   c40hq,
				mode:          "MULTI",
				objective:     "VOLUME",
				maxContainers: 3,
				remark:        "大批量多 SKU 订单，验证 MULTI 多箱分配、跨箱连续 itemNo 与末箱回填",
				items: []model.OrderItem{
					{Code: "M1", Name: "工业设备底座", LengthMm: 1200, WidthMm: 1000, HeightMm: 800, Quantity: 36, WeightG: i64(150000), MaxLoadG: i64(500000), ValueMinor: i64(450000), LevelTag: model.LevelBottom, Orientations: []model.Orientation{model.OrientXYZ, model.OrientYXZ}, Priority: model.PriorityMust, GroupCode: "EQP", UnloadSeq: 1},
					{Code: "M2", Name: "配套组件箱", LengthMm: 800, WidthMm: 600, HeightMm: 500, Quantity: 120, WeightG: i64(28000), MaxLoadG: i64(160000), ValueMinor: i64(85000), LevelTag: model.LevelAny, Orientations: []model.Orientation{model.OrientXYZ, model.OrientYXZ}, Priority: model.PriorityNormal, GroupCode: "CMP", UnloadSeq: 2},
					{Code: "M3", Name: "精密传感器箱", LengthMm: 600, WidthMm: 400, HeightMm: 400, Quantity: 40, WeightG: i64(9000), MaxLoadG: i64(0), ValueMinor: i64(320000), LevelTag: model.LevelTop, Orientations: []model.Orientation{model.OrientXYZ}, Priority: model.PriorityMust, GroupCode: "SEN", UnloadSeq: 3},
				},
			},
			{
				name:          "测试订单03-重货限重边界（20GP·E11硬载重约束）",
				containerID:   c20,
				mode:          "SINGLE",
				objective:     "VOLUME",
				maxContainers: 1,
				remark:        "高密度金属铸件，总重量超过 20GP 28吨上限，验证 E11 硬载重拦截",
				items: []model.OrderItem{
					{Code: "STL-A", Name: "铸铁件A", LengthMm: 900, WidthMm: 700, HeightMm: 600, Quantity: 35, WeightG: i64(950000), MaxLoadG: i64(2500000), ValueMinor: i64(560000), LevelTag: model.LevelBottom, Orientations: []model.Orientation{model.OrientXYZ, model.OrientYXZ}, Priority: model.PriorityMust, GroupCode: "METAL", UnloadSeq: 1},
					{Code: "STL-B", Name: "紧固件箱", LengthMm: 500, WidthMm: 400, HeightMm: 350, Quantity: 40, WeightG: i64(45000), MaxLoadG: i64(200000), ValueMinor: i64(68000), LevelTag: model.LevelAny, Orientations: model.AllOrientations, Priority: model.PriorityNormal, GroupCode: "PART", UnloadSeq: 2},
				},
			},
			{
				name:          "测试订单04-高价值优先（20GP·VALUE目标优化）",
				containerID:   c20,
				mode:          "SINGLE",
				objective:     "VALUE",
				maxContainers: 1,
				remark:        "总货量超单箱容量，按货值(VALUE)优先装载高单价电子器件",
				items: []model.OrderItem{
					{Code: "CHIP", Name: "高端服务器整机", LengthMm: 800, WidthMm: 600, HeightMm: 500, Quantity: 30, WeightG: i64(38000), MaxLoadG: i64(120000), ValueMinor: i64(1850000), LevelTag: model.LevelAny, Orientations: []model.Orientation{model.OrientXYZ, model.OrientYXZ}, Priority: model.PriorityNormal, GroupCode: "HIGH", UnloadSeq: 1},
					{Code: "CABL", Name: "普通线缆箱", LengthMm: 700, WidthMm: 500, HeightMm: 500, Quantity: 90, WeightG: i64(22000), MaxLoadG: i64(150000), ValueMinor: i64(15000), LevelTag: model.LevelAny, Orientations: model.AllOrientations, Priority: model.PriorityNormal, GroupCode: "LOW", UnloadSeq: 2},
				},
			},
			{
				name:          "测试订单05-未知重量几何排布（40GP·W01未完整验证）",
				containerID:   c40,
				mode:          "SINGLE",
				objective:     "VOLUME",
				maxContainers: 1,
				remark:        "含重量未知(null)的样机包装箱，验证几何规划、W01警告与禁止自动采用规则",
				items: []model.OrderItem{
					{Code: "UNK-1", Name: "未知重量样机箱", LengthMm: 1000, WidthMm: 750, HeightMm: 700, Quantity: 18, WeightG: nil, MaxLoadG: i64(150000), ValueMinor: i64(90000), LevelTag: model.LevelAny, Orientations: []model.Orientation{model.OrientXYZ, model.OrientYXZ}, Priority: model.PriorityNormal, GroupCode: "PROTO", UnloadSeq: 1},
					{Code: "TOP-1", Name: "不可压玻璃展示柜", LengthMm: 1100, WidthMm: 600, HeightMm: 500, Quantity: 12, WeightG: i64(24000), MaxLoadG: i64(0), ValueMinor: i64(140000), LevelTag: model.LevelTop, Orientations: []model.Orientation{model.OrientXYZ, model.OrientYXZ}, Priority: model.PriorityNormal, GroupCode: "GLASS", UnloadSeq: 2},
				},
			},
			{
				name:          "测试订单06-单箱满排验证（20GP·规整成块）",
				containerID:   c20,
				mode:          "SINGLE",
				objective:     "VOLUME",
				maxContainers: 1,
				remark:        "规整电商快消纸箱，验证成块构造、高利用率与步骤合并展示",
				items: []model.OrderItem{
					{Code: "EC-L", Name: "大号日化纸箱", LengthMm: 580, WidthMm: 460, HeightMm: 450, Quantity: 110, WeightG: i64(14500), MaxLoadG: i64(90000), ValueMinor: i64(26000), LevelTag: model.LevelAny, Orientations: []model.Orientation{model.OrientXYZ, model.OrientYXZ}, Priority: model.PriorityNormal, GroupCode: "FMCG", UnloadSeq: 1},
					{Code: "EC-S", Name: "小号赠品纸箱", LengthMm: 460, WidthMm: 380, HeightMm: 360, Quantity: 80, WeightG: i64(8200), MaxLoadG: i64(50000), ValueMinor: i64(14000), LevelTag: model.LevelAny, Orientations: model.AllOrientations, Priority: model.PriorityNormal, GroupCode: "FMCG", UnloadSeq: 2},
				},
			},
		}

		for _, so := range seedOrders {
			if so.containerID == 0 {
				continue
			}
			_, err := s.CreateOrder(model.Order{
				Name:            so.name,
				ContainerTypeID: so.containerID,
				Mode:            so.mode,
				Objective:       so.objective,
				MaxContainers:   so.maxContainers,
				Remark:          so.remark,
				Items:           so.items,
			})
			if err != nil {
				return fmt.Errorf("seed order %s: %w", so.name, err)
			}
		}
	}

	// 5. 幂等补写实际装箱测试订单 REAL-001（兼容已有本地数据库平滑升级，仅写入一次）
	if c40hq > 0 {
		const real001FlagKey = "seed_order_real001_v1"
		const real001Name = "测试订单07-发电机实际装箱案例（40HQ·REAL-001）"
		var flagCnt int
		if err := s.Writer.QueryRow(`SELECT COUNT(*) FROM app_settings WHERE key = ?`, real001FlagKey).Scan(&flagCnt); err != nil {
			return err
		}
		if flagCnt == 0 {
			var existCnt int
			if err := s.Writer.QueryRow(`SELECT COUNT(*) FROM orders WHERE name = ?`, real001Name).Scan(&existCnt); err != nil {
				return err
			}
			if existCnt == 0 {
				horizontalOnly := []model.Orientation{model.OrientXYZ, model.OrientYXZ}
				_, err := s.CreateOrder(model.Order{
					Name:            real001Name,
					ContainerTypeID: c40hq,
					Mode:            "SINGLE",
					Objective:       "VOLUME",
					MaxContainers:   1,
					Remark:          "来源：实际装箱平面图 REAL-001（9条产品编码/7种几何规格/合计182件，重量未知，仅水平0°/90°旋转）",
					Items: []model.OrderItem{
						{Code: "445-ACE18EX", Name: "KM1103FE", LengthMm: 570, WidthMm: 540, HeightMm: 695, Quantity: 60, WeightG: nil, MaxLoadG: nil, ValueMinor: nil, LevelTag: model.LevelAny, Orientations: horizontalOnly, Priority: model.PriorityNormal, GroupCode: "2", UnloadSeq: 0},
						{Code: "445-MCDE240X", Name: "KM295FE", LengthMm: 650, WidthMm: 620, HeightMm: 680, Quantity: 10, WeightG: nil, MaxLoadG: nil, ValueMinor: nil, LevelTag: model.LevelAny, Orientations: horizontalOnly, Priority: model.PriorityNormal, GroupCode: "5", UnloadSeq: 0},
						{Code: "445-ODG8X-1", Name: "KDE8800E", LengthMm: 785, WidthMm: 510, HeightMm: 745, Quantity: 12, WeightG: nil, MaxLoadG: nil, ValueMinor: nil, LevelTag: model.LevelAny, Orientations: horizontalOnly, Priority: model.PriorityNormal, GroupCode: "7", UnloadSeq: 0},
						{Code: "445-ODG9Xi", Name: "KDE9800Enid", LengthMm: 920, WidthMm: 660, HeightMm: 820, Quantity: 20, WeightG: nil, MaxLoadG: nil, ValueMinor: nil, LevelTag: model.LevelAny, Orientations: horizontalOnly, Priority: model.PriorityNormal, GroupCode: "1", UnloadSeq: 0},
						{Code: "445-ODG11Xi-M", Name: "KDE9800Enid", LengthMm: 920, WidthMm: 660, HeightMm: 820, Quantity: 24, WeightG: nil, MaxLoadG: nil, ValueMinor: nil, LevelTag: model.LevelAny, Orientations: horizontalOnly, Priority: model.PriorityNormal, GroupCode: "1", UnloadSeq: 0},
						{Code: "445-SDG15X-1", Name: "KDE18VT", LengthMm: 1260, WidthMm: 710, HeightMm: 885, Quantity: 14, WeightG: nil, MaxLoadG: nil, ValueMinor: nil, LevelTag: model.LevelAny, Orientations: horizontalOnly, Priority: model.PriorityNormal, GroupCode: "6", UnloadSeq: 0},
						{Code: "445-SDG18X-3", Name: "KDE18VT3", LengthMm: 1260, WidthMm: 710, HeightMm: 885, Quantity: 12, WeightG: nil, MaxLoadG: nil, ValueMinor: nil, LevelTag: model.LevelAny, Orientations: horizontalOnly, Priority: model.PriorityNormal, GroupCode: "6", UnloadSeq: 0},
						{Code: "445-DWG220AX", Name: "KDE8800EW", LengthMm: 780, WidthMm: 570, HeightMm: 760, Quantity: 24, WeightG: nil, MaxLoadG: nil, ValueMinor: nil, LevelTag: model.LevelAny, Orientations: horizontalOnly, Priority: model.PriorityNormal, GroupCode: "8", UnloadSeq: 0},
						{Code: "445-DPP66S-18EX", Name: "KDP60THE", LengthMm: 760, WidthMm: 600, HeightMm: 810, Quantity: 6, WeightG: nil, MaxLoadG: nil, ValueMinor: nil, LevelTag: model.LevelAny, Orientations: horizontalOnly, Priority: model.PriorityNormal, GroupCode: "9", UnloadSeq: 0},
					},
				})
				if err != nil {
					return fmt.Errorf("seed order %s: %w", real001Name, err)
				}
			}
			if _, err := s.Writer.Exec(
				`INSERT OR IGNORE INTO app_settings(key, value_json, updated_at) VALUES(?, 'true', ?)`,
				real001FlagKey, now,
			); err != nil {
				return err
			}
		}

		// 6. 幂等补写实际装箱测试订单 REAL-002（40HQ · 5条编码/3种几何规格/合计205件，含4层堆叠）
		const real002FlagKey = "seed_order_real002_v1"
		const real002Name = "测试订单08-发电机实际装箱案例（40HQ·REAL-002）"
		var flagCnt2 int
		if err := s.Writer.QueryRow(`SELECT COUNT(*) FROM app_settings WHERE key = ?`, real002FlagKey).Scan(&flagCnt2); err != nil {
			return err
		}
		if flagCnt2 == 0 {
			var existCnt2 int
			if err := s.Writer.QueryRow(`SELECT COUNT(*) FROM orders WHERE name = ?`, real002Name).Scan(&existCnt2); err != nil {
				return err
			}
			if existCnt2 == 0 {
				horizontalOnly := []model.Orientation{model.OrientXYZ, model.OrientYXZ}
				_, err := s.CreateOrder(model.Order{
					Name:            real002Name,
					ContainerTypeID: c40hq,
					Mode:            "SINGLE",
					Objective:       "VOLUME",
					MaxContainers:   1,
					Remark:          "来源：实际装箱平面图 REAL-002（5条产品编码/3种几何规格/合计205件，重量未知，仅水平0°/90°旋转）",
					Items: []model.OrderItem{
						{Code: "KDE7000EW", Name: "KDE7000EW", LengthMm: 760, WidthMm: 505, HeightMm: 710, Quantity: 100, WeightG: nil, MaxLoadG: nil, ValueMinor: nil, LevelTag: model.LevelAny, Orientations: horizontalOnly, Priority: model.PriorityNormal, GroupCode: "3", UnloadSeq: 0},
						{Code: "KDE7000E", Name: "KDE7000E", LengthMm: 760, WidthMm: 505, HeightMm: 710, Quantity: 15, WeightG: nil, MaxLoadG: nil, ValueMinor: nil, LevelTag: model.LevelAny, Orientations: horizontalOnly, Priority: model.PriorityNormal, GroupCode: "3", UnloadSeq: 0},
						{Code: "KDE7000E3", Name: "KDE7000E3", LengthMm: 760, WidthMm: 505, HeightMm: 710, Quantity: 5, WeightG: nil, MaxLoadG: nil, ValueMinor: nil, LevelTag: model.LevelAny, Orientations: horizontalOnly, Priority: model.PriorityNormal, GroupCode: "3", UnloadSeq: 0},
						{Code: "KDE7000T", Name: "KDE7000T", LengthMm: 960, WidthMm: 565, HeightMm: 770, Quantity: 50, WeightG: nil, MaxLoadG: nil, ValueMinor: nil, LevelTag: model.LevelAny, Orientations: horizontalOnly, Priority: model.PriorityNormal, GroupCode: "9", UnloadSeq: 0},
						{Code: "KDP40E", Name: "KDP40E", LengthMm: 675, WidthMm: 505, HeightMm: 630, Quantity: 35, WeightG: nil, MaxLoadG: nil, ValueMinor: nil, LevelTag: model.LevelAny, Orientations: horizontalOnly, Priority: model.PriorityNormal, GroupCode: "1", UnloadSeq: 0},
					},
				})
				if err != nil {
					return fmt.Errorf("seed order %s: %w", real002Name, err)
				}
			}
			if _, err := s.Writer.Exec(
				`INSERT OR IGNORE INTO app_settings(key, value_json, updated_at) VALUES(?, 'true', ?)`,
				real002FlagKey, now,
			); err != nil {
				return err
			}
		}
	}
	return nil
}

func (s *Store) containerIDByName(name string) (int64, error) {
	var id int64
	err := s.Writer.QueryRow(`SELECT id FROM container_types WHERE name = ?`, name).Scan(&id)
	return id, err
}

func i64(v int64) *int64 { return &v }

func minInt(a, b int) int {
	if a < b {
		return a
	}
	return b
}
