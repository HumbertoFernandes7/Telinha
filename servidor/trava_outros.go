// SPDX-License-Identifier: GPL-3.0-or-later

//go:build !linux

package main

// O servidor só roda no Linux; nos outros sistemas ficam só os testes, num processo.
func travaPasta(string) (solta func(), err error) { return func() {}, nil }
