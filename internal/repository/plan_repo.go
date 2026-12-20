package repository

import (
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"

	"container-packing/internal/config"
	"container-packing/internal/model"
)

// ==================== 求解任务持久化 ====================

func (s *Store) CreateSolveTask(orderID int64, orderRev int, seed string, params model.SolveParams, snapshot model.InputSnapshot) (*model.SolveTask, error) {
	now := nowUTC()
	pjson, _ := json.Marshal(params)
	sjson, _ := json.Marshal(snapshot)
	res, err := s.Writer.Exec(`
		INSERT INTO solve_tasks(order_id, order_revision, status, algorithm_version, seed, params_json, input_snapshot_json, progress_json, created_at)
		VALUES(?, ?, 'PENDING', ?, ?, ?, ?, '{}', ?)`,
		orderID, orderRev, config.AlgorithmVersion, seed, string(pjson), string(sjson), now,
	)
	if err != nil {
		return nil, err
	}
	id, _ := res.LastInsertId()
	return s.GetSolveTask(id)
}

func (s *Store) GetSolveTask(id int64) (*model.SolveTask, error) {
	var t model.SolveTask
	var pjson, progJSON string
	var resSetID sql.NullInt64
	var startedAt, finishedAt sql.NullString
	err := s.Reader.QueryRow(`
		SELECT id, order_id, order_revision, status, algorithm_version, seed, params_json, progress_json,
		       error_code, error_message, stop_reason, result_set_id, created_at, started_at, finished_at
		FROM solve_tasks WHERE id = ?`, id).
		Scan(&t.ID, &t.OrderID, &t.OrderRevision, &t.Status, &t.AlgorithmVersion, &t.Seed, &pjson, &progJSON,
			&t.ErrorCode, &t.ErrorMessage, &t.StopReason, &resSetID, &t.CreatedAt, &startedAt, &finishedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	_ = json.Unmarshal([]byte(pjson), &t.Params)
	_ = json.Unmarshal([]byte(progJSON), &t.Progress)
	t.Progress.TaskID = t.ID
	if resSetID.Valid {
		v := resSetID.Int64
		t.ResultSetID = &v
	}
	if startedAt.Valid {
		v := startedAt.String
		t.StartedAt = &v
	}
	if finishedAt.Valid {
		v := finishedAt.String
		t.FinishedAt = &v
	}
	return &t, nil
}

func (s *Store) ListSolveTasks(orderID int64, limit int) ([]model.SolveTask, error) {
	if limit <= 0 || limit > 200 {
		limit = 50
	}
	var rows *sql.Rows
	var err error
	if orderID > 0 {
		rows, err = s.Reader.Query(`
			SELECT id, order_id, order_revision, status, algorithm_version, seed, params_json, progress_json,
			       error_code, error_message, stop_reason, result_set_id, created_at, started_at, finished_at
			FROM solve_tasks WHERE order_id = ? ORDER BY id DESC LIMIT ?`, orderID, limit)
	} else {
		rows, err = s.Reader.Query(`
			SELECT id, order_id, order_revision, status, algorithm_version, seed, params_json, progress_json,
			       error_code, error_message, stop_reason, result_set_id, created_at, started_at, finished_at
			FROM solve_tasks ORDER BY id DESC LIMIT ?`, limit)
	}
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]model.SolveTask, 0)
	for rows.Next() {
		var t model.SolveTask
		var pjson, progJSON string
		var resSetID sql.NullInt64
		var startedAt, finishedAt sql.NullString
		if err := rows.Scan(&t.ID, &t.OrderID, &t.OrderRevision, &t.Status, &t.AlgorithmVersion, &t.Seed, &pjson, &progJSON,
			&t.ErrorCode, &t.ErrorMessage, &t.StopReason, &resSetID, &t.CreatedAt, &startedAt, &finishedAt); err != nil {
			return nil, err
		}
		_ = json.Unmarshal([]byte(pjson), &t.Params)
		_ = json.Unmarshal([]byte(progJSON), &t.Progress)
		t.Progress.TaskID = t.ID
		if resSetID.Valid {
			v := resSetID.Int64
			t.ResultSetID = &v
		}
		if startedAt.Valid {
			v := startedAt.String
			t.StartedAt = &v
		}
		if finishedAt.Valid {
			v := finishedAt.String
			t.FinishedAt = &v
		}
		out = append(out, t)
	}
	return out, rows.Err()
}

