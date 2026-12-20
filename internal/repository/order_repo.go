package repository

import (
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"

	"container-packing/internal/model"
)

func (s *Store) ListOrders() ([]model.Order, error) {
	rows, err := s.Reader.Query(`
		SELECT o.id, o.name, o.container_type_id, c.name, o.mode, o.objective, o.max_containers,
		       o.revision, o.status, o.remark, o.created_at, o.updated_at,
		       oa.set_id,
		       (SELECT COUNT(*) FROM order_items oi WHERE oi.order_id = o.id),
		       (SELECT COALESCE(SUM(quantity),0) FROM order_items oi WHERE oi.order_id = o.id)
		FROM orders o
		JOIN container_types c ON c.id = o.container_type_id
		LEFT JOIN order_adoptions oa ON oa.order_id = o.id
		ORDER BY o.id DESC`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]model.Order, 0)
	for rows.Next() {
		var o model.Order
		var adopted sql.NullInt64
		if err := rows.Scan(&o.ID, &o.Name, &o.ContainerTypeID, &o.ContainerName, &o.Mode, &o.Objective,
			&o.MaxContainers, &o.Revision, &o.Status, &o.Remark, &o.CreatedAt, &o.UpdatedAt,
			&adopted, &o.ItemTypeCount, &o.TotalQuantity); err != nil {
			return nil, err
		}
		if adopted.Valid {
			v := adopted.Int64
			o.AdoptedSetID = &v
		}
		out = append(out, o)
	}
	return out, rows.Err()
}

func (s *Store) GetOrder(id int64) (*model.Order, error) {
	var o model.Order
	var adopted sql.NullInt64
	err := s.Reader.QueryRow(`
		SELECT o.id, o.name, o.container_type_id, c.name, o.mode, o.objective, o.max_containers,
		       o.revision, o.status, o.remark, o.created_at, o.updated_at, oa.set_id
		FROM orders o
		JOIN container_types c ON c.id = o.container_type_id
		LEFT JOIN order_adoptions oa ON oa.order_id = o.id
		WHERE o.id = ?`, id).
		Scan(&o.ID, &o.Name, &o.ContainerTypeID, &o.ContainerName, &o.Mode, &o.Objective,
			&o.MaxContainers, &o.Revision, &o.Status, &o.Remark, &o.CreatedAt, &o.UpdatedAt, &adopted)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	if adopted.Valid {
		v := adopted.Int64
		o.AdoptedSetID = &v
	}

	items, err := s.GetOrderItems(id)
	if err != nil {
		return nil, err
	}
	o.Items = items
	o.ItemTypeCount = len(items)
	for _, it := range items {
		o.TotalQuantity += it.Quantity
	}
	return &o, nil
}

func (s *Store) GetOrderItems(orderID int64) ([]model.OrderItem, error) {
	rows, err := s.Reader.Query(`
		SELECT id, order_id, code, name, length_mm, width_mm, height_mm, quantity,
		       weight_g, value_minor, max_load_g, level_tag, orientations_json, priority,
		       group_code, unload_seq, sort_order
		FROM order_items WHERE order_id = ? ORDER BY sort_order ASC, id ASC`, orderID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]model.OrderItem, 0)
	for rows.Next() {
		var it model.OrderItem
		var wt, vm, ml sql.NullInt64
		var ojson string
		if err := rows.Scan(&it.ID, &it.OrderID, &it.Code, &it.Name, &it.LengthMm, &it.WidthMm, &it.HeightMm, &it.Quantity,
			&wt, &vm, &ml, &it.LevelTag, &ojson, &it.Priority, &it.GroupCode, &it.UnloadSeq, &it.SortOrder); err != nil {
			return nil, err
		}
		if wt.Valid {
			v := wt.Int64
			it.WeightG = &v
			it.WeightKg = model.GramsPtrToKgPtr(&v)
		}
		if vm.Valid {
			v := vm.Int64
			it.ValueMinor = &v
			it.Value = model.MinorPtrToValuePtr(&v)
		}
		if ml.Valid {
			v := ml.Int64
			it.MaxLoadG = &v
			it.MaxLoadKg = model.GramsPtrToKgPtr(&v)
		}
		_ = json.Unmarshal([]byte(ojson), &it.Orientations)
		it.Normalize()
		out = append(out, it)
	}
	return out, rows.Err()
}

