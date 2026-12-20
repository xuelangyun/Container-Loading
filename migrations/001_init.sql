PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS container_types (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    code TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    length_mm INTEGER NOT NULL CHECK (length_mm > 0),
    width_mm INTEGER NOT NULL CHECK (width_mm > 0),
    height_mm INTEGER NOT NULL CHECK (height_mm > 0),
    door_width_mm INTEGER NOT NULL CHECK (door_width_mm > 0 AND door_width_mm <= width_mm),
    door_height_mm INTEGER NOT NULL CHECK (door_height_mm > 0 AND door_height_mm <= height_mm),
    loading_mode TEXT NOT NULL DEFAULT 'DOOR' CHECK (loading_mode IN ('DOOR','TOP')),
    max_weight_kg REAL NOT NULL CHECK (max_weight_kg > 0),
    is_builtin INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS cargo_templates (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    code TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    length_mm INTEGER NOT NULL CHECK (length_mm > 0),
    width_mm INTEGER NOT NULL CHECK (width_mm > 0),
    height_mm INTEGER NOT NULL CHECK (height_mm > 0),
    weight_kg REAL NOT NULL CHECK (weight_kg > 0),
    max_load_kg REAL CHECK (max_load_kg IS NULL OR max_load_kg >= 0),
    stack_class TEXT NOT NULL DEFAULT 'NORMAL' CHECK (stack_class IN ('BOTTOM','NORMAL','TOP')),
    allowed_orientations TEXT NOT NULL DEFAULT '["LWH","WLH"]',
    color TEXT NOT NULL DEFAULT '#3B82F6',
    remark TEXT DEFAULT '',
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS rule_sets (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL UNIQUE,
    config_json TEXT NOT NULL,
    is_default INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS orders (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    container_type_id INTEGER NOT NULL REFERENCES container_types(id),
    rule_set_id INTEGER NOT NULL REFERENCES rule_sets(id),
    mode TEXT NOT NULL DEFAULT 'SINGLE' CHECK (mode IN ('SINGLE','MULTI')),
    status TEXT NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT','SOLVING','SOLVED','ADOPTED')),
    adopted_set_id INTEGER REFERENCES solution_sets(id) ON DELETE SET NULL,
    remark TEXT DEFAULT '',
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS order_items (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
    item_code TEXT NOT NULL,
    name TEXT NOT NULL,
    length_mm INTEGER NOT NULL CHECK (length_mm > 0),
    width_mm INTEGER NOT NULL CHECK (width_mm > 0),
    height_mm INTEGER NOT NULL CHECK (height_mm > 0),
    weight_kg REAL NOT NULL CHECK (weight_kg > 0),
    max_load_kg REAL CHECK (max_load_kg IS NULL OR max_load_kg >= 0),
    quantity INTEGER NOT NULL CHECK (quantity > 0),
    stack_class TEXT NOT NULL DEFAULT 'NORMAL' CHECK (stack_class IN ('BOTTOM','NORMAL','TOP')),
    allowed_orientations TEXT NOT NULL DEFAULT '["LWH","WLH"]',
    priority TEXT NOT NULL DEFAULT 'NORMAL' CHECK (priority IN ('MUST','NORMAL')),
    group_code TEXT DEFAULT '',
    unload_seq INTEGER NOT NULL DEFAULT 1 CHECK (unload_seq >= 1),
    color TEXT NOT NULL DEFAULT '#3B82F6',
    UNIQUE(order_id, item_code)
);

CREATE TABLE IF NOT EXISTS solve_tasks (
    id TEXT PRIMARY KEY,
    order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
    status TEXT NOT NULL CHECK (status IN ('PENDING','RUNNING','COMPLETED','FAILED','CANCELLED')),
    objective TEXT NOT NULL DEFAULT 'UTILIZATION',
    time_budget_sec INTEGER NOT NULL DEFAULT 10,
    seed INTEGER NOT NULL DEFAULT 42,
    params_json TEXT NOT NULL DEFAULT '{}',
    progress_json TEXT DEFAULT '{}',
    set_id INTEGER REFERENCES solution_sets(id) ON DELETE SET NULL,
    error_msg TEXT DEFAULT '',
    started_at TEXT,
    finished_at TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS solution_sets (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
    task_id TEXT REFERENCES solve_tasks(id) ON DELETE SET NULL,
    source TEXT NOT NULL CHECK (source IN ('SOLVER','MANUAL','IMPORT')),
    parent_set_id INTEGER REFERENCES solution_sets(id) ON DELETE SET NULL,
    container_count INTEGER NOT NULL DEFAULT 1,
    avg_utilization REAL NOT NULL DEFAULT 0,
    unplaced_count INTEGER NOT NULL DEFAULT 0,
    must_unplaced INTEGER NOT NULL DEFAULT 0,
    error_count INTEGER NOT NULL DEFAULT 0,
    warning_count INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS plans (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    set_id INTEGER NOT NULL REFERENCES solution_sets(id) ON DELETE CASCADE,
    container_no INTEGER NOT NULL DEFAULT 1,
    container_snapshot_json TEXT NOT NULL,
    rules_snapshot_json TEXT NOT NULL,
    summary_json TEXT NOT NULL,
    step_count INTEGER NOT NULL DEFAULT 0,
    error_count INTEGER NOT NULL DEFAULT 0,
    warning_count INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE(set_id, container_no)
);

CREATE TABLE IF NOT EXISTS plan_placements (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    plan_id INTEGER NOT NULL REFERENCES plans(id) ON DELETE CASCADE,
    item_code TEXT NOT NULL,
    item_no INTEGER NOT NULL,
    x_mm INTEGER NOT NULL,
    y_mm INTEGER NOT NULL,
    z_mm INTEGER NOT NULL,
    l_mm INTEGER NOT NULL,
    w_mm INTEGER NOT NULL,
    h_mm INTEGER NOT NULL,
    orientation TEXT NOT NULL,
    weight_kg REAL NOT NULL,
    max_load_kg REAL,
    stack_class TEXT NOT NULL DEFAULT 'NORMAL',
    allowed_orientations TEXT NOT NULL DEFAULT '["LWH","WLH"]',
    priority TEXT NOT NULL DEFAULT 'NORMAL',
    group_code TEXT DEFAULT '',
    seq INTEGER NOT NULL,
    step INTEGER NOT NULL DEFAULT 1,
    unload_seq INTEGER NOT NULL DEFAULT 1,
    color TEXT NOT NULL DEFAULT '#3B82F6',
    UNIQUE(plan_id, seq),
    UNIQUE(plan_id, item_code, item_no)
);

CREATE TABLE IF NOT EXISTS plan_unplaced (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    set_id INTEGER NOT NULL REFERENCES solution_sets(id) ON DELETE CASCADE,
    item_code TEXT NOT NULL,
    quantity INTEGER NOT NULL,
    priority TEXT NOT NULL DEFAULT 'NORMAL',
    reason TEXT NOT NULL CHECK (reason IN ('NO_SPACE','OVER_WEIGHT','RULE_CONFLICT','UNREACHABLE'))
);

CREATE INDEX IF NOT EXISTS idx_order_items_order_id ON order_items(order_id);
CREATE INDEX IF NOT EXISTS idx_solution_sets_order_id ON solution_sets(order_id);
CREATE INDEX IF NOT EXISTS idx_plans_set_id ON plans(set_id);
CREATE INDEX IF NOT EXISTS idx_plan_placements_plan_id ON plan_placements(plan_id);
CREATE INDEX IF NOT EXISTS idx_plan_unplaced_set_id ON plan_unplaced(set_id);
CREATE INDEX IF NOT EXISTS idx_solve_tasks_order_id ON solve_tasks(order_id);
