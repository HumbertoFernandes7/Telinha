// SPDX-License-Identifier: GPL-3.0-or-later

package main

import (
	"log"
	"slices"
	"sync"
	"time"
)

// Quanto o "ligar" e o "uso" podem gastar. O endereço do servidor não é segredo: quem só tem ele não pode ocupar o processador
// daqui, nem impedir quem está na lista de ligar. Por isso nenhuma cota é de uma pessoa: o ID dela é público, e qualquer um a
// gastaria.

// balde deixa passar `cabe` de uma vez, e depois mais um a cada `cada`.
type balde struct {
	cabe  int
	cada  time.Duration
	cheio time.Time // quando ele volta a ter todos
}

func (b *balde) tira(agora time.Time) bool {
	if b.cheio.Before(agora) {
		b.cheio = agora
	}
	if b.cheio.Sub(agora) > time.Duration(b.cabe-1)*b.cada {
		return false
	}
	b.cheio = b.cheio.Add(b.cada)
	return true
}

// ritmo são as últimas vezes, para deixar passar tantas a cada tanto tempo, e nunca mais que isso.
type ritmo []time.Time

func (r *ritmo) cabe(agora time.Time, quantas int, em time.Duration) bool {
	*r = slices.DeleteFunc(*r, func(t time.Time) bool { return agora.Sub(t) >= em })
	if len(*r) >= quantas {
		return false
	}
	*r = append(*r, agora)
	return true
}

type cotas struct {
	mu       sync.Mutex
	abrir    balde             // envelopes: uma conta X25519 e uma RSA cada. Sete relays ruins juntos não a esgotam
	porRelay map[string]*balde // os mesmos, por quem trouxe: um relay gasta a cota dele, e não a dos outros
	recusas  ritmo             // respondidas
	aviso    balde             // no log
}

func novasCotas() *cotas {
	return &cotas{
		abrir: balde{cabe: 150, cada: time.Second / 15}, porRelay: map[string]*balde{}, aviso: balde{cabe: 1, cada: time.Minute},
	}
}

func (c *cotas) abre(relay string, agora time.Time) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	r := c.porRelay[relay]
	if r == nil {
		r = &balde{cabe: 20, cada: time.Second / 2}
		c.porRelay[relay] = r
	}
	return r.tira(agora) && c.abrir.tira(agora) || c.cala(agora)
}

func (c *cotas) recusa(agora time.Time) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.recusas.cabe(agora, 10, time.Minute) || c.cala(agora)
}

// cala conta no log, no máximo uma vez por minuto, que alguém ficou sem resposta. Sem dizer quem.
func (c *cotas) cala(agora time.Time) bool {
	if c.aviso.tira(agora) {
		log.Print("pedidos demais: há quem peça para ligar e fique sem resposta")
	}
	return false
}