func (s *Store) CreateOrder(o model.Order) (*model.Order, error) {
	now := nowUTC()
	if o.Mode == "" {
		o.Mode = "SINGLE"
	}
	if o.Objective == "" {
		o.Objective = "VOLUME"
	}
	if o.MaxContainers < 1 {
		o.MaxContainers = 1
	}
	tx, err := s.Writer.Begin()
	if err != nil {
		return nil, err
	}
	defer func() { _ = tx.Rollback() }()

	res, err := tx.Exec(`
		INSERT INTO orders(name, container_type_id, mode, objective, max_containers, revision, status, remark, created_at, updated_at)
		VALUES(?,?,?,?,?,1,'DRAFT',?,?,?)`,
		o.Name, o.ContainerTypeID, o.Mode, o.Objective, o.MaxContainers, o.Remark, now, now,
	)
	if err != nil {
		return nil, err
	}
	orderID, _ := res.LastInsertId()

	if err := insertOrderItemsTx(tx, orderID, o.Items); err != nil {
		return nil, err
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	s.AddAuditLog("CREATE_ORDER", "order", formatID(orderID), map[string]any{"name": o.Name, "items": len(o.Items)})
	return s.GetOrder(orderID)
}

func (s *Store) UpdateOrder(id int64, o model.Order) (*model.Order, error) {
	now := nowUTC()
	if o.Mode == "" {
		o.Mode = "SINGLE"
	}
	if o.Objective == "" {
		o.Objective = "VOLUME"
	}
	if o.MaxContainers < 1 {
		o.MaxContainers = 1
	}
	tx, err := s.Writer.Begin()
	if err != nil {
		return nil, err
	}
	defer func() { _ = tx.Rollback() }()

	var currentRev int
	if err := tx.QueryRow(`SELECT revision FROM orders WHERE id=?`, id).Scan(&currentRev); errors.Is(err, sql.ErrNoRows) {
		return nil, ErrNotFound
	} else if err != nil {
		return nil, err
	}
	if o.Revision > 0 && o.Revision != currentRev {
		return nil, &OrderRevisionConflictError{Expected: o.Revision, Current: currentRev}
	}

	res, err := tx.Exec(`
		UPDATE orders
		SET name=?, container_type_id=?, mode=?, objective=?, max_containers=?, revision=revision+1, remark=?, updated_at=?
		WHERE id=? AND revision=?`,
		o.Name, o.ContainerTypeID, o.Mode, o.Objective, o.MaxContainers, o.Remark, now, id, currentRev,
	)
	if err != nil {
		return nil, err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return nil, &OrderRevisionConflictError{Expected: currentRev, Current: currentRev + 1}
	}

	if o.Items != nil {
		if _, err := tx.Exec(`DELETE FROM order_items WHERE order_id=?`, id); err != nil {
			return nil, err
		}
		if err := insertOrderItemsTx(tx, id, o.Items); err != nil {
			return nil, err
		}
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	s.AddAuditLog("UPDATE_ORDER", "order", formatID(id), map[string]any{"name": o.Name})
	return s.GetOrder(id)
}

func (s *Store) DuplicateOrder(id int64) (*model.Order, error) {
	orig, err := s.GetOrder(id)
	if err != nil {
		return nil, err
	}
	copyOrder := model.Order{
		Name:            fmt.Sprintf("%s (副本)", orig.Name),
		ContainerTypeID: orig.ContainerTypeID,
		Mode:            orig.Mode,
		Objective:       orig.Objective,
		MaxContainers:   orig.MaxContainers,
		Remark:          orig.Remark,
		Items:           orig.Items,
	}
	return s.CreateOrder(copyOrder)
}

func (s *Store) DeleteOrder(id int64) error {
	res, err := s.Writer.Exec(`DELETE FROM orders WHERE id=?`, id)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return ErrNotFound
	}
	s.AddAuditLog("DELETE_ORDER", "order", formatID(id), nil)
	return nil
}

func (s *Store) UpdateOrderStatus(id int64, status string) error {
	_, err := s.Writer.Exec(`UPDATE orders SET status=?, updated_at=? WHERE id=?`, status, nowUTC(), id)
	return err
}

func insertOrderItemsTx(tx *sql.Tx, orderID int64, items []model.OrderItem) error {
	for i, raw := range items {
		it := raw
		it.Normalize()
		ojson, _ := json.Marshal(it.Orientations)
		_, err := tx.Exec(`
			INSERT INTO order_items(order_id, code, name, length_mm, width_mm, height_mm, quantity, weight_g, value_minor, max_load_g, level_tag, orientations_json, priority, group_code, unload_seq, sort_order)
			VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
			orderID, it.Code, it.Name, it.LengthMm, it.WidthMm, it.HeightMm, it.Quantity,
			it.WeightG, it.ValueMinor, it.MaxLoadG, it.LevelTag, string(ojson), it.Priority,
			it.GroupCode, it.UnloadSeq, i,
		)
		if err != nil {
			return err
		}
	}
	return nil
}
