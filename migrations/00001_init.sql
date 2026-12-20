-- +goose Up
-- 集装箱智能装箱系统 v2.0 数据库初始化脚本（15张核心表）

CREATE TABLE IF NOT EXISTS container_types (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL UNIQUE,
    length_mm INTEGER NOT NULL CHECK(length_mm > 0),
    width_mm INTEGER NOT NULL CHECK(width_mm > 0),
    height_mm INTEGER NOT NULL CHECK(height_mm > 0),
    door_width_mm INTEGER NOT NULL CHECK(door_width_mm > 0),
    door_height_mm INTEGER NOT NULL CHECK(door_height_mm > 0),
    max_weight_g INTEGER NOT NULL CHECK(max_weight_g > 0),
    loading_mode TEXT NOT NULL DEFAULT 'DOOR',
    builtin INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS rule_sets (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL UNIQUE,
    version INTEGER NOT NULL DEFAULT 1,
    is_default INTEGER NOT NULL DEFAULT 0,
    config_json TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS app_settings (
    key TEXT PRIMARY KEY,
    value_json TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS cargo_templates (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    code TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    length_mm INTEGER NOT NULL CHECK(length_mm > 0),
    width_mm INTEGER NOT NULL CHECK(width_mm > 0),
    height_mm INTEGER NOT NULL CHECK(height_mm > 0),
    weight_g INTEGER CHECK(weight_g IS NULL OR weight_g >= 0),
    max_load_g INTEGER CHECK(max_load_g IS NULL OR max_load_g >= 0),
    value_minor INTEGER CHECK(value_minor IS NULL OR value_minor >= 0),
    level_tag TEXT NOT NULL DEFAULT 'ANY' CHECK(level_tag IN ('ANY','TOP','BOTTOM')),
    priority TEXT NOT NULL DEFAULT 'NORMAL' CHECK(priority IN ('MUST','NORMAL')),
    orientations_json TEXT NOT NULL DEFAULT '["xyz","xzy","yxz","yzx","zxy","zyx"]',
    group_code TEXT NOT NULL DEFAULT '',
    remark TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS orders (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    container_type_id INTEGER NOT NULL REFERENCES container_types(id),
    mode TEXT NOT NULL DEFAULT 'SINGLE' CHECK(mode IN ('SINGLE','MULTI')),
    objective TEXT NOT NULL DEFAULT 'VOLUME' CHECK(objective IN ('VOLUME','VALUE')),
    max_containers INTEGER NOT NULL DEFAULT 1 CHECK(max_containers >= 1),
    revision INTEGER NOT NULL DEFAULT 1 CHECK(revision >= 1),
    status TEXT NOT NULL DEFAULT 'DRAFT' CHECK(status IN ('DRAFT','SOLVING','SOLVED','ADOPTED','ARCHIVED')),
    remark TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS order_items (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
    code TEXT NOT NULL,
    name TEXT NOT NULL,
    length_mm INTEGER NOT NULL CHECK(length_mm > 0),
    width_mm INTEGER NOT NULL CHECK(width_mm > 0),
    height_mm INTEGER NOT NULL CHECK(height_mm > 0),
    quantity INTEGER NOT NULL CHECK(quantity > 0),
    weight_g INTEGER CHECK(weight_g IS NULL OR weight_g >= 0),
    value_minor INTEGER CHECK(value_minor IS NULL OR value_minor >= 0),
    max_load_g INTEGER CHECK(max_load_g IS NULL OR max_load_g >= 0),
    level_tag TEXT NOT NULL DEFAULT 'ANY' CHECK(level_tag IN ('ANY','TOP','BOTTOM')),
    orientations_json TEXT NOT NULL DEFAULT '["xyz","xzy","yxz","yzx","zxy","zyx"]',
    priority TEXT NOT NULL DEFAULT 'NORMAL' CHECK(priority IN ('MUST','NORMAL')),
    group_code TEXT NOT NULL DEFAULT '',
    unload_seq INTEGER NOT NULL DEFAULT 0,
    sort_order INTEGER NOT NULL DEFAULT 0,
    UNIQUE(order_id, code)
);

CREATE INDEX IF NOT EXISTS idx_order_items_order_id ON order_items(order_id);

CREATE TABLE IF NOT EXISTS solve_tasks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
    order_revision INTEGER NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('PENDING','RUNNING','CANCELING','SUCCEEDED','CANCELED','FAILED')),
    algorithm_version TEXT NOT NULL,
    seed TEXT NOT NULL,
    params_json TEXT NOT NULL,
    input_snapshot_json TEXT NOT NULL,
    progress_json TEXT NOT NULL DEFAULT '{}',
    error_code TEXT NOT NULL DEFAULT '',
    error_message TEXT NOT NULL DEFAULT '',
    stop_reason TEXT NOT NULL DEFAULT '',
    result_set_id INTEGER,
    created_at TEXT NOT NULL,
    started_at TEXT,
    finished_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_solve_tasks_order_id ON solve_tasks(order_id);
CREATE INDEX IF NOT EXISTS idx_solve_tasks_status ON solve_tasks(status);

CREATE TABLE IF NOT EXISTS solution_sets (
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

CREATE INDEX IF NOT EXISTS idx_solution_sets_order_id ON solution_sets(order_id);

CREATE TABLE IF NOT EXISTS order_adoptions (
    order_id INTEGER PRIMARY KEY REFERENCES orders(id) ON DELETE CASCADE,
    set_id INTEGER NOT NULL UNIQUE,
    adopted_at TEXT NOT NULL,
    FOREIGN KEY (set_id, order_id) REFERENCES solution_sets(id, order_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS plans (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    set_id INTEGER NOT NULL REFERENCES solution_sets(id) ON DELETE CASCADE,
    container_no INTEGER NOT NULL CHECK(container_no >= 1),
    utilization REAL NOT NULL DEFAULT 0,
    placed_count INTEGER NOT NULL DEFAULT 0,
    step_count INTEGER NOT NULL DEFAULT 0,
    total_weight_g INTEGER NOT NULL DEFAULT 0,
    weight_utilization REAL NOT NULL DEFAULT 0,
    cog_x_mm REAL,
    cog_y_mm REAL,
    cog_z_mm REAL,
    error_count INTEGER NOT NULL DEFAULT 0,
    warning_count INTEGER NOT NULL DEFAULT 0,
    fully_verified INTEGER NOT NULL DEFAULT 1,
    UNIQUE(set_id, container_no)
);

CREATE INDEX IF NOT EXISTS idx_plans_set_id ON plans(set_id);

CREATE TABLE IF NOT EXISTS plan_placements (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    set_id INTEGER NOT NULL REFERENCES solution_sets(id) ON DELETE CASCADE,
    plan_id INTEGER NOT NULL REFERENCES plans(id) ON DELETE CASCADE,
    item_uid TEXT NOT NULL,
    item_code TEXT NOT NULL,
    item_no INTEGER NOT NULL CHECK(item_no >= 1),
    x_mm INTEGER NOT NULL,
    y_mm INTEGER NOT NULL,
    z_mm INTEGER NOT NULL,
    l_mm INTEGER NOT NULL CHECK(l_mm > 0),
    w_mm INTEGER NOT NULL CHECK(w_mm > 0),
    h_mm INTEGER NOT NULL CHECK(h_mm > 0),
    orient TEXT NOT NULL CHECK(orient IN ('xyz','xzy','yxz','yzx','zxy','zyx')),
    weight_g INTEGER,
    max_load_g INTEGER,
    value_minor INTEGER,
    level_tag TEXT NOT NULL CHECK(level_tag IN ('ANY','TOP','BOTTOM')),
    priority TEXT NOT NULL CHECK(priority IN ('MUST','NORMAL')),
    group_code TEXT NOT NULL DEFAULT '',
    unload_seq INTEGER NOT NULL DEFAULT 0,
    seq INTEGER NOT NULL CHECK(seq >= 1),
    step INTEGER NOT NULL CHECK(step >= 1),
    UNIQUE(plan_id, seq),
    UNIQUE(set_id, item_code, item_no)
);

CREATE INDEX IF NOT EXISTS idx_plan_placements_plan_id ON plan_placements(plan_id);
CREATE INDEX IF NOT EXISTS idx_plan_placements_set_id ON plan_placements(set_id);

CREATE TABLE IF NOT EXISTS solution_unplaced (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    set_id INTEGER NOT NULL REFERENCES solution_sets(id) ON DELETE CASCADE,
    item_code TEXT NOT NULL,
    item_name TEXT NOT NULL DEFAULT '',
    quantity INTEGER NOT NULL CHECK(quantity > 0),
    priority TEXT NOT NULL DEFAULT 'NORMAL',
    reason_code TEXT NOT NULL,
    reason_message TEXT NOT NULL DEFAULT '',
    proven_impossible INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_solution_unplaced_set_id ON solution_unplaced(set_id);

CREATE TABLE IF NOT EXISTS plan_issues (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    set_id INTEGER NOT NULL REFERENCES solution_sets(id) ON DELETE CASCADE,
    plan_id INTEGER REFERENCES plans(id) ON DELETE CASCADE,
    code TEXT NOT NULL,
    level TEXT NOT NULL CHECK(level IN ('ERROR','WARNING')),
    item_ids_json TEXT NOT NULL DEFAULT '[]',
    message TEXT NOT NULL,
    details_json TEXT NOT NULL DEFAULT '{}'
);

CREATE INDEX IF NOT EXISTS idx_plan_issues_set_id ON plan_issues(set_id);
CREATE INDEX IF NOT EXISTS idx_plan_issues_plan_id ON plan_issues(plan_id);

CREATE TABLE IF NOT EXISTS audit_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    action TEXT NOT NULL,
    entity_type TEXT NOT NULL,
    entity_id TEXT NOT NULL DEFAULT '',
    detail_json TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_audit_logs_created_at ON audit_logs(created_at);

CREATE TABLE IF NOT EXISTS backup_records (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    file_path TEXT NOT NULL,
    size_bytes INTEGER NOT NULL DEFAULT 0,
    integrity_ok INTEGER NOT NULL DEFAULT 0,
    trigger_type TEXT NOT NULL DEFAULT 'MANUAL',
    created_at TEXT NOT NULL
);

-- +goose Down
DROP TABLE IF EXISTS backup_records;
DROP TABLE IF EXISTS audit_logs;
DROP TABLE IF EXISTS plan_issues;
DROP TABLE IF EXISTS solution_unplaced;
DROP TABLE IF EXISTS plan_placements;
DROP TABLE IF EXISTS plans;
DROP TABLE IF EXISTS order_adoptions;
DROP TABLE IF EXISTS solution_sets;
DROP TABLE IF EXISTS solve_tasks;
DROP TABLE IF EXISTS order_items;
DROP TABLE IF EXISTS orders;
DROP TABLE IF EXISTS cargo_templates;
DROP TABLE IF EXISTS app_settings;
DROP TABLE IF EXISTS rule_sets;
DROP TABLE IF EXISTS container_types;
