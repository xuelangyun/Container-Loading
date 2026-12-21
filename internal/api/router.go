package api

import (
	"compress/gzip"
	"io"
	"io/fs"
	"net/http"
	"path"
	"strings"

	"container-packing/internal/config"
	"container-packing/internal/repository"
	"container-packing/internal/service"
	"container-packing/internal/task"

	"github.com/go-chi/chi/v5"
	"github.com/go-chi/chi/v5/middleware"
)

type Server struct {
	Store      *repository.Store
	Service    *service.PackingService
	Tasks      *task.Manager
	Cfg        config.Config
	OnShutdown func()
}

// NewRouter 基于 chi 构建 v2.0 REST API 路由，挂载请求 ID、CORS、体积限制、Gzip（跳过 SSE）及嵌入式 SPA 回退。
func NewRouter(srv *Server, webFS fs.FS) http.Handler {
	r := chi.NewRouter()
	r.Use(middleware.RequestID)
	r.Use(middleware.RealIP)
	r.Use(middleware.Recoverer)
	r.Use(corsMiddleware)
	r.Use(bodyLimitMiddleware(srv.Cfg.Server.MaxRequestBodyMB * 1024 * 1024))
	r.Use(gzipSkipSSEMiddleware)

	r.Route("/api/v1", func(r chi.Router) {
		// 健康检查与版本
		r.Get("/health", srv.handleHealth)
		r.Get("/version", srv.handleVersion)

		// 箱型管理（v2.0 路径：/container-types）
		r.Route("/container-types", func(r chi.Router) {
			r.Get("/", srv.handleListContainers)
			r.Post("/", srv.handleCreateContainer)
			r.Put("/{id}", srv.handleUpdateContainer)
			r.Delete("/{id}", srv.handleDeleteContainer)
		})

		// 货物模板管理
		r.Route("/cargo-templates", func(r chi.Router) {
			r.Get("/", srv.handleListTemplates)
			r.Post("/", srv.handleCreateTemplate)
			r.Put("/{id}", srv.handleUpdateTemplate)
			r.Delete("/{id}", srv.handleDeleteTemplate)
		})

		// 规则与系统配置
		r.Get("/settings/rules", srv.handleGetRules)
		r.Put("/settings/rules", srv.handleUpdateRules)
		r.Get("/settings", srv.handleGetSettings)
		r.Put("/settings", srv.handleUpdateSettings)

		// 订单管理
		r.Route("/orders", func(r chi.Router) {
			r.Get("/", srv.handleListOrders)
			r.Post("/", srv.handleCreateOrder)
			r.Get("/{id}", srv.handleGetOrder)
			r.Put("/{id}", srv.handleUpdateOrder)
			r.Delete("/{id}", srv.handleDeleteOrder)
			r.Post("/{id}/duplicate", srv.handleDuplicateOrder)
			r.Post("/{id}/precheck", srv.handlePrecheckOrder)
			r.Post("/{id}/solve", srv.handleSubmitSolve)
			r.Get("/{id}/solutions", srv.handleListSolutions)
			r.Post("/{id}/adopt/{setId}", srv.handleAdoptSolution)
			r.Delete("/{id}/adoption", srv.handleCancelAdoption)
			r.Post("/{id}/solutions/import", srv.handleImportSolution)
		})

		// 求解任务与 SSE
		r.Route("/tasks", func(r chi.Router) {
			r.Get("/", srv.handleListTasks)
			r.Get("/{id}", srv.handleGetTask)
			r.Get("/{id}/events", srv.handleTaskEvents)
			r.Post("/{id}/cancel", srv.handleCancelTask)
		})

		// 独立校验接口
		r.Post("/validate", srv.handleValidatePlan)
		r.Post("/validate/placement", srv.handleValidatePlacement)

		// 方案组管理
		r.Route("/solutions", func(r chi.Router) {
			r.Get("/{id}", srv.handleGetSolution)
			r.Delete("/{id}", srv.handleDeleteSolution)
			r.Post("/{id}/validate", srv.handleRevalidateSolution)
			r.Post("/{id}/derive", srv.handleDeriveSolution)
			r.Get("/{id}/export", srv.handleExportSolution)
		})

		// 单箱方案与装载步骤
		r.Route("/plans", func(r chi.Router) {
			r.Get("/{id}", srv.handleGetPlan)
			r.Get("/{id}/placements", srv.handleGetPlanPlacements)
			r.Get("/{id}/steps", srv.handleGetPlanSteps)
			r.Get("/{id}/export", srv.handleExportPlan)
		})

		// 审计日志、热备份与安全退出
		r.Get("/audit-logs", srv.handleListAuditLogs)
		r.Post("/admin/backup", srv.handleCreateBackup)
		r.Get("/admin/backups", srv.handleListBackups)
		r.Post("/admin/shutdown", srv.handleShutdown)
	})

	// 禁止不存在的 API 路由回退到 index.html（§21.5）
	r.HandleFunc("/api/*", func(w http.ResponseWriter, r *http.Request) {
		writeError(w, r, http.StatusNotFound, "NOT_FOUND", "API 路径不存在", nil)
	})

	// 嵌入式前端静态资源 + SPA 回退
	if webFS != nil {
		fileServer := http.FileServer(http.FS(webFS))
		r.Get("/*", func(w http.ResponseWriter, r *http.Request) {
			clean := strings.TrimPrefix(path.Clean(r.URL.Path), "/")
			if clean == "" || clean == "." {
				clean = "index.html"
			}
			if _, err := fs.Stat(webFS, clean); err == nil {
				fileServer.ServeHTTP(w, r)
				return
			}
			// SPA fallback to index.html
			if data, err := fs.ReadFile(webFS, "index.html"); err == nil {
				w.Header().Set("Content-Type", "text/html; charset=utf-8")
				_, _ = w.Write(data)
				return
			}
			http.NotFound(w, r)
		})
	}

	return r
}

func corsMiddleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		origin := r.Header.Get("Origin")
		if origin != "" {
			w.Header().Set("Access-Control-Allow-Origin", origin)
			w.Header().Set("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS")
			w.Header().Set("Access-Control-Allow-Headers", "Content-Type, Authorization, X-Request-ID")
		}
		if r.Method == http.MethodOptions {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		next.ServeHTTP(w, r)
	})
}

func bodyLimitMiddleware(maxBytes int64) func(http.Handler) http.Handler {
	if maxBytes <= 0 {
		maxBytes = 32 * 1024 * 1024
	}
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.Body != nil {
				r.Body = http.MaxBytesReader(w, r.Body, maxBytes)
			}
			next.ServeHTTP(w, r)
		})
	}
}

type gzipResponseWriter struct {
	io.Writer
	http.ResponseWriter
}

func (g *gzipResponseWriter) Write(b []byte) (int, error) {
	return g.Writer.Write(b)
}

func gzipSkipSSEMiddleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// §14.9：默认不对 SSE 使用 gzip，避免缓冲
		if strings.HasSuffix(r.URL.Path, "/events") || !strings.Contains(r.Header.Get("Accept-Encoding"), "gzip") {
			next.ServeHTTP(w, r)
			return
		}
		w.Header().Set("Content-Encoding", "gzip")
		gz := gzip.NewWriter(w)
		defer gz.Close()
		next.ServeHTTP(&gzipResponseWriter{Writer: gz, ResponseWriter: w}, r)
	})
}
