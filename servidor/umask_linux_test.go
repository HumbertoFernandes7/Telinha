// SPDX-License-Identifier: GPL-3.0-or-later

package main

import "syscall"

// O mesmo UMask do serviço (instalacao/telinha-servidor.service): sem ele a pasta de cada teste nasce aberta a outros usuários,
// e o servidor, como deve, não liga nela.
func init() { syscall.Umask(0o077) }
