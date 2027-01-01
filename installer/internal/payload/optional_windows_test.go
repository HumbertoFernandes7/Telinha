// SPDX-License-Identifier: GPL-3.0-or-later

package payload

import (
	"os"
	"path/filepath"
	"testing"

	"golang.org/x/sys/windows"

	"github.com/HumbertoFernandes7/Telinha/installer/internal/testutil"
)

// hold abre o arquivo como um antivírus que está lendo: os outros podem ler, renomear e apagar, mas a pasta não sai do lugar.
func hold(t *testing.T, path string) (release func()) {
	t.Helper()
	p, err := windows.UTF16PtrFromString(path)
	if err != nil {
		t.Fatal(err)
	}
	h, err := windows.CreateFile(p, windows.GENERIC_READ, windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE|windows.FILE_SHARE_DELETE, nil, windows.OPEN_EXISTING, 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	return func() { _ = windows.CloseHandle(h) }
}

func TestSwapAndRollbackWithTheOptionalFileInUse(t *testing.T) {
	dir := testutil.TempDir(t)
	home := filepath.Join(dir, "home")
	addon := filepath.Join(home, AddonDir)
	stage := func(v string) {
		t.Helper()
		src := filepath.Join(dir, v)
		withOptional(t, src, v, map[string]any{liveExe: liveEntry()}, liveData)
		if _, _, err := Stage(src, home); err != nil {
			t.Fatal(err)
		}
	}
	stage("0.1.0")
	release := hold(t, filepath.Join(home, NewDir, liveExe))
	if err := os.Rename(filepath.Join(home, NewDir), filepath.Join(home, "x")); err == nil {
		t.Fatal("o Windows moveu a pasta: este teste não prova nada")
	}
	if err := Swap(home); err != nil {
		t.Fatalf("instalar: %v", err)
	}
	release()

	stage("0.1.1")
	release = hold(t, filepath.Join(addon, liveExe))
	if err := Swap(home); err != nil {
		t.Fatalf("atualizar: %v", err)
	}
	release()
	if v := versionOf(t, addon); v != "0.1.1" || !isLive(addon) || !isLive(filepath.Join(home, PrevDir)) {
		t.Fatalf("depois de atualizar: %s", v)
	}

	release = hold(t, filepath.Join(home, PrevDir, liveExe))
	defer release()
	if err := Rollback(home); err != nil {
		t.Fatalf("voltar: %v", err)
	}
	if v := versionOf(t, addon); v != "0.1.0" || !isLive(addon) {
		t.Fatalf("depois de voltar: %s", v)
	}
	entries, _ := os.ReadDir(home)
	if len(entries) != 2 { // addon e addon.prev, sem sobras
		t.Fatalf("sobras: %v", entries)
	}
}

// A pasta presa por outro arquivo continua sendo erro, e o opcional volta para o lugar dele.
func TestSwapStillFailsWhenAnotherFileIsInUse(t *testing.T) {
	dir := testutil.TempDir(t)
	home := filepath.Join(dir, "home")
	addon := filepath.Join(home, AddonDir)
	for i, v := range []string{"0.1.0", "0.1.1"} {
		src := filepath.Join(dir, v)
		withOptional(t, src, v, map[string]any{liveExe: liveEntry()}, liveData)
		if _, _, err := Stage(src, home); err != nil {
			t.Fatal(err)
		}
		if i == 1 {
			defer hold(t, filepath.Join(addon, "main.js"))()
		}
		if err := Swap(home); (err == nil) != (i == 0) {
			t.Fatalf("%s: %v", v, err)
		}
	}
	if v := versionOf(t, addon); v != "0.1.0" || !isLive(addon) {
		t.Fatalf("a versão instalada mudou: %s", v)
	}
}

// A versão nova não entrou por causa de um arquivo obrigatório preso: a que já estava instalada volta, mesmo com o opcional
// dela sendo lido. Sem ela, o Discord abriria sem o Telinha.
func TestFailedSwapPutsTheAddonBackWithItsOptionalFileInUse(t *testing.T) {
	for _, c := range []struct {
		name, from string
		run        func(home string) error
	}{{"atualizar", NewDir, Swap}, {"voltar", PrevDir, Rollback}} {
		t.Run(c.name, func(t *testing.T) {
			dir := testutil.TempDir(t)
			home := filepath.Join(dir, "home")
			for i, v := range []string{"0.1.0", "0.1.1", "0.1.2"} {
				src := filepath.Join(dir, v)
				withOptional(t, src, v, map[string]any{liveExe: liveEntry()}, liveData)
				if _, _, err := Stage(src, home); err != nil {
					t.Fatal(err)
				}
				if i < 2 {
					if err := Swap(home); err != nil {
						t.Fatal(err)
					}
				}
			}
			defer hold(t, filepath.Join(home, AddonDir, liveExe))()
			defer hold(t, filepath.Join(home, c.from, "main.js"))()
			if err := c.run(home); err == nil {
				t.Fatal("trocou com um arquivo obrigatório preso: este teste não prova nada")
			}
			if v := versionOf(t, filepath.Join(home, AddonDir)); v != "0.1.1" || !isLive(filepath.Join(home, AddonDir)) {
				t.Fatalf("a versão instalada não voltou: %q", v)
			}
		})
	}
}
