package cmd

import (
	"context"
	"fmt"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"time"

	"roo-dev/browser"
	"roo-dev/proc"

	"github.com/spf13/cobra"
)

var watchCmd = &cobra.Command{
	Use:   "watch",
	Short: "Start the dev environment with process supervision",
	Long:  "Starts the agent (WXT HMR or static), waits for CDP, then starts the server.",
	RunE:  runWatch,
}

var (
	watchNew    bool
	watchManual bool
)

const (
	watchRunLockMode = "watch"
	// Three managed child groups can each take up to eight seconds to stop.
	// Leave room for that cleanup before a replacement watcher gives up.
	watchShutdownTimeout = 30 * time.Second
)

func init() {
	watchCmd.Flags().BoolVar(&watchNew, "new", false, "Use random available ports in 9000-9999 and a fresh browser profile")
	watchCmd.Flags().BoolVar(&watchManual, "manual", false, "Build agent statically instead of WXT HMR mode")
	rootCmd.AddCommand(watchCmd)
}

func runWatch(cmd *cobra.Command, args []string) error {
	mode := watchMode()

	root, err := proc.FindMonorepoRoot()
	if err != nil {
		return err
	}

	defaultPorts, err := resolveWatchDefaultPorts(root)
	if err != nil {
		return err
	}
	p := defaultPorts
	var reservations *proc.PortReservations
	userDataDir, err := proc.DefaultDevUserDataDir(root)
	if err != nil {
		return err
	}
	stateKey, stateDir, err := resolveWatchStateDir()
	if err != nil {
		return err
	}
	var runLock *proc.WatchRunLock
	defer func() {
		// The ownership lock outlives all managed children, including shutdown.
		if err := runLock.Close(); err != nil {
			proc.LogMsgf(proc.TagInfo, "Warning: closing run lock: %v", err)
		}
	}()
	defer func() { reservations.ReleaseAll() }()
	acquireRunLock := func(ports proc.Ports) error {
		lock, stopped, err := proc.AcquireWatchRunLock(proc.WatchRunIdentity{
			// All watch variants share one owner so they cannot supervise the same profile concurrently.
			Mode:    watchRunLockMode,
			Profile: userDataDir,
			Ports:   ports,
		}, watchShutdownTimeout)
		if err != nil {
			return err
		}
		runLock = lock
		if stopped {
			proc.LogMsgf(proc.TagInfo, "Stopped existing dev watch for profile %s", userDataDir)
		}
		return nil
	}

	if watchNew {
		proc.LogMsg(proc.TagInfo, "Selecting random available ports...")
		p, reservations, err = proc.ResolveWatchPorts(true)
		if err != nil {
			return err
		}

		dir, err := os.MkdirTemp("", proc.DevTempPrefix)
		if err != nil {
			return fmt.Errorf("creating temp dir: %w", err)
		}
		userDataDir = dir
		proc.LogMsgf(proc.TagInfo, "Created fresh profile: %s", userDataDir)
		if err := acquireRunLock(p); err != nil {
			return err
		}
	} else {
		if err := os.MkdirAll(userDataDir, 0o755); err != nil {
			return fmt.Errorf("creating user-data dir: %w", err)
		}
		if err := acquireRunLock(p); err != nil {
			return err
		}
		proc.LogMsg(proc.TagInfo, "Killing processes on preferred ports...")
		if err := proc.KillPortsAndWait(defaultPorts, 3*time.Second); err != nil {
			return err
		}
		proc.LogMsg(proc.TagInfo, "Ports cleared")
		killedBrowsers, err := proc.KillBrowserProcessesForUserDataDirs([]string{userDataDir}, 3*time.Second)
		if err != nil {
			return err
		}
		if killedBrowsers > 0 {
			proc.LogMsgf(proc.TagInfo, "Stopped %d browser process(es) for profile %s", killedBrowsers, userDataDir)
		}

		p, reservations, err = proc.ResolveWatchPortsWithDefaults(defaultPorts, false)
		if err != nil {
			return err
		}
		if p != defaultPorts {
			proc.LogMsgf(proc.TagInfo,
				"Preferred ports unavailable, using fallback ports: CDP=%d Server=%d Extension=%d",
				p.CDP, p.Server, p.Extension)
		}
	}
	if err := runDevSetup(cmd.Context(), root); err != nil {
		return err
	}

	fmt.Println()
	proc.LogMsgf(proc.TagInfo, "Mode: %s", proc.BoldColor.Sprint(mode))
	proc.LogMsgf(proc.TagInfo, "Ports: CDP=%d Server=%d Extension=%d", p.CDP, p.Server, p.Extension)
	proc.LogMsgf(proc.TagInfo, "Profile: %s", userDataDir)
	proc.LogMsg(proc.TagInfo, proc.DimColor.Sprint("Press Ctrl+C to stop, double Ctrl+C to force kill"))
	fmt.Println()

	env := buildWatchEnvWithResolvedState(p, userDataDir, stateKey, stateDir)

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	sigCh := make(chan os.Signal, 2)
	signal.Notify(sigCh, syscall.SIGINT, syscall.SIGTERM, syscall.SIGQUIT)

	var wg sync.WaitGroup
	procs, err := startRooWatch(ctx, &wg, root, env, p, reservations, userDataDir, watchManual)
	if err != nil {
		return err
	}

	<-sigCh
	fmt.Println()
	proc.LogMsg(proc.TagInfo, proc.WarnColor.Sprint("Shutting down (Ctrl+C again to force)..."))
	cancel()

	go func() {
		<-sigCh
		fmt.Println()
		proc.LogMsg(proc.TagInfo, proc.ErrorColor.Sprint("Force killing all processes..."))
		for _, p := range procs {
			p.ForceKill()
		}
		os.Exit(1)
	}()

	for _, p := range procs {
		p.Stop()
	}
	wg.Wait()
	proc.LogMsg(proc.TagInfo, "All processes stopped")
	return nil
}

