package web

import (
	"embed"
	"io/fs"
)

//go:embed all:dist
var distFS embed.FS

func StaticFS() (fs.FS, error) {
	return fs.Sub(distFS, "dist")
}
