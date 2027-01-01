// SPDX-License-Identifier: GPL-3.0-or-later

package main

import (
	"crypto/ecdh"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"os"
	"testing"
)

type exemploFio struct{ Nome, Nonce, Claro, Fio string }

// exemplosEnvelope é o testdata/envelope.json, que o plugin também lê (core/server/envelope.test.ts). Os endereços ruins são
// só para ele: o servidor não lê endereço nenhum.
type exemplosEnvelope struct {
	Servidor struct{ Endereco, Privada, Publica, Topico string }
	Pedidos  []struct {
		exemploFio
		UsoUnico, TopicoVolta string
		Voltas                []exemploFio
	}
	PedidosRuins []exemploFio
}

func deHex(t testing.TB, s string) []byte {
	t.Helper()
	b, err := hex.DecodeString(s)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func chaveDe(t testing.TB, b []byte) *ecdh.PrivateKey {
	t.Helper()
	k, err := ecdh.X25519().NewPrivateKey(b)
	if err != nil {
		t.Fatal(err)
	}
	return k
}

func leExemplos(t testing.TB) (e exemplosEnvelope, f *fechadura) {
	t.Helper()
	b, err := os.ReadFile("testdata/envelope.json")
	if err == nil {
		err = json.Unmarshal(b, &e)
	}
	if err != nil || len(e.Pedidos) < 2 || len(e.PedidosRuins) < 14 {
		t.Fatal(err, len(e.Pedidos), len(e.PedidosRuins))
	}
	return e, novaFechadura(chaveDe(t, deHex(t, e.Servidor.Privada)))
}

// selaPedido faz a parte do plugin: fecha o pedido para a chave pública do servidor e devolve como abrir a volta.
func selaPedido(t testing.TB, servidor *ecdh.PublicKey, uso *ecdh.PrivateKey, nonce []byte, claro string) (fio string, v volta) {
	t.Helper()
	comum, err := uso.ECDH(servidor)
	if err != nil {
		t.Fatal(err)
	}
	h := hmac.New(sha256.New, deriva(servidor.Bytes(), nil, "filtro", 32))
	h.Write(uso.PublicKey().Bytes())
	b := append(append([]byte{1}, h.Sum(nil)[:8]...), uso.PublicKey().Bytes()...)
	sal := append(uso.PublicKey().Bytes(), servidor.Bytes()...)
	b = append(b, aes256(deriva(comum, sal, "pedido", 32)).Seal(nonce, nonce, []byte(claro), b)...)
	return base64.RawURLEncoding.EncodeToString(b),
		volta{hex.EncodeToString(deriva(comum, sal, "volta", 20)), aes256(deriva(comum, sal, "resposta", 32))}
}

func (v volta) abreFio(t testing.TB, fio string) string {
	t.Helper()
	b, err := b64(fio)
	if err != nil || len(b) < 12 {
		t.Fatalf("volta de %d letras: %v", len(fio), err)
	}
	claro, err := v.cifra.Open(nil, b[:12], b[12:], []byte(marcaEnvelope+v.topico))
	if err != nil {
		t.Fatal("a volta não abre para quem pediu")
	}
	return string(claro)
}

func abreTudo(f *fechadura, fio string) (claro []byte, v volta, ok bool) {
	b, _, ok := f.filtra(fio)
	if !ok {
		return nil, volta{}, false
	}
	claro, v, err := f.abre(b)
	return claro, v, err == nil
}

func TestEnvelope(t *testing.T) {
	e, f := leExemplos(t)
	if escreveEndereco(f.chave.PublicKey()) != e.Servidor.Endereco || hex.EncodeToString(f.chave.PublicKey().Bytes()) != e.Servidor.Publica || f.topico != e.Servidor.Topico {
		t.Errorf("da chave privada saiu outro endereço (%s) ou outro tópico (%s)", escreveEndereco(f.chave.PublicKey()), f.topico)
	}
	for _, p := range e.Pedidos {
		claro, v, ok := abreTudo(f, p.Fio)
		if !ok || string(claro) != p.Claro || v.topico != p.TopicoVolta {
			t.Errorf("%s: abriu %v, %d bytes, tópico %q", p.Nome, ok, len(claro), v.topico)
			continue
		}
		// e o lado de quem pede, que os outros testes usam, é o mesmo do plugin
		if fio, _ := selaPedido(t, f.chave.PublicKey(), chaveDe(t, deHex(t, p.UsoUnico)), deHex(t, p.Nonce), p.Claro); fio != p.Fio {
			t.Errorf("%s: o pedido selado aqui saiu diferente", p.Nome)
		}
		for _, x := range p.Voltas {
			n := deHex(t, x.Nonce)
			if fio := base64.RawURLEncoding.EncodeToString(v.cifra.Seal(n, n, []byte(x.Claro), []byte(marcaEnvelope+v.topico))); fio != x.Fio {
				t.Errorf("%s, volta %s: saiu diferente", p.Nome, x.Nome)
			}
		}
		a, b := v.sela([]byte("oi")), v.sela([]byte("oi"))
		if a == b || v.abreFio(t, a) != "oi" || v.abreFio(t, b) != "oi" {
			t.Errorf("%s: a mesma volta duas vezes saiu %q e %q", p.Nome, a, b)
		}
	}
	for _, p := range e.PedidosRuins {
		if claro, _, ok := abreTudo(f, p.Fio); ok || len(claro) != 0 {
			t.Errorf("%s: abriu", p.Nome)
		}
	}
}

// O limite é do fio inteiro, e conferido antes de qualquer conta.
func TestEnvelopeTamanho(t *testing.T) {
	_, f := leExemplos(t)
	for n, quer := range map[int]bool{12219: true, 12220: false} { // 16384 letras são 12288 bytes, com 69 de cabeçalho e tag
		uso, _ := ecdh.X25519().GenerateKey(rand.Reader)
		fio, _ := selaPedido(t, f.chave.PublicKey(), uso, make([]byte, 12), string(make([]byte, n)))
		if _, _, ok := f.filtra(fio); ok != quer {
			t.Errorf("%d letras: passou %v", len(fio), ok)
		}
	}
}

// Ninguém sem a chave de uso único faz um pedido que abra: só os do arquivo abrem.
func FuzzEnvelope(f *testing.F) {
	e, fe := leExemplos(f)
	bons := map[string]string{}
	for _, p := range e.Pedidos {
		f.Add(p.Fio)
		bons[p.Fio] = p.Claro
	}
	for _, p := range e.PedidosRuins {
		f.Add(p.Fio)
	}
	f.Fuzz(func(t *testing.T, fio string) {
		if claro, _, ok := abreTudo(fe, fio); ok != (bons[fio] != "") || string(claro) != bons[fio] {
			t.Errorf("%q: abriu %v", fio, ok)
		}
	})
}
