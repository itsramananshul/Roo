package cmd

import (
	"bufio"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"

	"roo-dev/proc"
)

const (
	targetDev  = "dev"
	targetProd = "prod"

	devDirName  = proc.DevStateDirName
	prodDirName = proc.ProdStateDirName
)

type resetTargetOptions struct {
	Target             string
	RooDir             string
	Ports              string
	BrowserUserDataDir string
}

type resetTarget struct {
	Name                string
	Title               string
	RooDir              string
	LimaHome            string
	Ports               *proc.Ports
	BrowserUserDataDirs []string
	TempPrefixes        []string
	WatchRunStateDir    string
	DeleteRootLabel     string
	DeleteRootBody      string
}

func resolveResetTarget(root string, opts resetTargetOptions) (resetTarget, error) {
	target := strings.TrimSpace(opts.Target)
	if target == "" {
		target = targetDev
	}
	switch target {
	case targetDev:
		return resolveDevTarget(root, opts)
	case targetProd:
		return resolveProdTarget(opts)
	default:
		return resetTarget{}, fmt.Errorf("unsupported reset target %q", target)
	}
}

func resolveDevTarget(root string, opts resetTargetOptions) (resetTarget, error) {
	rooDir, err := resolveRooDir(opts.RooDir, devDirName)
	if err != nil {
		return resetTarget{}, err
	}
	ports, err := resolveTargetPorts(root, opts.Ports)
	if err != nil {
		return resetTarget{}, err
	}
	devProfile, err := proc.DefaultDevUserDataDir(root)
	if err != nil {
		return resetTarget{}, err
	}
	// Watch ownership metadata has one shared home location even when the
	// Roo product state is redirected through ROO_DIR or a flag.
	watchRunStateDir, err := proc.DefaultWatchRunBaseDir()
	if err != nil {
		return resetTarget{}, err
	}
	return resetTarget{
		Name:                targetDev,
		Title:               "Roo dev reset",
		RooDir:              rooDir,
		LimaHome:            filepath.Join(rooDir, "lima"),
		Ports:               &ports,
		BrowserUserDataDirs: []string{proc.LegacySharedDevUserDataDir, devProfile},
		TempPrefixes:        proc.DevTempPrefixes(),
		WatchRunStateDir:    watchRunStateDir,
		DeleteRootLabel:     "Delete dev profile?",
		DeleteRootBody:      "It removes Roo dev data plus VM state.",
	}, nil
}

func resolveProdTarget(opts resetTargetOptions) (resetTarget, error) {
	rooDir, err := resolveRooDir(opts.RooDir, prodDirName)
	if err != nil {
		return resetTarget{}, err
	}
	return resetTarget{
		Name:            targetProd,
		Title:           "Roo prod reset",
		RooDir:          rooDir,
		LimaHome:        filepath.Join(rooDir, "lima"),
		DeleteRootLabel: "Delete prod Roo state?",
		DeleteRootBody:  fmt.Sprintf("It removes %s server data plus VM state. It does not delete your Roo browser profile.", rooDir),
	}, nil
}

func resolveRooDir(override string, dirName string) (string, error) {
	if strings.TrimSpace(override) != "" {
		return filepath.Abs(expandTilde(strings.TrimSpace(override)))
	}
	if dirName == devDirName {
		if env := strings.TrimSpace(proc.Getenv("DIR")); env != "" {
			return filepath.Abs(expandTilde(env))
		}
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return "", err
	}
	return proc.ResolveStateDir(home, dirName), nil
}

func resolveTargetPorts(root string, explicit string) (proc.Ports, error) {
	if strings.TrimSpace(explicit) != "" {
		return parsePorts(explicit)
	}
	for _, path := range []string{
		filepath.Join(root, ".env.development"),
		filepath.Join(root, ".env.development.example"),
	} {
		ports, ok, err := readPortsFromEnvFile(path)
		if err != nil {
			return proc.Ports{}, err
		}
		if ok {
			return ports, nil
		}
	}
	return proc.DefaultLocalPorts(), nil
}