// watchMode resolves the user-facing mode label for logs.
func watchMode() string {
	if watchManual {
		return "manual"
	}
	return "watch"
}

// resolveWatchDefaultPorts picks preferred watch ports from the env example.
func resolveWatchDefaultPorts(root string) (proc.Ports, error) {
	return resolveTargetPorts(root, "")
}

// buildWatchEnv forwards the dev profile and state root into WXT's Chromium launcher config.
func buildWatchEnv(p proc.Ports, userDataDir string) ([]string, error) {
	stateKey, stateDir, err := resolveWatchStateDir()
	if err != nil {
		return nil, err
	}
	return buildWatchEnvWithResolvedState(p, userDataDir, stateKey, stateDir), nil
}

// buildWatchEnvWithResolvedState forwards the state root resolved once per run,
// so Chromium and every sidecar share the same installation.json.
func buildWatchEnvWithResolvedState(p proc.Ports, userDataDir string, stateKey string, stateDir string) []string {
	env := proc.BuildEnv(p, "development")
	env = replaceEnvValue(env, stateKey, stateDir)
	// The browser reads its state dir from BROWSEROS_DIR, not ROO_DIR.
	env = replaceEnvValue(env, proc.BrowserStateDirEnv, stateDir)
	return append(env, fmt.Sprintf("%sUSER_DATA_DIR=%s", proc.EnvPrefix, userDataDir))
}

// resolveWatchStateDir selects the server state root: an explicit ROO_DIR (or
// BrowserOS-era BROWSEROS_DIR) override wins, otherwise the shared dev directory
// under the home folder. A ~/.browseros-dev left by older checkouts is renamed
// to ~/.roo-dev once; if that rename fails the old directory keeps being used.
func resolveWatchStateDir() (string, string, error) {
	key := proc.EnvPrefix + "DIR"
	if override := strings.TrimSpace(proc.Getenv("DIR")); override != "" {
		absolute, err := filepath.Abs(expandTilde(override))
		if err != nil {
			return "", "", fmt.Errorf("resolve %s: %w", key, err)
		}
		return key, absolute, nil
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return "", "", fmt.Errorf("resolve %s default: %w", key, err)
	}
	moved, err := proc.MigrateStateDir(home, devDirName)
	if err != nil {
		proc.LogMsgf(proc.TagInfo, "Could not move %s to %s, still using it: %v", proc.LegacyDevStateDirName, devDirName, err)
	} else if moved {
		proc.LogMsgf(proc.TagInfo, "Moved %s to %s", proc.LegacyDevStateDirName, devDirName)
	}
	return key, proc.ResolveStateDir(home, devDirName), nil
}