func (s *Store) UpdateTaskRunning(id int64) error {
	_, err := s.Writer.Exec(`UPDATE solve_tasks SET status='RUNNING', started_at=? WHERE id=? AND status='PENDING'`, nowUTC(), id)
	return err
}

func (s *Store) UpdateTaskProgress(id int64, prog model.TaskProgress) error {
	b, _ := json.Marshal(prog)
	_, err := s.Writer.Exec(`UPDATE solve_tasks SET progress_json=? WHERE id=?`, string(b), id)
	return err
}

func (s *Store) UpdateTaskCanceling(id int64) error {
	_, err := s.Writer.Exec(`UPDATE solve_tasks SET status='CANCELING' WHERE id=? AND status IN ('PENDING','RUNNING')`, id)
	return err
}

func (s *Store) FinishTask(id int64, status, stopReason, errCode, errMsg string, setID *int64, prog model.TaskProgress) error {
	b, _ := json.Marshal(prog)
	_, err := s.Writer.Exec(`
		UPDATE solve_tasks
		SET status=?, stop_reason=?, error_code=?, error_message=?, result_set_id=?, progress_json=?, finished_at=?
		WHERE id=?`,
		status, stopReason, errCode, errMsg, setID, string(b), nowUTC(), id,
	)
	return err
}

// RecoverInterruptedTasks 服务重启后清理未完成的历史任务（§16.5）。
func (s *Store) RecoverInterruptedTasks() (int64, error) {
	now := nowUTC()
	var total int64
	r1, err := s.Writer.Exec(`UPDATE solve_tasks SET status='FAILED', error_code='INTERRUPTED', error_message='服务重启导致运行中任务中断', finished_at=? WHERE status IN ('RUNNING','PENDING')`, now)
	if err != nil {
		return 0, err
	}
	n1, _ := r1.RowsAffected()
	total += n1

	r2, err := s.Writer.Exec(`UPDATE solve_tasks SET status='CANCELED', stop_reason='CANCELED', finished_at=? WHERE status='CANCELING'`, now)
	if err != nil {
		return total, err
	}
	n2, _ := r2.RowsAffected()
	total += n2
	return total, nil
}

// ==================== 方案组与单箱方案持久化 ====================

