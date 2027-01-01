// SPDX-License-Identifier: GPL-3.0-or-later

package core

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	"github.com/HumbertoFernandes7/Telinha/installer/internal/payload"
	"github.com/HumbertoFernandes7/Telinha/installer/internal/testutil"
	"github.com/HumbertoFernandes7/Telinha/installer/internal/winproc"
)

// livePayload é um pacote com telinha-live.exe em "optional"; devolve a pasta e o caminho do programa nela.
func (e *env) livePayload(version string) (string, string) {
	e.t.Helper()
	dir := e.payload(version)
	exe := filepath.Join(dir, LiveExe)
	testutil.Write(e.t, exe, []byte("MZ programa da live"))
	manifest := filepath.Join(dir, payload.ManifestName)
	var m map[string]any
	if err := json.Unmarshal(testutil.Read(e.t, manifest), &m); err != nil {
		e.t.Fatal(err)
	}
	m["optional"] = map[string]any{LiveExe: map[string]any{"size": 19, "sha256": testutil.SHA256(e.t, exe), "warning": "aviso"}}
	b, _ := json.Marshal(m)
	testutil.Write(e.t, manifest, b)
	return dir, exe
}

func TestInstallWithoutTheOptionalFile(t *testing.T) {
	e := newEnv(t)
	_, src := e.livePayload("0.1.0")
	os.Remove(src)
	e.install("0.1.0")
	e.logged(t, "optional files missing or wrong, going on without them: [telinha-live.exe]")
	if !e.cfg.PayloadOK() {
		t.Fatal("o opcional que falta virou pacote incompleto")
	}
}

// Instalar de novo a mesma versão repõe o programa que o antivírus apagou, sem gastar a versão guardada para --rollback.
func TestReinstallPutsTheOptionalFileBack(t *testing.T) {
	e := newEnv(t)
	e.install("0.0.9")
	dir, src := e.livePayload("0.1.0")
	e.install("0.1.0")
	exe := filepath.Join(e.cfg.AddonDir(), LiveExe)
	if testutil.SHA256(t, exe) != testutil.SHA256(t, src) {
		t.Fatal("o programa não foi instalado")
	}
	os.Remove(exe)
	st, err := e.cfg.Stage(context.Background(), PayloadSource{Local: dir}, nil)
	if err != nil || !st.UpToDate {
		t.Fatalf("%+v %v", st, err)
	}
	if testutil.SHA256(t, exe) != testutil.SHA256(t, src) {
		t.Fatal("o programa não voltou")
	}
	e.logged(t, "optional files put back: [telinha-live.exe]")
	if m, err := e.cfg.Rollback(); err != nil || m.Version != "0.0.9" {
		t.Fatalf("rollback: %+v %v", m, err)
	}
}

// O programa da live roda de dentro da pasta do add-on: o instalador precisa fechá-lo, como o telinha-audio.exe.
func TestRunningProcessesIncludesTheLiveProgram(t *testing.T) {
	e := newEnv(t)
	e.procs.list = []winproc.Process{
		{PID: 20, Name: "Telinha-Live.exe", Path: filepath.Join(e.cfg.AddonDir(), LiveExe)},
		{PID: 21, Name: LiveExe, Path: filepath.Join(e.dir, "outro", LiveExe)},
	}
	ps, err := e.cfg.RunningProcesses()
	if err != nil || len(ps) != 1 || ps[0].PID != 20 {
		t.Fatalf("%+v %v", ps, err)
	}
}
