// SPDX-License-Identifier: GPL-3.0-or-later

package payload

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/HumbertoFernandes7/Telinha/installer/internal/fsutil"
	"github.com/HumbertoFernandes7/Telinha/installer/internal/testutil"
)

// O campo "optional" (addon/PAYLOAD.md 1): nada que aconteça com um arquivo dele impede a instalação ou a volta.

const (
	liveExe  = "telinha-live.exe"
	liveData = "MZ programa da live"
)

func liveEntry() map[string]any {
	return map[string]any{"size": len(liveData), "sha256": sha256Hex([]byte(liveData)), "warning": "aviso"}
}

// withOptional cria um pacote em dir cujo version.json tem o campo optional dado, e o programa ao lado se data != "".
func withOptional(t *testing.T, dir, version string, optional any, data string) {
	t.Helper()
	m := testutil.Payload(t, dir, version, nil)
	m["optional"] = optional
	testutil.Write(t, filepath.Join(dir, ManifestName), mustJSON(m))
	if data != "" {
		testutil.Write(t, filepath.Join(dir, liveExe), []byte(data))
	}
}

func isLive(dir string) bool {
	b, err := os.ReadFile(filepath.Join(dir, liveExe))
	return err == nil && string(b) == liveData
}

func TestOptionalFilesRules(t *testing.T) {
	parse := func(t *testing.T, optional any) map[string]FileEntry {
		t.Helper()
		m := testutil.Payload(t, testutil.TempDir(t), "0.1.0", nil)
		m["optional"] = optional
		got, err := ParseManifest(mustJSON(m))
		if err != nil {
			t.Fatalf("o campo derrubou o version.json: %v", err)
		}
		return got.OptionalFiles()
	}
	if got := parse(t, map[string]any{liveExe: liveEntry()}); len(got) != 1 || got[liveExe].Size != int64(len(liveData)) {
		t.Fatalf("certo: %v", got)
	}
	// nome estranho, de arquivo obrigatório ou com maiúscula: só ele fica de fora
	for _, name := range []string{"../x.exe", `..\x.exe`, "..", ".", "", "a/b.exe", `a\b.exe`, "c:x.exe", "con.exe", "x.exe.", "x y.exe", ".x.exe",
		"main.js", "MAIN.JS", "addon.json", "version.json", "Version.json", "Telinha-Live.exe", "__proto__", strings.Repeat("x", 300)} {
		if got := parse(t, map[string]any{name: liveEntry(), liveExe: liveEntry()}); len(got) != 1 || got[liveExe].Size == 0 {
			t.Errorf("%q: %v", name, got)
		}
	}
	entry := func(k string, v any) map[string]any { e := liveEntry(); e[k] = v; return e }
	for _, bad := range []any{nil, 5, "x", []any{}, map[string]any{}, entry("size", "19"), entry("size", 0), entry("size", -1), entry("size", 1.5),
		entry("size", int64(1)<<62), entry("size", 257<<20), entry("sha256", "zz"), entry("sha256", 5)} {
		if got := parse(t, map[string]any{liveExe: bad}); len(got) != 0 {
			t.Errorf("entrada %v aceita: %v", bad, got)
		}
	}
	for _, bad := range []any{nil, "x", 5, true, []any{liveEntry()}} {
		if got := parse(t, bad); len(got) != 0 {
			t.Errorf("optional %v aceito: %v", bad, got)
		}
	}
	many := map[string]any{}
	for i := 0; i < 600; i++ {
		many[fmt.Sprintf("f%d.exe", i)] = map[string]any{"size": 1, "sha256": sha256Hex([]byte("a"))}
	}
	if got := parse(t, many); len(got) != 497 { // 500 no total, com os 3 obrigatórios
		t.Errorf("limite de arquivos: %d", len(got))
	}
}

func TestStageOptional(t *testing.T) {
	wrongSHA := liveEntry()
	wrongSHA["sha256"] = strings.Repeat("0", 64)
	wrongSize := liveEntry()
	wrongSize["size"] = 5
	for _, c := range []struct {
		name     string
		optional any
		data     string
		arrives  bool
	}{
		{"certo", map[string]any{liveExe: liveEntry()}, liveData, true},
		{"ausente", map[string]any{liveExe: liveEntry()}, "", false},
		{"sha errado", map[string]any{liveExe: wrongSHA}, liveData, false},
		{"tamanho errado", map[string]any{liveExe: wrongSize}, liveData, false},
	} {
		t.Run(c.name, func(t *testing.T) {
			dir := testutil.TempDir(t)
			src, zipPath := filepath.Join(dir, "src"), filepath.Join(dir, "p.zip")
			withOptional(t, src, "0.1.0", c.optional, c.data)
			testutil.Zip(t, src, zipPath, nil)
			for i, in := range []string{src, zipPath} {
				home := filepath.Join(dir, fmt.Sprint("home", i))
				m, ignored, err := Stage(in, home)
				if err != nil {
					t.Fatalf("%s: o opcional impediu a instalação: %v", in, err)
				}
				staged := filepath.Join(home, NewDir)
				if isLive(staged) != c.arrives || fsutil.Exists(filepath.Join(staged, liveExe)) != c.arrives {
					t.Fatalf("%s: programa na pasta: %v", in, isLive(staged))
				}
				if missing := MissingOptional(staged, m); (len(missing) == 0) != c.arrives {
					t.Fatalf("%s: missing %v", in, missing)
				}
				if len(ignored) != 0 {
					t.Fatalf("%s: ignored %v", in, ignored)
				}
				if err := Swap(home); err != nil {
					t.Fatal(err)
				}
				if _, err := ReadInstalled(filepath.Join(home, AddonDir)); err != nil {
					t.Fatal(err)
				}
			}
		})
	}
}