func (s *Store) SaveSolutionSet(
	orderID int64,
	orderRev int,
	taskID *int64,
	name string,
	source string,
	parentSetID *int64,
	snapshot model.InputSnapshot,
	params *model.SolveParams,
	plans []model.Plan,
	unplaced []model.UnplacedItem,
	report model.ValidationReport,
	partialResult bool,
) (*model.SolutionSet, error) {
	now := nowUTC()
	snapJSON, _ := json.Marshal(snapshot)
	paramsJSON := []byte("{}")
	if params != nil {
		paramsJSON, _ = json.Marshal(params)
	}

	var totalPlaced, totalUnplaced, mustUnplaced int
	var totalVol, totalWtG, totalValM int64
	for _, pl := range plans {
		totalPlaced += len(pl.Placements)
		for _, p := range pl.Placements {
			totalVol += int64(p.L) * int64(p.W) * int64(p.H)
			if p.WeightG != nil {
				totalWtG += *p.WeightG
			} else if p.WeightKg != nil {
				totalWtG += model.KgToGrams(*p.WeightKg)
			}
			if p.ValueMinor != nil {
				totalValM += *p.ValueMinor
			} else if p.Value != nil {
				totalValM += model.ValueToMinor(*p.Value)
			}
		}
	}
	for _, u := range unplaced {
		totalUnplaced += u.Quantity
		if u.Priority == model.PriorityMust {
			mustUnplaced += u.Quantity
		}
	}
	totalUtil := 0.0
	if len(plans) > 0 && snapshot.Container.VolumeMm3() > 0 {
		totalUtil = float64(totalVol) / float64(int64(len(plans))*snapshot.Container.VolumeMm3())
	}

	fvInt, prInt := 0, 0
	if report.FullyVerified {
		fvInt = 1
	}
	if partialResult {
		prInt = 1
	}

	tx, err := s.Writer.Begin()
	if err != nil {
		return nil, err
	}
	defer func() { _ = tx.Rollback() }()

	res, err := tx.Exec(`
		INSERT INTO solution_sets(
			order_id, order_revision, task_id, name, source, parent_set_id,
			schema_version, algorithm_version, input_snapshot_json, params_snapshot_json,
			container_count, total_placed, total_unplaced, must_unplaced,
			total_utilization, total_weight_g, total_value_minor,
			error_count, warning_count, fully_verified, partial_result, created_at
		) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
		orderID, orderRev, taskID, name, source, parentSetID,
		config.SchemaVersion, config.AlgorithmVersion, string(snapJSON), string(paramsJSON),
		len(plans), totalPlaced, totalUnplaced, mustUnplaced,
		totalUtil, totalWtG, totalValM,
		report.ErrorCount, report.WarningCount, fvInt, prInt, now,
	)
	if err != nil {
		return nil, fmt.Errorf("insert solution_set: %w", err)
	}
	setID, _ := res.LastInsertId()

	for _, pl := range plans {
		var cogX, cogY, cogZ any
		if pl.Summary.COG != nil {
			cogX, cogY, cogZ = pl.Summary.COG.X, pl.Summary.COG.Y, pl.Summary.COG.Z
		}
		pfv := 0
		if pl.Summary.FullyVerified {
			pfv = 1
		}
		pres, err := tx.Exec(`
			INSERT INTO plans(
				set_id, container_no, utilization, placed_count, step_count,
				total_weight_g, weight_utilization, cog_x_mm, cog_y_mm, cog_z_mm,
				error_count, warning_count, fully_verified
			) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`,
			setID, pl.ContainerNo, pl.Summary.Utilization, len(pl.Placements), pl.Summary.StepCount,
			pl.Summary.TotalWeightG, pl.Summary.WeightUtilization, cogX, cogY, cogZ,
			pl.Summary.ErrorCount, pl.Summary.WarningCount, pfv,
		)
		if err != nil {
			return nil, fmt.Errorf("insert plan %d: %w", pl.ContainerNo, err)
		}
		planID, _ := pres.LastInsertId()

		for _, rawP := range pl.Placements {
			p := rawP
			p.Normalize()
			_, err := tx.Exec(`
				INSERT INTO plan_placements(
					set_id, plan_id, item_uid, item_code, item_no,
					x_mm, y_mm, z_mm, l_mm, w_mm, h_mm, orient,
					weight_g, max_load_g, value_minor, level_tag, priority,
					group_code, unload_seq, seq, step
				) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
				setID, planID, p.ID, p.ItemCode, p.ItemNo,
				p.X, p.Y, p.Z, p.L, p.W, p.H, string(p.Orient),
				p.WeightG, p.MaxLoadG, p.ValueMinor, string(p.LevelTag), string(p.Priority),
				p.GroupCode, p.UnloadSeq, p.Seq, p.Step,
			)
			if err != nil {
				return nil, fmt.Errorf("insert placement %s: %w", p.ID, err)
			}
		}

		for _, iss := range pl.Issues {
			idJSON, _ := json.Marshal(iss.ItemIDs)
			detJSON, _ := json.Marshal(iss.Details)
			if iss.Details == nil {
				detJSON = []byte("{}")
			}
			_, err := tx.Exec(`
				INSERT INTO plan_issues(set_id, plan_id, code, level, item_ids_json, message, details_json)
				VALUES(?,?,?,?,?,?,?)`,
				setID, planID, iss.Code, iss.Level, string(idJSON), iss.Message, string(detJSON),
			)
			if err != nil {
				return nil, err
			}
		}
	}

	for _, u := range unplaced {
		pi := 0
		if u.ProvenImpossible {
			pi = 1
		}
		_, err := tx.Exec(`
			INSERT INTO solution_unplaced(set_id, item_code, item_name, quantity, priority, reason_code, reason_message, proven_impossible)
			VALUES(?,?,?,?,?,?,?,?)`,
			setID, u.ItemCode, u.ItemName, u.Quantity, string(u.Priority), string(u.ReasonCode), u.ReasonMessage, pi,
		)
		if err != nil {
			return nil, err
		}
	}

	// 方案组级问题（如 W04/W05/E13）
	for _, iss := range report.Issues {
		if iss.Code == "W04" || iss.Code == "W05" || iss.Code == "W06" || iss.Code == "E13" {
			idJSON, _ := json.Marshal(iss.ItemIDs)
			detJSON, _ := json.Marshal(iss.Details)
			if iss.Details == nil {
				detJSON = []byte("{}")
			}
			_, err := tx.Exec(`
				INSERT INTO plan_issues(set_id, plan_id, code, level, item_ids_json, message, details_json)
				VALUES(?,NULL,?,?,?,?,?)`,
				setID, iss.Code, iss.Level, string(idJSON), iss.Message, string(detJSON),
			)
			if err != nil {
				return nil, err
			}
		}
	}

	if err := tx.Commit(); err != nil {
		return nil, err
	}
	return s.GetSolutionSet(setID)
}

