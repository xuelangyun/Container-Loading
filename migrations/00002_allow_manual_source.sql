-- +goose NO TRANSACTION
-- +goose Up
-- 允许 solution_sets.source 记录 3D 手工微调来源 'MANUAL'（与 v2.0 规范及 DeriveSolution 对齐）
PRAGMA foreign_keys = OFF;
BEGIN TRANSACTION;

CREATE TABLE solution_sets_new (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
    order_revision INTEGER NOT NULL,
    task_id INTEGER REFERENCES solve_tasks(id) ON DELETE SET NULL,
    name TEXT NOT NULL,
    source TEXT NOT NULL DEFAULT 'SOLVER' CHECK(source IN ('SOLVER','IMPORT','DERIVED','MANUAL')),
    parent_set_id INTEGER REFERENCES solution_sets(id) ON DELETE SET NULL,
    schema_version TEXT NOT NULL DEFAULT '2.0',
    algorithm_version TEXT NOT NULL DEFAULT '2.0.0',
    input_snapshot_json TEXT NOT NULL,
    params_snapshot_json TEXT NOT NULL DEFAULT '{}',
    container_count INTEGER NOT NULL DEFAULT 0,
    total_placed INTEGER NOT NULL DEFAULT 0,
    total_unplaced INTEGER NOT NULL DEFAULT 0,
    must_unplaced INTEGER NOT NULL DEFAULT 0,
    total_utilization REAL NOT NULL DEFAULT 0,
    total_weight_g INTEGER NOT NULL DEFAULT 0,
    total_value_minor INTEGER NOT NULL DEFAULT 0,
    error_count INTEGER NOT NULL DEFAULT 0,
    warning_count INTEGER NOT NULL DEFAULT 0,
    fully_verified INTEGER NOT NULL DEFAULT 1,
    partial_result INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    UNIQUE(id, order_id)
);

INSERT INTO solution_sets_new (
    id, order_id, order_revision, task_id, name, source, parent_set_id,
    schema_version, algorithm_version, input_snapshot_json, params_snapshot_json,
    container_count, total_placed, total_unplaced, must_unplaced,
    total_utilization, total_weight_g, total_value_minor,
    error_count, warning_count, fully_verified, partial_result, created_at
)
SELECT
    id, order_id, order_revision, task_id, name, source, parent_set_id,
    schema_version, algorithm_version, input_snapshot_json, params_snapshot_json,
    container_count, total_placed, total_unplaced, must_unplaced,
    total_utilization, total_weight_g, total_value_minor,
    error_count, warning_count, fully_verified, partial_result, created_at
FROM solution_sets;

DROP TABLE solution_sets;
ALTER TABLE solution_sets_new RENAME TO solution_sets;
CREATE INDEX IF NOT EXISTS idx_solution_sets_order_id ON solution_sets(order_id);

COMMIT;
PRAGMA foreign_keys = ON;

-- +goose Down
PRAGMA foreign_keys = OFF;
BEGIN TRANSACTION;

CREATE TABLE solution_sets_old (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
    order_revision INTEGER NOT NULL,
    task_id INTEGER REFERENCES solve_tasks(id) ON DELETE SET NULL,
    name TEXT NOT NULL,
    source TEXT NOT NULL DEFAULT 'SOLVER' CHECK(source IN ('SOLVER','IMPORT','DERIVED')),
    parent_set_id INTEGER REFERENCES solution_sets(id) ON DELETE SET NULL,
    schema_version TEXT NOT NULL DEFAULT '2.0',
    algorithm_version TEXT NOT NULL DEFAULT '2.0.0',
    input_snapshot_json TEXT NOT NULL,
    params_snapshot_json TEXT NOT NULL DEFAULT '{}',
    container_count INTEGER NOT NULL DEFAULT 0,
    total_placed INTEGER NOT NULL DEFAULT 0,
    total_unplaced INTEGER NOT NULL DEFAULT 0,
    must_unplaced INTEGER NOT NULL DEFAULT 0,
    total_utilization REAL NOT NULL DEFAULT 0,
    total_weight_g INTEGER NOT NULL DEFAULT 0,
    total_value_minor INTEGER NOT NULL DEFAULT 0,
    error_count INTEGER NOT NULL DEFAULT 0,
    warning_count INTEGER NOT NULL DEFAULT 0,
    fully_verified INTEGER NOT NULL DEFAULT 1,
    partial_result INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    UNIQUE(id, order_id)
);

INSERT INTO solution_sets_old (
    id, order_id, order_revision, task_id, name, source, parent_set_id,
    schema_version, algorithm_version, input_snapshot_json, params_snapshot_json,
    container_count, total_placed, total_unplaced, must_unplaced,
    total_utilization, total_weight_g, total_value_minor,
    error_count, warning_count, fully_verified, partial_result, created_at
)
SELECT
    id, order_id, order_revision, task_id, name,
    CASE WHEN source = 'MANUAL' THEN 'DERIVED' ELSE source END,
    parent_set_id,
    schema_version, algorithm_version, input_snapshot_json, params_snapshot_json,
    container_count, total_placed, total_unplaced, must_unplaced,
    total_utilization, total_weight_g, total_value_minor,
    error_count, warning_count, fully_verified, partial_result, created_at
FROM solution_sets;

DROP TABLE solution_sets;
ALTER TABLE solution_sets_old RENAME TO solution_sets;
CREATE INDEX IF NOT EXISTS idx_solution_sets_order_id ON solution_sets(order_id);

COMMIT;
PRAGMA foreign_keys = ON;
