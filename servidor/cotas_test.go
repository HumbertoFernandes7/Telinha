// SPDX-License-Identifier: GPL-3.0-or-later

package main

import (
	"fmt"
	"log"
	"os"
	"strings"
	"testing"
	"time"
)

// passam conta quantas de `n` tentativas seguidas cabem.
func passam(n int, tenta func() bool) (r int) {
	for range n {
		if tenta() {
			r++
		}
	}
	return r
}

func TestCotas(t *testing.T) {
	t.Parallel()
	c, agora := novasCotas(), time.Now()
	abre := func() bool { return c.abre("relay-1", agora) }
	recusa := func() bool { return c.recusa(agora) }
	quer := func(oque string, veio, quer int) {
		t.Helper()
		if veio != quer {
			t.Errorf("%s: passaram %d, esperava %d", oque, veio, quer)
		}
	}
	quer("abrir, de uma vez", passam(50, abre), 20)
	quer("recusas", passam(50, recusa), 10)

	agora = agora.Add(10 * time.Second)
	quer("abrir, 10 s depois", passam(50, abre), 20)
	quer("recusas, 10 s depois", passam(50, recusa), 0)
	agora = agora.Add(time.Second)
	quer("abrir, mais 1 s", passam(50, abre), 2)
	agora = agora.Add(49 * time.Second)
	quer("recusas, um minuto depois", passam(50, recusa), 10)

	// um relay não gasta a vez dos outros: nem sete deles juntos
	c, agora = novasCotas(), agora.Add(time.Minute)
	pelo := func(i int) func() bool { return func() bool { return c.abre(fmt.Sprintf("relay-%d", i), agora) } }
	for i := range 7 {
		quer(fmt.Sprintf("abrir, pelo relay %d", i+1), passam(50, pelo(i+1)), 20)
	}
	quer("abrir, pelo oitavo", passam(50, pelo(8)), 10) // 150 ao todo
	agora = agora.Add(time.Second)
	for i := range 7 {
		quer(fmt.Sprintf("abrir, pelo relay %d, 1 s depois", i+1), passam(50, pelo(i+1)), 2)
	}
	quer("abrir, pelo oitavo, 1 s depois", passam(50, pelo(8)), 1)
}

// Quem fica sem resposta não sabe por quê: o dono vê no log, uma vez por minuto. Sem t.Parallel: o log é um só.
func TestCotasNoLog(t *testing.T) {
	for nome, tenta := range map[string]func(c *cotas, i int, agora time.Time){
		"envelopes de um relay": func(c *cotas, _ int, agora time.Time) { c.abre("relay-1", agora) },
		"envelopes de todos":    func(c *cotas, i int, agora time.Time) { c.abre(fmt.Sprint(i), agora) },
		"recusas":               func(c *cotas, _ int, agora time.Time) { c.recusa(agora) },
	} {
		c, agora := novasCotas(), time.Now()
		var disse strings.Builder
		log.SetOutput(&disse)
		linhas := func(passou time.Duration) int {
			for i := range 200 {
				tenta(c, i, agora.Add(passou))
			}
			log.SetOutput(os.Stderr) // daqui em diante ninguém mais escreve nele
			defer log.SetOutput(&disse)
			return strings.Count(disse.String(), "pedidos demais")
		}
		if a, b, d := linhas(0), linhas(59*time.Second), linhas(time.Minute); a != 1 || b != 1 || d != 2 {
			t.Errorf("%s: %d linhas de uma vez, %d em 59 s e %d em um minuto, esperava 1, 1 e 2", nome, a, b, d)
		}
		log.SetOutput(os.Stderr)
	}
}