func (s *Store) ListSolutionSets(orderID int64) ([]model.SolutionSet, error) {
	rows, err := s.Reader.Query(`
		SELECT ss.id, ss.order_id, ss.order_revision, o.revision, ss.task_id, ss.name, ss.source,
		       ss.parent_set_id, ss.schema_version, ss.algorithm_version,
		       ss.container_count, ss.total_placed, ss.total_unplaced, ss.must_unplaced,
		       ss.total_utilization, ss.total_weight_g, ss.total_value_minor,
		       ss.error_count, ss.warning_count, ss.fully_verified, ss.partial_result, ss.created_at,
		       CASE WHEN oa.set_id IS NOT NULL THEN 1 ELSE 0 END AS adopted
		FROM solution_sets ss
		JOIN orders o ON o.id = ss.order_id
		LEFT JOIN order_adoptions oa ON oa.set_id = ss.id
		WHERE ss.order_id = ?
		ORDER BY ss.id DESC`, orderID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]model.SolutionSet, 0)
	for rows.Next() {
		var ss model.SolutionSet
		var taskID, parentID sql.NullInt64
		var fv, pr, adopted int
		if err := rows.Scan(&ss.ID, &ss.OrderID, &ss.OrderRevision, &ss.CurrentOrderRev, &taskID,
			&ss.Name, &ss.Source, &parentID, &ss.SchemaVersion, &ss.AlgorithmVersion,
			&ss.ContainerCount, &ss.TotalPlaced, &ss.TotalUnplaced, &ss.MustUnplaced,
			&ss.TotalUtilization, &ss.TotalWeightG, &ss.TotalValueMinor,
			&ss.ErrorCount, &ss.WarningCount, &fv, &pr, &ss.CreatedAt, &adopted); err != nil {
			return nil, err
		}
		if taskID.Valid {
			v := taskID.Int64
			ss.TaskID = &v
		}
		if parentID.Valid {
			v := parentID.Int64
			ss.ParentSetID = &v
		}
		ss.TotalWeightKg = model.GramsToKg(ss.TotalWeightG)
		ss.TotalValue = model.MinorToValue(ss.TotalValueMinor)
		ss.FullyVerified = fv == 1
		ss.PartialResult = pr == 1
		ss.Adopted = adopted == 1
		ss.Outdated = ss.OrderRevision < ss.CurrentOrderRev
		ss.CanAdopt = ss.ErrorCount == 0 && ss.MustUnplaced == 0 && !ss.Outdated
		out = append(out, ss)
	}
	return out, rows.Err()
}

