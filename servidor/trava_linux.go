// SPDX-License-Identifier: GPL-3.0-or-later

package main

import (
	"os"
	"path/filepath"
	"syscall"
)

// travaPasta deixa um processo por vez mudar a lista: cada comando do terminal é um, e o servidor ligado é mais um. Sem
// ela, o segundo a gravar desfaria calado a mudança do primeiro. O arquivo é próprio porque gravar troca o acesso.json.
func travaPasta(pasta string) (solta func(), err error) {
	f, err := os.OpenFile(filepath.Join(pasta, ".trava"), os.O_RDWR|os.O_CREATE, 0o600)
	if err != nil {
		return nil, err
	}
	for err = syscall.EINTR; err == syscall.EINTR; {
		err = syscall.Flock(int(f.Fd()), syscall.LOCK_EX)
	}
	if err != nil {
		_ = f.Close()
		return nil, err
	}
	return func() { _ = f.Close() }, nil // fechar solta
}
