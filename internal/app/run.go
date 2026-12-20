package app

import (
	"context"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/exec"
	"os/signal"
	"runtime"
	"sort"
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

	// 监听所有 IPv4 网卡，由操作系统分配空闲端口；不做客户端 IP 白名单过滤。
	listener, err := net.Listen("tcp4", "0.0.0.0:0")
	if err != nil {
		slog.Error("HTTP 监听启动失败", "err", err)
		os.Exit(1)
	}
	port := listener.Addr().(*net.TCPAddr).Port
	urls := serverURLs(port)

	httpSrv := &http.Server{
		Addr:              listener.Addr().String(),
		Handler:           api.NewRouter(srv, distFS),
		ReadHeaderTimeout: 10 * time.Second,
	}

	go func() {
		slog.Info("集装箱智能装箱系统 v2.0 已启动",
			"listen", listener.Addr().String(),
			"urls", urls,
			"db", cfg.Database.Path,
		)
		if cfg.OpenUI {
			openBrowser(urls[0])
		}
		if err := httpSrv.Serve(listener); err != nil && err != http.ErrServerClosed {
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

// serverURLs 返回本机回环地址和可用的局域网 IPv4 地址，方便其他设备访问。
func serverURLs(port int) []string {
	portText := fmt.Sprint(port)
	urls := []string{"http://127.0.0.1:" + portText}
	seen := map[string]struct{}{urls[0]: {}}

	addrs, err := net.InterfaceAddrs()
	if err != nil {
		return urls
	}
	var lanURLs []string
	for _, addr := range addrs {
		var ip net.IP
		switch value := addr.(type) {
		case *net.IPNet:
			ip = value.IP
		case *net.IPAddr:
			ip = value.IP
		}
		if ip == nil || ip.IsLoopback() {
			continue
		}
		ip = ip.To4()
		if ip == nil {
			continue
		}
		url := "http://" + net.JoinHostPort(ip.String(), portText)
		if _, exists := seen[url]; exists {
			continue
		}
		seen[url] = struct{}{}
		lanURLs = append(lanURLs, url)
	}
	sort.Strings(lanURLs)
	return append(urls, lanURLs...)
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
