// SPDX-License-Identifier: GPL-3.0-or-later

package main

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/ecdh"
	"crypto/hkdf"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
)

// O pedido "ligar" passa por relays públicos, fechado para a chave deste servidor: o relay só vê o tópico, que sai dela. Os
// exemplos dos dois lados, com o formato escrito byte a byte, estão em testdata/envelope.json.

const (
	marcaEnvelope = "telinha-live-1|"
	maxFio        = 16 << 10 // letras do pedido no relay
	// 01 ‖ filtro 8 ‖ chave de uso único 32 ‖ nonce 12 ‖ cifrado ‖ tag 16
	fimFiltro, fimUso, fimNonce = 1 + 8, fimFiltro + 32, fimUso + 12
)

var errEnvelope = errors.New("o pedido não abre com a chave deste servidor")

func deriva(segredo, sal []byte, uso string, n int) []byte {
	b, _ := hkdf.Key(sha256.New, segredo, sal, marcaEnvelope+uso, n) // só falha pedindo mais de 8 KB
	return b
}

// fechadura é a chave do servidor com o que sai dela.
type fechadura struct {
	chave  *ecdh.PrivateKey
	topico string // onde os pedidos chegam nos relays
	filtro []byte
	// fecha quando outra toma o lugar dela: quem escuta nos relays muda de tópico
	trocada chan struct{}
}

func novaFechadura(k *ecdh.PrivateKey) *fechadura {
	publica := k.PublicKey().Bytes()
	return &fechadura{k, hex.EncodeToString(deriva(publica, nil, "topico", 20)), deriva(publica, nil, "filtro", 32), make(chan struct{})}
}

// filtra diz, sem abrir, se o pedido é de quem tem o endereço deste servidor. Custa um HMAC, e barra quem só viu o tópico
// passar no relay antes da conta cara (abre). `uso` é a chave de uso único: cada pedido tem a sua.
func (f *fechadura) filtra(fio string) (b []byte, uso [32]byte, ok bool) {
	if len(fio) > maxFio {
		return nil, uso, false
	}
	b, err := b64(fio)
	if err != nil || len(b) < fimNonce+16 || b[0] != 1 {
		return nil, uso, false
	}
	h := hmac.New(sha256.New, f.filtro)
	h.Write(b[fimFiltro:fimUso])
	if !hmac.Equal(h.Sum(nil)[:8], b[1:fimFiltro]) {
		return nil, uso, false
	}
	return b, [32]byte(b[fimFiltro:fimUso]), true
}

// abre lê o que passou por filtra, e diz como responder a quem pediu.
func (f *fechadura) abre(b []byte) ([]byte, volta, error) {
	uso, err := ecdh.X25519().NewPublicKey(b[fimFiltro:fimUso])
	if err != nil {
		return nil, volta{}, errEnvelope
	}
	comum, err := f.chave.ECDH(uso) // recusa a chave que daria sempre o mesmo segredo
	if err != nil {
		return nil, volta{}, errEnvelope
	}
	sal := append(uso.Bytes(), f.chave.PublicKey().Bytes()...)
	claro, err := aes256(deriva(comum, sal, "pedido", 32)).Open(nil, b[fimUso:fimNonce], b[fimNonce:], b[:fimUso])
	if err != nil {
		return nil, volta{}, errEnvelope
	}
	return claro, volta{hex.EncodeToString(deriva(comum, sal, "volta", 20)), aes256(deriva(comum, sal, "resposta", 32))}, nil
}

func aes256(chave []byte) cipher.AEAD {
	b, _ := aes.NewCipher(chave) // só falha com outro tamanho de chave
	a, _ := cipher.NewGCM(b)
	return a
}

// volta é o caminho da resposta de um pedido: só quem o fez sabe o tópico e tem a chave.
type volta struct {
	topico string
	cifra  cipher.AEAD
}

func (v volta) sela(claro []byte) string {
	n := make([]byte, 12)
	_, _ = rand.Read(n) // nunca falha: sem sorteio, o Go derruba o programa
	return base64.RawURLEncoding.EncodeToString(v.cifra.Seal(n, n, claro, []byte(marcaEnvelope+v.topico)))
}
