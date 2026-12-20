package repository

import (
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"

	"container-packing/internal/model"
)

var (
	ErrNotFound              = errors.New("record not found")
	ErrBuiltinProtected      = errors.New("builtin container type cannot be deleted")
	ErrAdoptedProtected      = errors.New("adopted solution cannot be deleted")
	ErrOrderRevisionConflict = errors.New("order revision conflict")
)

// OrderRevisionConflictError 表示订单乐观锁版本冲突（§10.4）。
type OrderRevisionConflictError struct {
	Expected int
	Current  int
}

func (e *OrderRevisionConflictError) Error() string {
	return fmt.Sprintf("订单版本冲突：提交版本为 %d，当前版本为 %d", e.Expected, e.Current)
}

func (e *OrderRevisionConflictError) Is(target error) bool {
	return target == ErrOrderRevisionConflict
}

// ==================== 箱型管理 ====================

func (s *Store) ListContainers() ([]model.ContainerType, error) {
	rows, err := s.Reader.Query(`
		SELECT id, name, length_mm, width_mm, height_mm, door_width_mm, door_height_mm,
		       max_weight_g, loading_mode, builtin, created_at, updated_at
		FROM container_types ORDER BY builtin DESC, id ASC`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]model.ContainerType, 0)
	for rows.Next() {
		var c model.ContainerType
		var b int
		if err := rows.Scan(&c.ID, &c.Name, &c.LengthMm, &c.WidthMm, &c.HeightMm,
			&c.DoorWidthMm, &c.DoorHeightMm, &c.MaxWeightG, &c.LoadingMode, &b, &c.CreatedAt, &c.UpdatedAt); err != nil {
			return nil, err
		}
		c.MaxWeightKg = model.GramsToKg(c.MaxWeightG)
		c.Builtin = b == 1
		out = append(out, c)
	}
	return out, rows.Err()
}