func (s *Store) GetSolutionSet(setID int64) (*model.SolutionSet, error) {
	var ss model.SolutionSet
	var taskID, parentID sql.NullInt64
	var snapJSON, paramsJSON string
	var fv, pr, adopted int
	err := s.Reader.QueryRow(`
		SELECT ss.id, ss.order_id, ss.order_revision, o.revision, ss.task_id, ss.name, ss.source,
		       ss.parent_set_id, ss.schema_version, ss.algorithm_version,
		       ss.input_snapshot_json, ss.params_snapshot_json,
		       ss.container_count, ss.total_placed, ss.total_unplaced, ss.must_unplaced,
		       ss.total_utilization, ss.total_weight_g, ss.total_value_minor,
		       ss.error_count, ss.warning_count, ss.fully_verified, ss.partial_result, ss.created_at,
		       CASE WHEN oa.set_id IS NOT NULL THEN 1 ELSE 0 END AS adopted
		FROM solution_sets ss
		JOIN orders o ON o.id = ss.order_id
		LEFT JOIN order_adoptions oa ON oa.set_id = ss.id
		WHERE ss.id = ?`, setID).
		Scan(&ss.ID, &ss.OrderID, &ss.OrderRevision, &ss.CurrentOrderRev, &taskID,
			&ss.Name, &ss.Source, &parentID, &ss.SchemaVersion, &ss.AlgorithmVersion,
			&snapJSON, &paramsJSON,
			&ss.ContainerCount, &ss.TotalPlaced, &ss.TotalUnplaced, &ss.MustUnplaced,
			&ss.TotalUtilization, &ss.TotalWeightG, &ss.TotalValueMinor,
			&ss.ErrorCount, &ss.WarningCount, &fv, &pr, &ss.CreatedAt, &adopted)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	if taskID.Valid {
		v := taskID.Int64
		ss.TaskID = &v
	}
	if parentID.Valid {
		v := parentID.Int64
		ss.ParentSetID = &v
	}
	var snap model.InputSnapshot
	if err := json.Unmarshal([]byte(snapJSON), &snap); err == nil {
		ss.InputSnapshot = &snap
	}
	var params model.SolveParams
	if err := json.Unmarshal([]byte(paramsJSON), &params); err == nil {
		ss.ParamsSnapshot = &params
	}
	ss.TotalWeightKg = model.GramsToKg(ss.TotalWeightG)
	ss.TotalValue = model.MinorToValue(ss.TotalValueMinor)
	ss.FullyVerified = fv == 1
	ss.PartialResult = pr == 1
	ss.Adopted = adopted == 1
	ss.Outdated = ss.OrderRevision < ss.CurrentOrderRev
	ss.CanAdopt = ss.ErrorCount == 0 && ss.MustUnplaced == 0 && !ss.Outdated

	// 加载 plans
	pRows, err := s.Reader.Query(`
		SELECT id, set_id, container_no, utilization, placed_count, step_count,
		       total_weight_g, weight_utilization, cog_x_mm, cog_y_mm, cog_z_mm,
		       error_count, warning_count, fully_verified
		FROM plans WHERE set_id = ? ORDER BY container_no ASC`, setID)
	if err != nil {
		return nil, err
	}
	defer pRows.Close()
	plans := make([]model.Plan, 0)
	for pRows.Next() {
		var pl model.Plan
		var cx, cy, cz sql.NullFloat64
		var pfv int
		if err := pRows.Scan(&pl.ID, &pl.SetID, &pl.ContainerNo, &pl.Summary.Utilization, &pl.Summary.PlacedCount,
			&pl.Summary.StepCount, &pl.Summary.TotalWeightG, &pl.Summary.WeightUtilization, &cx, &cy, &cz,
			&pl.Summary.ErrorCount, &pl.Summary.WarningCount, &pfv); err != nil {
			return nil, err
		}
		pl.SchemaVersion = ss.SchemaVersion
		pl.Summary.TotalWeightKg = model.GramsToKg(pl.Summary.TotalWeightG)
		pl.Summary.FullyVerified = pfv == 1
		if cx.Valid && cy.Valid && cz.Valid {
			pl.Summary.COG = &model.Point3D{X: cx.Float64, Y: cy.Float64, Z: cz.Float64}
		}
		if ss.InputSnapshot != nil {
			pl.Container = ss.InputSnapshot.Container
			pl.Rules = ss.InputSnapshot.Rules
			pl.Items = ss.InputSnapshot.Items
		}
		plans = append(plans, pl)
	}
	ss.Plans = plans

	// 加载 unplaced
	uRows, err := s.Reader.Query(`
		SELECT item_code, item_name, quantity, priority, reason_code, reason_message, proven_impossible
		FROM solution_unplaced WHERE set_id = ? ORDER BY id ASC`, setID)
	if err != nil {
		return nil, err
	}
	defer uRows.Close()
	unplaced := make([]model.UnplacedItem, 0)
	for uRows.Next() {
		var u model.UnplacedItem
		var pi int
		if err := uRows.Scan(&u.ItemCode, &u.ItemName, &u.Quantity, &u.Priority, &u.ReasonCode, &u.ReasonMessage, &pi); err != nil {
			return nil, err
		}
		u.ProvenImpossible = pi == 1
		unplaced = append(unplaced, u)
	}
	ss.Unplaced = unplaced

	// 加载 issues
	ss.Issues, _ = s.listIssues(setID, 0)
	return &ss, nil
}