func readPortsFromEnvFile(path string) (proc.Ports, bool, error) {
	file, err := os.Open(path)
	if os.IsNotExist(err) {
		return proc.Ports{}, false, nil
	}
	if err != nil {
		return proc.Ports{}, false, err
	}
	defer file.Close()

	values := map[string]int{}
	scanner := bufio.NewScanner(file)
	for scanner.Scan() {
		key, value, ok := parseEnvLine(scanner.Text())
		if !ok {
			continue
		}
		// ROO_ keys win; BrowserOS-era BROWSEROS_ keys still count for one release.
		name, legacy := strings.CutPrefix(key, proc.LegacyEnvPrefix)
		if !legacy {
			name, _ = strings.CutPrefix(key, proc.EnvPrefix)
		}
		switch name {
		case "CDP_PORT", "SERVER_PORT", "EXTENSION_PORT":
			port, err := strconv.Atoi(value)
			if err != nil {
				return proc.Ports{}, false, fmt.Errorf("parse %s in %s: %w", key, path, err)
			}
			if _, seen := values[name]; seen && legacy {
				continue
			}
			values[name] = port
		}
	}
	if err := scanner.Err(); err != nil {
		return proc.Ports{}, false, err
	}
	if len(values) != 3 {
		return proc.Ports{}, false, nil
	}
	return proc.Ports{
		CDP:       values["CDP_PORT"],
		Server:    values["SERVER_PORT"],
		Extension: values["EXTENSION_PORT"],
	}, true, nil
}

func parseEnvLine(line string) (string, string, bool) {
	line = strings.TrimSpace(line)
	if line == "" || strings.HasPrefix(line, "#") {
		return "", "", false
	}
	key, value, ok := strings.Cut(line, "=")
	if !ok {
		return "", "", false
	}
	key = strings.TrimSpace(key)
	value = strings.TrimSpace(stripInlineComment(value))
	value = strings.Trim(value, `"'`)
	return key, value, key != "" && value != ""
}

func stripInlineComment(value string) string {
	quote := byte(0)
	for index := 0; index < len(value); index++ {
		switch value[index] {
		case '\'', '"':
			if quote == 0 {
				quote = value[index]
			} else if quote == value[index] {
				quote = 0
			}
		case '#':
			if quote == 0 {
				return value[:index]
			}
		}
	}
	return value
}

func parsePorts(value string) (proc.Ports, error) {
	parts := strings.Split(value, ",")
	if len(parts) != 3 {
		return proc.Ports{}, fmt.Errorf("ports must be cdp,server,extension")
	}
	parsed := [3]int{}
	for i, part := range parts {
		port, err := strconv.Atoi(strings.TrimSpace(part))
		if err != nil {
			return proc.Ports{}, fmt.Errorf("parse port %q: %w", part, err)
		}
		if port <= 0 || port > 65535 {
			return proc.Ports{}, fmt.Errorf("port %d out of range", port)
		}
		parsed[i] = port
	}
	return proc.Ports{CDP: parsed[0], Server: parsed[1], Extension: parsed[2]}, nil
}

func formatPorts(ports proc.Ports) string {
	return fmt.Sprintf("%d,%d,%d", ports.CDP, ports.Server, ports.Extension)
}

func expandTilde(path string) string {
	if path == "~" {
		if home, err := os.UserHomeDir(); err == nil {
			return home
		}
	}
	if strings.HasPrefix(path, "~/") {
		if home, err := os.UserHomeDir(); err == nil {
			return filepath.Join(home, path[2:])
		}
	}
	return path
}

func firstNonEmpty(values ...string) string {
	for _, value := range values {
		if strings.TrimSpace(value) != "" {
			return strings.TrimSpace(value)
		}
	}
	return ""
}