// Um nome recusado conta como arquivo não listado: fica de fora da pasta e aparece em ignored.
func TestStageOptionalRefusedNames(t *testing.T) {
	dir := testutil.TempDir(t)
	src, zipPath, home := filepath.Join(dir, "src"), filepath.Join(dir, "p.zip"), filepath.Join(dir, "home")
	withOptional(t, src, "0.1.0", map[string]any{"../evil.exe": liveEntry(), "MAIN.JS": liveEntry(), "Other.exe": liveEntry()}, "")
	testutil.Zip(t, src, zipPath, map[string]string{"../evil.exe": liveData, "Other.exe": liveData})
	m, ignored, err := Stage(zipPath, home)
	if err != nil {
		t.Fatal(err)
	}
	if fmt.Sprint(ignored) != "[../evil.exe Other.exe]" {
		t.Fatalf("ignored %v", ignored)
	}
	entries, _ := os.ReadDir(filepath.Join(home, NewDir))
	if len(entries) != len(m.Files)+1 || fsutil.Exists(filepath.Join(home, "evil.exe")) {
		t.Fatalf("staged %v", entries)
	}
}

func TestRollbackWithoutTheOptionalFile(t *testing.T) {
	dir := testutil.TempDir(t)
	home := filepath.Join(dir, "home")
	for _, v := range []string{"0.1.0", "0.1.1"} {
		src := filepath.Join(dir, v)
		withOptional(t, src, v, map[string]any{liveExe: liveEntry()}, liveData)
		if _, _, err := Stage(src, home); err != nil {
			t.Fatal(err)
		}
		if err := Swap(home); err != nil {
			t.Fatal(err)
		}
	}
	os.Remove(filepath.Join(home, PrevDir, liveExe)) // o antivírus
	if err := Rollback(home); err != nil {
		t.Fatal(err)
	}
	if v := versionOf(t, filepath.Join(home, AddonDir)); v != "0.1.0" {
		t.Fatalf("version %s", v)
	}
}

func TestRestoreOptional(t *testing.T) {
	dir := testutil.TempDir(t)
	src, home := filepath.Join(dir, "src"), filepath.Join(dir, "home")
	withOptional(t, src, "0.1.0", map[string]any{liveExe: liveEntry()}, liveData)
	m, _, err := Stage(src, home)
	if err != nil {
		t.Fatal(err)
	}
	if err := Swap(home); err != nil {
		t.Fatal(err)
	}
	addon, staged := filepath.Join(home, AddonDir), filepath.Join(home, NewDir)
	if _, _, err := Stage(src, home); err != nil {
		t.Fatal(err)
	}
	if put := RestoreOptional(home, m); len(put) != 0 {
		t.Fatalf("nada faltava: %v", put)
	}
	testutil.Write(t, filepath.Join(addon, liveExe), []byte("outro programa"))
	if put := RestoreOptional(home, m); len(put) != 1 || !isLive(addon) {
		t.Fatalf("trocado: %v", put)
	}
	// o de addon.new também não confere: não vai para addon
	os.Remove(filepath.Join(addon, liveExe))
	testutil.Write(t, filepath.Join(staged, liveExe), []byte("outro programa"))
	if put := RestoreOptional(home, m); len(put) != 0 || fsutil.Exists(filepath.Join(addon, liveExe)) {
		t.Fatalf("errado em addon.new: %v", put)
	}
}

// --status --json publica o manifesto: sem o campo, a saída é a de sempre.
func TestManifestJSONWithoutOptional(t *testing.T) {
	m := testutil.Payload(t, testutil.TempDir(t), "0.1.0", nil)
	got, err := ParseManifest(mustJSON(m))
	if err != nil {
		t.Fatal(err)
	}
	var out map[string]any
	if err := json.Unmarshal(mustJSON(got), &out); err != nil {
		t.Fatal(err)
	}
	if _, ok := out["optional"]; ok || len(out) != len(m) {
		t.Fatalf("%v", out)
	}
}
