// SPDX-License-Identifier: GPL-3.0-or-later

package main

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"math/big"
	"strings"
	"time"
)

// O evento do Nostr (NIP-01), com a assinatura que os relays exigem (BIP-340). A chave é sorteada a cada vez que o servidor
// liga e não protege nada: quem garante a resposta é a cifra do envelope. Por isso a conta não precisa levar sempre o mesmo
// tempo, e cabe aqui em vez de num módulo a mais.

var (
	curvaP = deBase16("fffffffffffffffffffffffffffffffffffffffffffffffffffffffefffffc2f")
	curvaN = deBase16("fffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141")
	curvaG = pontoCurva{
		deBase16("79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798"),
		deBase16("483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8"),
	}
)

func deBase16(s string) *big.Int { n, _ := new(big.Int).SetString(s, 16); return n }

type pontoCurva struct{ x, y *big.Int } // x nil: o infinito

func (a pontoCurva) soma(b pontoCurva) pontoCurva {
	if a.x == nil {
		return b
	}
	if b.x == nil {
		return a
	}
	m, d := new(big.Int), new(big.Int)
	if a.x.Cmp(b.x) != 0 {
		m.Sub(b.y, a.y)
		d.Sub(b.x, a.x)
	} else if a.y.Cmp(b.y) == 0 {
		m.Mul(a.x, a.x)
		m.Mul(m, big.NewInt(3))
		d.Lsh(a.y, 1)
	} else {
		return pontoCurva{}
	}
	m.Mul(m, d.ModInverse(d.Mod(d, curvaP), curvaP)).Mod(m, curvaP)
	x := new(big.Int).Mul(m, m)
	x.Sub(x, a.x).Sub(x, b.x).Mod(x, curvaP)
	y := new(big.Int).Sub(a.x, x)
	y.Mul(y, m).Sub(y, a.y).Mod(y, curvaP)
	return pontoCurva{x, y}
}

func vezes(k *big.Int, p pontoCurva) (r pontoCurva) {
	for i := range k.BitLen() {
		if k.Bit(i) == 1 {
			r = r.soma(p)
		}
		p = p.soma(p)
	}
	return r
}

// comPar devolve o número (k, ou o oposto dele) cujo ponto tem o y par, e o x desse ponto, como o BIP-340 pede.
func comPar(k *big.Int) (*big.Int, []byte) {
	p := vezes(k, curvaG)
	if p.y.Bit(0) == 1 {
		k = new(big.Int).Sub(curvaN, k)
	}
	return k, p.x.FillBytes(make([]byte, 32))
}

func resumoMarcado(marca string, partes ...[]byte) []byte {
	m := sha256.Sum256([]byte(marca))
	h := sha256.New()
	h.Write(m[:])
	h.Write(m[:])
	for _, p := range partes {
		h.Write(p)
	}
	return h.Sum(nil)
}

type assinante struct {
	d       *big.Int
	publica []byte
}

func novoAssinante() assinante {
	d, _ := rand.Int(rand.Reader, new(big.Int).Sub(curvaN, big.NewInt(1))) // nunca falha: sem sorteio, o Go derruba o programa
	return assinanteDe(d.Add(d, big.NewInt(1)))
}

func assinanteDe(segredo *big.Int) assinante {
	d, publica := comPar(segredo)
	return assinante{d, publica}
}

func (a assinante) assina(m, sorteio []byte) []byte {
	t := resumoMarcado("BIP0340/aux", sorteio)
	for i, b := range a.d.FillBytes(make([]byte, 32)) {
		t[i] ^= b
	}
	k := new(big.Int).SetBytes(resumoMarcado("BIP0340/nonce", t, a.publica, m))
	k, r := comPar(k.Mod(k, curvaN))
	e := new(big.Int).SetBytes(resumoMarcado("BIP0340/challenge", r, a.publica, m))
	e.Mul(e, a.d).Add(e, k).Mod(e, curvaN)
	return append(r, e.FillBytes(make([]byte, 32))...)
}

type evento struct {
	ID         string     `json:"id"`
	Publica    string     `json:"pubkey"`
	Hora       int64      `json:"created_at"`
	Tipo       int        `json:"kind"`
	Etiquetas  [][]string `json:"tags"`
	Texto      string     `json:"content"`
	Assinatura string     `json:"sig"`
}

// resumo é o id do evento: o relay refaz a conta, e recusa se uma letra sair diferente.
func (e evento) resumo() [32]byte {
	var b strings.Builder
	j := json.NewEncoder(&b)
	j.SetEscapeHTML(false)
	_ = j.Encode([]any{0, e.Publica, e.Hora, e.Tipo, e.Etiquetas, e.Texto})
	return sha256.Sum256([]byte(strings.TrimSuffix(b.String(), "\n")))
}

// tipoDoTopico é a conta do Trystero, para os nossos eventos ficarem iguais aos da sala. De 20000 a 29999 o relay repassa a
// quem está ouvindo e não guarda.
func tipoDoTopico(topico string) int {
	n := 0
	for _, c := range []byte(topico) {
		n += int(c)
	}
	return 20000 + n%10000
}

// publicacao é a mensagem que põe `texto` no tópico, pronta para qualquer relay.
func (a assinante) publicacao(topico, texto string, agora time.Time) []byte {
	e := evento{
		Publica: hex.EncodeToString(a.publica), Hora: agora.Unix(), Tipo: tipoDoTopico(topico), Etiquetas: [][]string{{"x", topico}}, Texto: texto,
	}
	id, sorteio := e.resumo(), make([]byte, 32)
	_, _ = rand.Read(sorteio)
	e.ID, e.Assinatura = hex.EncodeToString(id[:]), hex.EncodeToString(a.assina(id[:], sorteio))
	b, _ := json.Marshal([]any{"EVENT", e})
	return b
}