func replaceEnvValue(env []string, key string, value string) []string {
	prefix := key + "="
	result := make([]string, 0, len(env)+1)
	for _, entry := range env {
		if !strings.HasPrefix(entry, prefix) {
			result = append(result, entry)
		}
	}
	return append(result, prefix+value)
}

// startRooWatch supervises the agent extension plus server dev pair.
func startRooWatch(ctx context.Context, wg *sync.WaitGroup, root string, env []string, p proc.Ports, reservations *proc.PortReservations, userDataDir string, manual bool) ([]*proc.ManagedProc, error) {
	var procs []*proc.ManagedProc
	agentDir := filepath.Join(root, "apps/app")

	if manual {
		proc.LogMsg(proc.TagBuild, "Building agent (dev)...")
		if err := proc.RunBlocking(ctx, agentDir, proc.TagBuild,
			"bun", "--env-file=../../.env.development", "wxt", "build", "--mode", "development"); err != nil {
			return nil, fmt.Errorf("agent build failed: %w", err)
		}
		proc.LogMsg(proc.TagBuild, "agent built")

		reservations.ReleaseCDP()
		procs = append(procs, proc.StartManaged(ctx, wg, rooManualProcConfig(root, env, p, userDataDir)))
	} else {
		reservations.ReleaseCDP()
		procs = append(procs, proc.StartManaged(ctx, wg, proc.ProcConfig{
			Tag:     proc.TagAgent,
			Dir:     agentDir,
			Env:     env,
			Restart: true,
			Cmd:     []string{"bun", "--env-file=../../.env.development", "wxt"},
		}))

		// Plain-URL preview of the extension pages. Static-serves the
		// `dist/chrome-mv3-dev` directory that `wxt` writes to, so
		// agent-browser (or any regular browser) can open the app pages
		// via http://127.0.0.1:5175/app.html (for example the onboarding
		// flow at /app.html#/onboarding) without installing the extension.
		// The served HTML references wxt's Vite dev server for its module
		// and HMR client URLs, so live-reload still works on this URL.
		procs = append(procs, proc.StartManaged(ctx, wg, proc.ProcConfig{
			Tag:     proc.TagWeb,
			Dir:     agentDir,
			Env:     env,
			Restart: true,
			Cmd:     []string{"bun", "run", "dev:web"},
		}))
	}

	waitForCDP(ctx, p.CDP)

	sidecarPath := watchSidecarConfigPath(userDataDir, "roo-server")
	reservations.ReleaseServer()
	reservations.ReleaseExtension()
	procs = append(procs, proc.StartManaged(ctx, wg, proc.ProcConfig{
		Tag:     proc.TagServer,
		Dir:     filepath.Join(root, "apps/server"),
		Env:     env,
		Restart: true,
		Cmd:     []string{"bun", "--watch", "--env-file=../../.env.development", "src/index.ts", "--config", sidecarPath},
		BeforeStart: func() error {
			if err := writeServerSidecarConfig(sidecarPath, filepath.Join(root, "resources"), userDataDir, p, ""); err != nil {
				return err
			}
			return proc.KillPortAndWait(p.Server, 3*time.Second)
		},
	}))
	return procs, nil
}

// rooManualProcConfig keeps the direct Chromium launch on the same
// product-state environment as WXT and the server process.
func rooManualProcConfig(root string, env []string, p proc.Ports, userDataDir string) proc.ProcConfig {
	_ = browser.SeedQuietProfile(userDataDir)
	return proc.ProcConfig{
		Tag:     proc.TagBrowser,
		Dir:     root,
		Env:     env,
		Restart: false,
		Cmd: browser.BuildArgs(browser.ArgsConfig{
			Root:              root,
			Ports:             p,
			UserDataDir:       userDataDir,
			LoadDevExtensions: true,
			Product:           browser.ProductID,
		}),
	}
}

func waitForCDP(ctx context.Context, port int) {
	proc.LogMsg(proc.TagServer, "Waiting for CDP...")
	if browser.WaitForCDP(ctx, port, 60) {
		proc.LogMsg(proc.TagServer, "CDP ready")
	} else {
		proc.LogMsg(proc.TagServer, proc.WarnColor.Sprint("CDP not available, starting server anyway"))
	}
}
