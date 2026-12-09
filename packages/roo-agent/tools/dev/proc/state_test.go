package proc

import (
	"os"
	"path/filepath"
	"testing"
)

func TestGetenvPrefersRooName(t *testing.T) {
	t.Setenv("ROO_STATE_TEST", "new")
	t.Setenv("BROWSEROS_STATE_TEST", "old")
	if got := Getenv("STATE_TEST"); got != "new" {
		t.Fatalf("expected ROO_ value, got %q", got)
	}
}

func TestGetenvFallsBackToLegacyName(t *testing.T) {
	t.Setenv("ROO_STATE_TEST_ONLY_OLD", "")
	os.Unsetenv("ROO_STATE_TEST_ONLY_OLD")
	t.Setenv("BROWSEROS_STATE_TEST_ONLY_OLD", "old")
	if got := Getenv("STATE_TEST_ONLY_OLD"); got != "old" {
		t.Fatalf("expected legacy value, got %q", got)
	}
}

func TestGetenvEmptyRooNameWins(t *testing.T) {
	t.Setenv("ROO_STATE_TEST_EMPTY", "")
	t.Setenv("BROWSEROS_STATE_TEST_EMPTY", "old")
	if got := Getenv("STATE_TEST_EMPTY"); got != "" {
		t.Fatalf("expected empty ROO_ value to win, got %q", got)
	}
}

func TestResolveStateDirDefaultsToCurrentName(t *testing.T) {
	home := t.TempDir()
	if got := ResolveStateDir(home, DevStateDirName); got != filepath.Join(home, ".roo-dev") {
		t.Fatalf("unexpected dir: %s", got)
	}
}

func TestResolveStateDirFallsBackToLegacyDir(t *testing.T) {
	home := t.TempDir()
	mustMkdir(t, filepath.Join(home, ".browseros"))
	if got := ResolveStateDir(home, ProdStateDirName); got != filepath.Join(home, ".browseros") {
		t.Fatalf("expected legacy dir, got %s", got)
	}
	mustMkdir(t, filepath.Join(home, ".roo"))
	if got := ResolveStateDir(home, ProdStateDirName); got != filepath.Join(home, ".roo") {
		t.Fatalf("expected current dir once it exists, got %s", got)
	}
}

func TestMigrateStateDirMovesLegacyDirOnce(t *testing.T) {
	home := t.TempDir()
	legacy := filepath.Join(home, ".browseros-dev")
	mustMkdir(t, filepath.Join(legacy, "db"))
	if err := os.WriteFile(filepath.Join(legacy, "db", "marker"), []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}

	moved, err := MigrateStateDir(home, DevStateDirName)
	if err != nil || !moved {
		t.Fatalf("expected a move, got moved=%v err=%v", moved, err)
	}
	if _, err := os.Stat(filepath.Join(home, ".roo-dev", "db", "marker")); err != nil {
		t.Fatalf("expected data under .roo-dev: %v", err)
	}
	if pathExists(legacy) {
		t.Fatal("legacy dir should be gone after the move")
	}

	moved, err = MigrateStateDir(home, DevStateDirName)
	if err != nil || moved {
		t.Fatalf("second run should be a no-op, got moved=%v err=%v", moved, err)
	}
}

func TestMigrateStateDirLeavesBothWhenCurrentExists(t *testing.T) {
	home := t.TempDir()
	mustMkdir(t, filepath.Join(home, ".browseros-dev"))
	mustMkdir(t, filepath.Join(home, ".roo-dev"))
	moved, err := MigrateStateDir(home, DevStateDirName)
	if err != nil || moved {
		t.Fatalf("expected no move, got moved=%v err=%v", moved, err)
	}
	if !pathExists(filepath.Join(home, ".browseros-dev")) {
		t.Fatal("legacy dir must not be touched when the current one exists")
	}
}

func mustMkdir(t *testing.T, path string) {
	t.Helper()
	if err := os.MkdirAll(path, 0o755); err != nil {
		t.Fatal(err)
	}
}
