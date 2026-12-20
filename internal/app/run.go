package app

import (
	"context"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"os/exec"
	"os/signal"
	"runtime"
	"syscall"
	"time"

	"container-packing/internal/api"
	"container-packing/internal/config"
	"container-packing/internal/repository"
	"container-packing/internal/service"
	"container-packing/internal/task"
	"container-packing/web"
)

// Run 启动集装箱智能装箱系统 HTTP 服务并处理优雅关闭（供根目录 main.go 与 cmd/server/main.go 共用）。
func Run() {
	logger := slog.New(slog.NewTextHandler(os.Stdout, &slog.HandlerOptions{Level: slog.LevelInfo}))
	slog.SetDefault(logger)

	cfg := config.Load()

	store, err := repository.Open(cfg)
	if err != nil {
		slog.Error("数据库初始化失败", "err", err)
		os.Exit(1)
	}
	defer store.Close()

	// §16.5: 服务启动恢复中断的历史任务
	if recovered, err := store.RecoverInterruptedTasks(); err != nil {
		slog.Warn("恢复历史任务失败", "err", err)
	} else if recovered > 0 {
		slog.Info("已恢复中断的历史求解任务", "count", recovered)
	}

	taskMgr := task.NewManager(store, cfg.Solver)
	defer taskMgr.Shutdown()

	svc := service.NewPackingService(store)
	srv := &api.Server{
		Store:   store,
		Service: svc,
		Tasks:   taskMgr,
		Cfg:     cfg,
	}

	distFS, _ := web.StaticFS()

	addr := fmt.Sprintf("%s:%d", cfg.Server.Host, cfg.Server.Port)
	httpSrv := &http.Server{
		Addr:              addr,
		Handler:           api.NewRouter(srv, distFS),
		ReadHeaderTimeout: 10 * time.Second,
	}

	go func() {
		slog.Info("集装箱智能装箱系统 v2.0 已启动", "url", "http://"+addr, "db", cfg.Database.Path)
		if cfg.OpenUI {
			openBrowser("http://" + addr)
		}
		if err := httpSrv.ListenAndServe(); err != nil && err != http.ErrServerClosed {
			slog.Error("HTTP 服务异常退出", "err", err)
			os.Exit(1)
		}
	}()

	sigCh := make(chan os.Signal, 1)
	signal.Notify(sigCh, os.Interrupt, syscall.SIGTERM)
	<-sigCh

	slog.Info("正在优雅关闭服务...")
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	_ = httpSrv.Shutdown(ctx)
}

func openBrowser(url string) {
	var cmd *exec.Cmd
	switch runtime.GOOS {
	case "windows":
		cmd = exec.Command("rundll32", "url.dll,FileProtocolHandler", url)
	case "darwin":
		cmd = exec.Command("open", url)
	default:
		cmd = exec.Command("xdg-open", url)
	}
	_ = cmd.Start()
}