func (s *Store) GetPlan(planID int64) (*model.Plan, error) {
	var pl model.Plan
	var cx, cy, cz sql.NullFloat64
	var pfv int
	err := s.Reader.QueryRow(`
		SELECT id, set_id, container_no, utilization, placed_count, step_count,
		       total_weight_g, weight_utilization, cog_x_mm, cog_y_mm, cog_z_mm,
		       error_count, warning_count, fully_verified
		FROM plans WHERE id = ?`, planID).
		Scan(&pl.ID, &pl.SetID, &pl.ContainerNo, &pl.Summary.Utilization, &pl.Summary.PlacedCount,
			&pl.Summary.StepCount, &pl.Summary.TotalWeightG, &pl.Summary.WeightUtilization, &cx, &cy, &cz,
			&pl.Summary.ErrorCount, &pl.Summary.WarningCount, &pfv)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	pl.Summary.TotalWeightKg = model.GramsToKg(pl.Summary.TotalWeightG)
	pl.Summary.FullyVerified = pfv == 1
	if cx.Valid && cy.Valid && cz.Valid {
		pl.Summary.COG = &model.Point3D{X: cx.Float64, Y: cy.Float64, Z: cz.Float64}
	}

	var snapJSON, schemaVer string
	if err := s.Reader.QueryRow(`SELECT input_snapshot_json, schema_version FROM solution_sets WHERE id = ?`, pl.SetID).Scan(&snapJSON, &schemaVer); err == nil {
		var snap model.InputSnapshot
		if json.Unmarshal([]byte(snapJSON), &snap) == nil {
			pl.Container = snap.Container
			pl.Rules = snap.Rules
			pl.Items = snap.Items
		}
		pl.SchemaVersion = schemaVer
	}

	placements, err := s.GetPlanPlacements(planID)
	if err != nil {
		return nil, err
	}
	pl.Placements = placements
	pl.Issues, _ = s.listIssues(pl.SetID, planID)
	return &pl, nil
}

func (s *Store) GetPlanPlacements(planID int64) ([]model.Placement, error) {
	rows, err := s.Reader.Query(`
		SELECT item_uid, item_code, item_no, x_mm, y_mm, z_mm, l_mm, w_mm, h_mm, orient,
		       weight_g, max_load_g, value_minor, level_tag, priority, group_code, unload_seq, seq, step
		FROM plan_placements WHERE plan_id = ? ORDER BY seq ASC`, planID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]model.Placement, 0)
	for rows.Next() {
		var p model.Placement
		var wt, ml, vm sql.NullInt64
		if err := rows.Scan(&p.ID, &p.ItemCode, &p.ItemNo, &p.X, &p.Y, &p.Z, &p.L, &p.W, &p.H, &p.Orient,
			&wt, &ml, &vm, &p.LevelTag, &p.Priority, &p.GroupCode, &p.UnloadSeq, &p.Seq, &p.Step); err != nil {
			return nil, err
		}
		if wt.Valid {
			v := wt.Int64
			p.WeightG = &v
			p.WeightKg = model.GramsPtrToKgPtr(&v)
		}
		if ml.Valid {
			v := ml.Int64
			p.MaxLoadG = &v
			p.MaxLoadKg = model.GramsPtrToKgPtr(&v)
		}
		if vm.Valid {
			v := vm.Int64
			p.ValueMinor = &v
			p.Value = model.MinorPtrToValuePtr(&v)
		}
		out = append(out, p)
	}
	return out, rows.Err()
}

