package browser

import (
	"fmt"
	"path/filepath"
	"strings"

	"roo-dev/proc"
)

type ArgsConfig struct {
	Root              string
	Ports             proc.Ports
	UserDataDir       string
	Headless          bool
	LoadDevExtensions bool
	Product           string
}

const (
	// ProductID is the value the prebuilt browser expects for
	// --browseros-product (BROWSER_PRODUCT_ID in
	// packages/shared/src/constants/browser-interface.ts).
	ProductID = "browseros"

	// DefaultBrowserBinaryPath is the browser bundled inside Roo.app
	// (PATHS.DEFAULT_BROWSER_BINARY in packages/shared/src/constants/paths.ts).
	// Set ROO_BINARY to launch a different build.
	DefaultBrowserBinaryPath = "/Applications/Roo.app/Contents/Resources/Browser.app/Contents/MacOS/Roo Navigator"
)

// BinaryPath returns ROO_BINARY (or the BrowserOS-era BROWSEROS_BINARY) when
// set, otherwise the browser bundled inside Roo.app.
func BinaryPath() string {
	if override := strings.TrimSpace(proc.Getenv("BINARY")); override != "" {
		return override
	}
	return DefaultBrowserBinaryPath
}

// BuildArgs returns the Chromium command for non-WXT dev/test launches.
func BuildArgs(cfg ArgsConfig) []string {
	return buildArgs(cfg, BinaryPath())
}

func buildArgs(cfg ArgsConfig, binaryPath string) []string {
	product := cfg.Product
	if product == "" {
		product = ProductID
	}

	args := []string{binaryPath}

	if cfg.LoadDevExtensions {
		args = append(args, "--no-first-run", "--no-default-browser-check")
	}

	args = append(args,
		"--use-mock-keychain",
		"--show-component-extension-options",
		"--disable-browseros-server",
		"--browseros-dock-icon=dev",
		fmt.Sprintf("--browseros-product=%s", product),
	)

	if cfg.LoadDevExtensions {
		args = append(args, "--disable-browseros-extensions")
	} else {
		args = append(args, "--enable-logging=stderr")
	}

	if cfg.Headless {
		args = append(args, "--headless=new")
	}

	args = append(args,
		fmt.Sprintf("--remote-debugging-port=%d", cfg.Ports.CDP),
		fmt.Sprintf("--browseros-mcp-port=%d", cfg.Ports.Server),
		fmt.Sprintf("--browseros-extension-port=%d", cfg.Ports.Extension),
		fmt.Sprintf("--user-data-dir=%s", cfg.UserDataDir),
	)

	if cfg.LoadDevExtensions {
		agentExtDir := filepath.Join(cfg.Root, "apps/app/dist/chrome-mv3-dev")
		args = append(args, fmt.Sprintf("--load-extension=%s", agentExtDir))
		args = append(args, "chrome://newtab")
	}

	return args
}
