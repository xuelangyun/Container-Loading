package config

import (
	"encoding/json"
	"os"
	"runtime"
	"strconv"
)

const (
	AppVersion       = "2.0.0"
	AlgorithmVersion = "2.0.0"
	SchemaVersion    = "2.0"
)

type ServerConfig struct {
	Host             string `json:"host"`
	Port             int    `json:"port"`
	MaxRequestBodyMB int64  `json:"maxRequestBodyMb"`
}

type DatabaseConfig struct {
	Path                string `json:"path"`
	BusyTimeoutMs       int    `json:"busyTimeoutMs"`
	MaxReadConnections  int    `json:"maxReadConnections"`
	MaxWriteConnections int    `json:"maxWriteConnections"`
	JournalMode         string `json:"journalMode"`
	Synchronous         string `json:"synchronous"`
}

type SolverConfig struct {
	DefaultMode          string `json:"defaultMode"`
	DefaultObjective     string `json:"defaultObjective"`
	DefaultTimeBudgetSec int    `json:"defaultTimeBudgetSec"`
	MinTimeBudgetSec     int    `json:"minTimeBudgetSec"`
	MaxTimeBudgetSec     int    `json:"maxTimeBudgetSec"`
	MaxItemsPerContainer int    `json:"maxItemsPerContainer"`
	MaxConcurrentTasks   int    `json:"maxConcurrentTasks"`
	QueueCapacity        int    `json:"queueCapacity"`
	WorkerCount          int    `json:"workerCount"`
	BlockBuild           bool   `json:"blockBuild"`
	MaxItemsPerStep      int    `json:"maxItemsPerStep"`
}

type BackupConfig struct {
	Enabled   bool   `json:"enabled"`
	Directory string `json:"directory"`
	KeepCount int    `json:"keepCount"`
}

type Config struct {
	Server   ServerConfig   `json:"server"`
	Database DatabaseConfig `json:"database"`
	Solver   SolverConfig   `json:"solver"`
	Backup   BackupConfig   `json:"backup"`
	OpenUI   bool           `json:"openUi"`
}

func Default() Config {
	workers := runtime.NumCPU()
	if workers < 2 {
		workers = 2
	}
	return Config{
		Server: ServerConfig{
			Host:             "127.0.0.1",
			Port:             8080,
			MaxRequestBodyMB: 32,
		},
		Database: DatabaseConfig{
			Path:                "./data/packing.db",
			BusyTimeoutMs:       5000,
			MaxReadConnections:  8,
			MaxWriteConnections: 1,
			JournalMode:         "WAL",
			Synchronous:         "NORMAL",
		},
		Solver: SolverConfig{
			DefaultMode:          "SINGLE",
			DefaultObjective:     "VOLUME",
			DefaultTimeBudgetSec: 30,
			MinTimeBudgetSec:     1,
			MaxTimeBudgetSec:     300,
			MaxItemsPerContainer: 20000,
			MaxConcurrentTasks:   2,
			QueueCapacity:        100,
			WorkerCount:          workers,
			BlockBuild:           true,
			MaxItemsPerStep:      12,
		},
		Backup: BackupConfig{
			Enabled:   false,
			Directory: "./backups",
			KeepCount: 10,
		},
		OpenUI: true,
	}
}

func Load() Config {
	cfg := Default()
	if data, err := os.ReadFile("config.json"); err == nil {
		_ = json.Unmarshal(data, &cfg)
	}
	if v := os.Getenv("PACKING_HOST"); v != "" {
		cfg.Server.Host = v
	}
	if v := os.Getenv("PACKING_PORT"); v != "" {
		if p, err := strconv.Atoi(v); err == nil && p > 0 {
			cfg.Server.Port = p
		}
	}
	if v := os.Getenv("PACKING_DB"); v != "" {
		cfg.Database.Path = v
	}
	if v := os.Getenv("PACKING_BACKUP_DIR"); v != "" {
		cfg.Backup.Directory = v
	}
	if v := os.Getenv("PACKING_NO_OPEN"); v == "1" || v == "true" {
		cfg.OpenUI = false
	}
	if cfg.Solver.WorkerCount <= 0 {
		cfg.Solver.WorkerCount = runtime.NumCPU()
		if cfg.Solver.WorkerCount < 1 {
			cfg.Solver.WorkerCount = 1
		}
	}
	if cfg.Solver.MaxConcurrentTasks <= 0 {
		cfg.Solver.MaxConcurrentTasks = 2
	}
	if cfg.Solver.QueueCapacity <= 0 {
		cfg.Solver.QueueCapacity = 100
	}
	return cfg
}