func (s *Store) GetContainer(id int64) (*model.ContainerType, error) {
	var c model.ContainerType
	var b int
	err := s.Reader.QueryRow(`
		SELECT id, name, length_mm, width_mm, height_mm, door_width_mm, door_height_mm,
		       max_weight_g, loading_mode, builtin, created_at, updated_at
		FROM container_types WHERE id = ?`, id).
		Scan(&c.ID, &c.Name, &c.LengthMm, &c.WidthMm, &c.HeightMm,
			&c.DoorWidthMm, &c.DoorHeightMm, &c.MaxWeightG, &c.LoadingMode, &b, &c.CreatedAt, &c.UpdatedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	c.MaxWeightKg = model.GramsToKg(c.MaxWeightG)
	c.Builtin = b == 1
	return &c, nil
}

func (s *Store) CreateContainer(c model.ContainerType) (*model.ContainerType, error) {
	now := nowUTC()
	if c.LoadingMode == "" {
		c.LoadingMode = "DOOR"
	}
	wg := c.EffectiveMaxWeightG()
	res, err := s.Writer.Exec(`
		INSERT INTO container_types(name, length_mm, width_mm, height_mm, door_width_mm, door_height_mm, max_weight_g, loading_mode, builtin, created_at, updated_at)
		VALUES(?,?,?,?,?,?,?,?,0,?,?)`,
		c.Name, c.LengthMm, c.WidthMm, c.HeightMm, c.DoorWidthMm, c.DoorHeightMm, wg, c.LoadingMode, now, now,
	)
	if err != nil {
		return nil, err
	}
	id, _ := res.LastInsertId()
	return s.GetContainer(id)
}

func (s *Store) UpdateContainer(id int64, c model.ContainerType) (*model.ContainerType, error) {
	now := nowUTC()
	if c.LoadingMode == "" {
		c.LoadingMode = "DOOR"
	}
	wg := c.EffectiveMaxWeightG()
	res, err := s.Writer.Exec(`
		UPDATE container_types
		SET name=?, length_mm=?, width_mm=?, height_mm=?, door_width_mm=?, door_height_mm=?, max_weight_g=?, loading_mode=?, updated_at=?
		WHERE id=?`,
		c.Name, c.LengthMm, c.WidthMm, c.HeightMm, c.DoorWidthMm, c.DoorHeightMm, wg, c.LoadingMode, now, id,
	)
	if err != nil {
		return nil, err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return nil, ErrNotFound
	}
	return s.GetContainer(id)
}

func (s *Store) DeleteContainer(id int64) error {
	var builtin int
	err := s.Reader.QueryRow(`SELECT builtin FROM container_types WHERE id=?`, id).Scan(&builtin)
	if errors.Is(err, sql.ErrNoRows) {
		return ErrNotFound
	}
	if err != nil {
		return err
	}
	if builtin == 1 {
		return ErrBuiltinProtected
	}
	_, err = s.Writer.Exec(`DELETE FROM container_types WHERE id=?`, id)
	return err
}

// ==================== 货物模板管理 ====================

func (s *Store) ListCargoTemplates() ([]model.CargoTemplate, error) {
	rows, err := s.Reader.Query(`
		SELECT id, code, name, length_mm, width_mm, height_mm, weight_g, max_load_g, value_minor,
		       level_tag, priority, orientations_json, group_code, remark, created_at, updated_at
		FROM cargo_templates ORDER BY id ASC`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]model.CargoTemplate, 0)
	for rows.Next() {
		var t model.CargoTemplate
		var wt, ml, vm sql.NullInt64
		var ojson string
		if err := rows.Scan(&t.ID, &t.Code, &t.Name, &t.LengthMm, &t.WidthMm, &t.HeightMm,
			&wt, &ml, &vm, &t.LevelTag, &t.Priority, &ojson, &t.GroupCode, &t.Remark, &t.CreatedAt, &t.UpdatedAt); err != nil {
			return nil, err
		}
		if wt.Valid {
			v := wt.Int64
			t.WeightG = &v
			t.WeightKg = model.GramsPtrToKgPtr(&v)
		}
		if ml.Valid {
			v := ml.Int64
			t.MaxLoadG = &v
			t.MaxLoadKg = model.GramsPtrToKgPtr(&v)
		}
		if vm.Valid {
			v := vm.Int64
			t.ValueMinor = &v
			t.Value = model.MinorPtrToValuePtr(&v)
		}
		_ = json.Unmarshal([]byte(ojson), &t.Orientations)
		if len(t.Orientations) == 0 {
			t.Orientations = model.AllOrientations
		}
		out = append(out, t)
	}
	return out, rows.Err()
}

