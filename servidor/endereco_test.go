// SPDX-License-Identifier: GPL-3.0-or-later

package main

import (
	"context"
	"errors"
	"net"
	"strings"
	"testing"
	"time"
)

// redeLocal acha a interface do próprio aparelho (lo, Loopback...), que existe em qualquer máquina de teste.
func redeLocal(t *testing.T) string {
	t.Helper()
	todas, err := net.Interfaces()
	if err != nil {
		t.Fatal(err)
	}
	for _, i := range todas {
		if i.Flags&net.FlagLoopback != 0 {
			return i.Name
		}
	}
	t.Skip("sem interface local")
	return ""
}

func TestInterfaceDaOEndereco(t *testing.T) {
	nome := redeLocal(t)
	env := func(string) string { return strings.Repeat("t", minimoToken) }
	c, err := leConfig([]string{"-interface", nome}, env)
	if err != nil || c.ip.String() != "127.0.0.1" || c.interfaceRede != nome {
		t.Fatalf("leConfig = %v %q, %v", c.ip, c.interfaceRede, err)
	}
	for _, mau := range [][]string{
		{"-interface", nome, "-ip", "192.168.0.110"}, // os dois: qual vale?
		{"-interface", "nao-existe-0"},
		{},
	} {
		if _, err := leConfig(mau, env); err == nil {
			t.Errorf("leConfig(%q) aceitou", mau)
		}
	}
}

func TestVigiaEndereco(t *testing.T) {
	nosso, outro := net.IPv4(192, 168, 0, 110), net.IPv4(192, 168, 0, 57)
	semWifi := errors.New("sem endereço")
	type olhada struct {
		ips []net.IP
		err error
	}
	certo, trocado, caido := olhada{ips: []net.IP{outro, nosso}}, olhada{ips: []net.IP{outro}}, olhada{err: semWifi}

	for _, c := range []struct {
		nome    string
		olhadas []olhada
		sai     bool
	}{
		{"o mesmo endereço, junto de outro", []olhada{certo, certo, certo}, false},
		{"o Wi-Fi caiu e voltou com o mesmo", []olhada{caido, caido, caido, certo}, false},
		{"uma olhada só com outro não basta", []olhada{trocado, certo, trocado, certo}, false},
		{"caiu no meio da troca: conta de novo", []olhada{trocado, caido, trocado}, false},
		{"mudou de verdade", []olhada{certo, caido, trocado, trocado}, true},
	} {
		t.Run(c.nome, func(t *testing.T) {
			ctx, cancela := context.WithCancel(context.Background())
			defer cancela()
			passo, saiu, vez := make(chan time.Time), make(chan error, 1), 0
			go func() {
				saiu <- vigiaEndereco(ctx, nosso, func() ([]net.IP, error) {
					o := c.olhadas[vez]
					vez++
					return o.ips, o.err
				}, passo)
			}()
			for range c.olhadas {
				select {
				case passo <- time.Time{}:
				case err := <-saiu:
					t.Fatalf("saiu cedo: %v", err)
				}
			}
			if !c.sai {
				cancela()
			}
			err := <-saiu
			if (err != nil) != c.sai {
				t.Fatalf("erro = %v, devia sair: %v", err, c.sai)
			}
			if c.sai && !strings.Contains(err.Error(), "192.168.0.57") {
				t.Errorf("o erro não diz o endereço novo: %v", err)
			}
		})
	}
}
