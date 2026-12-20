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

// Run 启动 HTTP 服务；收到 Ctrl+C 或控制台关闭信号时执行优雅退出。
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

	distFS, err := web.StaticFS()
	if err != nil {
		slog.Error("读取内嵌前端资源失败", "err", err)
		return
	}

	// 监听所有 IPv4 网卡，由操作系统分配空闲端口；不做客户端 IP 白名单过滤。
	listener, err := net.Listen("tcp4", "0.0.0.0:0")
	if err != nil {
		slog.Error("HTTP 监听启动失败", "err", err)
		return
	}
	defer listener.Close()

	port := listener.Addr().(*net.TCPAddr).Port
	urls := serverURLs(port)
	httpSrv := &http.Server{
		Addr:              listener.Addr().String(),
		Handler:           api.NewRouter(srv, distFS),
		ReadHeaderTimeout: 10 * time.Second,
	}

	serveErr := make(chan error, 1)
	go func() {
		serveErr <- httpSrv.Serve(listener)
	}()

	slog.Info("集装箱智能装箱系统已启动",
		"listen", listener.Addr().String(),
		"urls", urls,
		"db", cfg.Database.Path,
	)
	fmt.Println()
	fmt.Println("浏览器正在打开本机页面；也可以复制上方地址访问。")
	fmt.Println("关闭此命令行窗口或按 Ctrl+C，程序将保存状态并正常退出。")
	fmt.Println()

	if cfg.OpenUI {
		if err := openBrowser(urls[0]); err != nil {
			slog.Warn("自动打开浏览器失败，请手动访问上方地址", "err", err)
		}
	}

	sigCh := make(chan os.Signal, 1)
	signal.Notify(sigCh, os.Interrupt, syscall.SIGTERM)
	defer signal.Stop(sigCh)

	select {
	case sig := <-sigCh:
		slog.Info("收到退出信号，正在优雅关闭...", "signal", sig.String())
	case err := <-serveErr:
		if err != nil && err != http.ErrServerClosed {
			slog.Error("HTTP 服务异常退出", "err", err)
		}
	}

	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	if err := httpSrv.Shutdown(ctx); err != nil {
		slog.Warn("HTTP 服务优雅关闭超时，强制关闭连接", "err", err)
		_ = httpSrv.Close()
	}
	slog.Info("HTTP 服务已关闭")
}

// serverURLs 返回本机回环地址和可用的局域网 IPv4 地址。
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

// openBrowser 使用系统默认浏览器打开本机页面。
func openBrowser(url string) error {
	var cmd *exec.Cmd
	switch runtime.GOOS {
	case "windows":
		cmd = exec.Command("rundll32", "url.dll,FileProtocolHandler", url)
	case "darwin":
		cmd = exec.Command("open", url)
	default:
		cmd = exec.Command("xdg-open", url)
	}
	if err := cmd.Start(); err != nil {
		return err
	}
	return cmd.Process.Release()
}
