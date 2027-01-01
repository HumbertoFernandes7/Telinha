// SPDX-License-Identifier: GPL-3.0-or-later

package main

import (
	"os"
	"sync/atomic"
	"testing"
	"time"
)

// Um "remover" no terminal bem na hora em que o servidor grava um "liberar": as duas mudanças ficam.
func TestListaDoisProcessosJuntos(t *testing.T) {
	pasta, servidor := comLista(t)
	terminal, err := abreAcesso(pasta)
	if err != nil {
		t.Fatal(err)
	}
	removeu := make(chan error, 1)
	var gravando atomic.Bool
	sincroniza = func(f *os.File) error {
		if gravando.CompareAndSwap(false, true) { // o servidor já leu a lista e ainda não gravou
			go func() {
				_, err := terminal.remove(idAna)
				removeu <- err
			}()
			select {
			case err := <-removeu:
				t.Error("o terminal gravou no meio da gravação do servidor")
				removeu <- err
			case <-time.After(300 * time.Millisecond):
			}
		}
		return f.Sync()
	}
	t.Cleanup(func() { sincroniza = (*os.File).Sync })
	if _, err = servidor.libera(idBia, "Bia", time.Now()); err != nil {
		t.Fatal(err)
	}
	if err = <-removeu; err != nil {
		t.Fatal(err)
	}
	if ids := noArquivo(t, pasta); ids != idDono+" "+idBia {
		t.Fatal("uma mudança apagou a outra:", ids)
	}
}
