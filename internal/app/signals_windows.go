//go:build windows

package app

import (
	"os"
	"syscall"
)

func terminationSignals() []os.Signal {
	// Windows 控制台关闭事件由 Go 运行时转换为 SIGTERM。
	return []os.Signal{os.Interrupt, syscall.SIGTERM}
}