func (s *Store) CreateCargoTemplate(t model.CargoTemplate) (*model.CargoTemplate, error) {
	now := nowUTC()
	if t.LevelTag == "" {
		t.LevelTag = model.LevelAny
	}
	if t.Priority == "" {
		t.Priority = model.PriorityNormal
	}
	if len(t.Orientations) == 0 {
		t.Orientations = model.AllOrientations
	}
	ojson, _ := json.Marshal(t.Orientations)
	wtG := t.WeightG
	if wtG == nil && t.WeightKg != nil {
		wtG = model.KgPtrToGramsPtr(t.WeightKg)
	}
	mlG := t.MaxLoadG
	if mlG == nil && t.MaxLoadKg != nil {
		mlG = model.KgPtrToGramsPtr(t.MaxLoadKg)
	}
	vm := t.ValueMinor
	if vm == nil && t.Value != nil {
		vm = model.ValuePtrToMinorPtr(t.Value)
	}
	res, err := s.Writer.Exec(`
		INSERT INTO cargo_templates(code, name, length_mm, width_mm, height_mm, weight_g, max_load_g, value_minor, level_tag, priority, orientations_json, group_code, remark, created_at, updated_at)
		VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
		t.Code, t.Name, t.LengthMm, t.WidthMm, t.HeightMm, wtG, mlG, vm, t.LevelTag, t.Priority, string(ojson), t.GroupCode, t.Remark, now, now,
	)
	if err != nil {
		return nil, err
	}
	t.ID, _ = res.LastInsertId()
	t.WeightG, t.WeightKg = wtG, model.GramsPtrToKgPtr(wtG)
	t.MaxLoadG, t.MaxLoadKg = mlG, model.GramsPtrToKgPtr(mlG)
	t.ValueMinor, t.Value = vm, model.MinorPtrToValuePtr(vm)
	t.CreatedAt, t.UpdatedAt = now, now
	return &t, nil
}

func (s *Store) UpdateCargoTemplate(id int64, t model.CargoTemplate) (*model.CargoTemplate, error) {
	now := nowUTC()
	if t.LevelTag == "" {
		t.LevelTag = model.LevelAny
	}
	if t.Priority == "" {
		t.Priority = model.PriorityNormal
	}
	if len(t.Orientations) == 0 {
		t.Orientations = model.AllOrientations
	}
	ojson, _ := json.Marshal(t.Orientations)
	wtG := t.WeightG
	if wtG == nil && t.WeightKg != nil {
		wtG = model.KgPtrToGramsPtr(t.WeightKg)
	}
	mlG := t.MaxLoadG
	if mlG == nil && t.MaxLoadKg != nil {
		mlG = model.KgPtrToGramsPtr(t.MaxLoadKg)
	}
	vm := t.ValueMinor
	if vm == nil && t.Value != nil {
		vm = model.ValuePtrToMinorPtr(t.Value)
	}
	res, err := s.Writer.Exec(`
		UPDATE cargo_templates
		SET code=?, name=?, length_mm=?, width_mm=?, height_mm=?, weight_g=?, max_load_g=?, value_minor=?, level_tag=?, priority=?, orientations_json=?, group_code=?, remark=?, updated_at=?
		WHERE id=?`,
		t.Code, t.Name, t.LengthMm, t.WidthMm, t.HeightMm, wtG, mlG, vm, t.LevelTag, t.Priority, string(ojson), t.GroupCode, t.Remark, now, id,
	)
	if err != nil {
		return nil, err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return nil, ErrNotFound
	}
	t.ID = id
	t.WeightG, t.WeightKg = wtG, model.GramsPtrToKgPtr(wtG)
	t.MaxLoadG, t.MaxLoadKg = mlG, model.GramsPtrToKgPtr(mlG)
	t.ValueMinor, t.Value = vm, model.MinorPtrToValuePtr(vm)
	t.UpdatedAt = now
	return &t, nil
}

func (s *Store) DeleteCargoTemplate(id int64) error {
	res, err := s.Writer.Exec(`DELETE FROM cargo_templates WHERE id=?`, id)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return ErrNotFound
	}
	return nil
}

// ==================== 规则集与系统配置 ====================

func (s *Store) GetDefaultRuleSet() (*model.RuleSet, error) {
	var rs model.RuleSet
	var isDef int
	var cfgJSON string
	err := s.Reader.QueryRow(`
		SELECT id, name, version, is_default, config_json, created_at, updated_at
		FROM rule_sets WHERE is_default = 1 ORDER BY id ASC LIMIT 1`).
		Scan(&rs.ID, &rs.Name, &rs.Version, &isDef, &cfgJSON, &rs.CreatedAt, &rs.UpdatedAt)
	if errors.Is(err, sql.ErrNoRows) {
		def := model.DefaultRuleConfig()
		return &model.RuleSet{Name: "默认规则", Version: 1, IsDefault: true, Config: def}, nil
	}
	if err != nil {
		return nil, err
	}
	rs.IsDefault = isDef == 1
	rs.Config = model.DefaultRuleConfig()
	_ = json.Unmarshal([]byte(cfgJSON), &rs.Config)
	return &rs, nil
}

func (s *Store) UpdateDefaultRules(cfg model.RuleConfig) (*model.RuleSet, error) {
	now := nowUTC()
	b, _ := json.Marshal(cfg)
	res, err := s.Writer.Exec(`
		UPDATE rule_sets SET config_json = ?, version = version + 1, updated_at = ?
		WHERE is_default = 1`, string(b), now)
	if err != nil {
		return nil, err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		_, err = s.Writer.Exec(`
			INSERT INTO rule_sets(name, version, is_default, config_json, created_at, updated_at)
			VALUES('默认装箱规则 v2.0', 1, 1, ?, ?, ?)`, string(b), now, now)
		if err != nil {
			return nil, err
		}
	}
	return s.GetDefaultRuleSet()
}

func (s *Store) GetAppSettings() (map[string]any, error) {
	rows, err := s.Reader.Query(`SELECT key, value_json FROM app_settings`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make(map[string]any)
	for rows.Next() {
		var k, vj string
		if err := rows.Scan(&k, &vj); err != nil {
			return nil, err
		}
		var val any
		if err := json.Unmarshal([]byte(vj), &val); err == nil {
			out[k] = val
		} else {
			out[k] = vj
		}
	}
	return out, rows.Err()
}

func (s *Store) SaveAppSettings(kv map[string]any) error {
	now := nowUTC()
	tx, err := s.Writer.Begin()
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()
	for k, v := range kv {
		b, _ := json.Marshal(v)
		if _, err := tx.Exec(`
			INSERT INTO app_settings(key, value_json, updated_at) VALUES(?,?,?)
			ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json, updated_at=excluded.updated_at`,
			k, string(b), now,
		); err != nil {
			return err
		}
	}
	return tx.Commit()
}

// ==================== 审计日志与备份记录 ====================

func (s *Store) AddAuditLog(action, entityType, entityID string, detail map[string]any) {
	b, _ := json.Marshal(detail)
	if detail == nil {
		b = []byte("{}")
	}
	_, _ = s.Writer.Exec(`
		INSERT INTO audit_logs(action, entity_type, entity_id, detail_json, created_at)
		VALUES(?,?,?,?,?)`,
		action, entityType, entityID, string(b), nowUTC(),
	)
}

func (s *Store) ListAuditLogs(limit int) ([]model.AuditLog, error) {
	if limit <= 0 || limit > 500 {
		limit = 100
	}
	rows, err := s.Reader.Query(`
		SELECT id, action, entity_type, entity_id, detail_json, created_at
		FROM audit_logs ORDER BY id DESC LIMIT ?`, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]model.AuditLog, 0)
	for rows.Next() {
		var l model.AuditLog
		var dj string
		if err := rows.Scan(&l.ID, &l.Action, &l.EntityType, &l.EntityID, &dj, &l.CreatedAt); err != nil {
			return nil, err
		}
		_ = json.Unmarshal([]byte(dj), &l.Detail)
		out = append(out, l)
	}
	return out, rows.Err()
}

func (s *Store) ListBackupRecords(limit int) ([]model.BackupRecord, error) {
	if limit <= 0 || limit > 200 {
		limit = 50
	}
	rows, err := s.Reader.Query(`
		SELECT id, file_path, size_bytes, integrity_ok, trigger_type, created_at
		FROM backup_records ORDER BY id DESC LIMIT ?`, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]model.BackupRecord, 0)
	for rows.Next() {
		var r model.BackupRecord
		var ok int
		if err := rows.Scan(&r.ID, &r.FilePath, &r.SizeBytes, &ok, &r.TriggerType, &r.CreatedAt); err != nil {
			return nil, err
		}
		r.IntegrityOK = ok == 1
		out = append(out, r)
	}
	return out, rows.Err()
}

func formatID(id int64) string {
	return fmt.Sprintf("%d", id)
}