func (s *Store) listIssues(setID, planID int64) ([]model.Issue, error) {
	var rows *sql.Rows
	var err error
	if planID > 0 {
		rows, err = s.Reader.Query(`SELECT code, level, item_ids_json, message, details_json FROM plan_issues WHERE set_id=? AND (plan_id=? OR plan_id IS NULL) ORDER BY id ASC`, setID, planID)
	} else {
		rows, err = s.Reader.Query(`SELECT code, level, item_ids_json, message, details_json FROM plan_issues WHERE set_id=? ORDER BY id ASC`, setID)
	}
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]model.Issue, 0)
	for rows.Next() {
		var iss model.Issue
		var idsJ, detJ string
		if err := rows.Scan(&iss.Code, &iss.Level, &idsJ, &iss.Message, &detJ); err != nil {
			return nil, err
		}
		_ = json.Unmarshal([]byte(idsJ), &iss.ItemIDs)
		_ = json.Unmarshal([]byte(detJ), &iss.Details)
		out = append(out, iss)
	}
	return out, rows.Err()
}

func (s *Store) DeleteSolutionSet(setID int64) error {
	tx, err := s.Writer.Begin()
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()

	var exists int
	if err := tx.QueryRow(`SELECT COUNT(1) FROM solution_sets WHERE id=?`, setID).Scan(&exists); err != nil {
		return err
	}
	if exists == 0 {
		return ErrNotFound
	}
	var adopted int
	if err := tx.QueryRow(`SELECT COUNT(1) FROM order_adoptions WHERE set_id=?`, setID).Scan(&adopted); err != nil {
		return err
	}
	if adopted > 0 {
		return ErrAdoptedProtected
	}
	if _, err := tx.Exec(`DELETE FROM solution_sets WHERE id=?`, setID); err != nil {
		return err
	}
	if err := tx.Commit(); err != nil {
		return err
	}
	s.AddAuditLog("DELETE_SOLUTION", "solution_set", formatID(setID), nil)
	return nil
}

// AdoptSolution 采用方案组（强制校验复合外键归属，且存在硬错误时禁止采用）。
func (s *Store) AdoptSolution(orderID, setID int64) error {
	ss, err := s.GetSolutionSet(setID)
	if err != nil {
		return err
	}
	if ss.OrderID != orderID {
		return fmt.Errorf("方案组 %d 不属于订单 %d", setID, orderID)
	}
	if ss.ErrorCount > 0 {
		return fmt.Errorf("方案组存在 %d 个硬约束错误，禁止采用", ss.ErrorCount)
	}
	tx, err := s.Writer.Begin()
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()
	now := nowUTC()
	_, err = tx.Exec(`
		INSERT INTO order_adoptions(order_id, set_id, adopted_at) VALUES(?,?,?)
		ON CONFLICT(order_id) DO UPDATE SET set_id=excluded.set_id, adopted_at=excluded.adopted_at`,
		orderID, setID, now,
	)
	if err != nil {
		return err
	}
	if _, err := tx.Exec(`UPDATE orders SET status='ADOPTED', updated_at=? WHERE id=?`, now, orderID); err != nil {
		return err
	}
	if err := tx.Commit(); err != nil {
		return err
	}
	s.AddAuditLog("ADOPT_SOLUTION", "order", formatID(orderID), map[string]any{"setId": setID})
	return nil
}

func (s *Store) CancelAdoption(orderID int64) error {
	tx, err := s.Writer.Begin()
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()
	if _, err := tx.Exec(`DELETE FROM order_adoptions WHERE order_id=?`, orderID); err != nil {
		return err
	}
	if _, err := tx.Exec(`UPDATE orders SET status='SOLVED', updated_at=? WHERE id=? AND status='ADOPTED'`, nowUTC(), orderID); err != nil {
		return err
	}
	if err := tx.Commit(); err != nil {
		return err
	}
	s.AddAuditLog("CANCEL_ADOPTION", "order", formatID(orderID), nil)
	return nil
}
