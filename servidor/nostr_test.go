// SPDX-License-Identifier: GPL-3.0-or-later

package main

import (
	"bytes"
	"encoding/hex"
	"encoding/json"
	"math/big"
	"testing"
	"time"
)

// leEvento abre ["EVENT", e] ou ["EVENT", inscrição, e]. Tipo vazio: não era um.
func leEvento(m []byte) (tipo string, e evento) {
	var partes []json.RawMessage
	if json.Unmarshal(m, &partes) != nil || len(partes) < 2 || json.Unmarshal(partes[0], &tipo) != nil || tipo != "EVENT" ||
		json.Unmarshal(partes[len(partes)-1], &e) != nil {
		return "", evento{}
	}
	return tipo, e
}

func (e evento) topico() string {
	if len(e.Etiquetas) != 1 || len(e.Etiquetas[0]) != 2 || e.Etiquetas[0][0] != "x" {
		return ""
	}
	return e.Etiquetas[0][1]
}

// vale faz o que todo relay faz antes de repassar: refaz o id e confere a assinatura (a conta de conferir do BIP-340).
func (e evento) vale() bool {
	publica, err1 := hex.DecodeString(e.Publica)
	assinatura, err2 := hex.DecodeString(e.Assinatura)
	id := e.resumo()
	return err1 == nil && err2 == nil && len(assinatura) == 64 && hex.EncodeToString(id[:]) == e.ID && confere340(publica, id[:], assinatura)
}

func confere340(publica, m, assinatura []byte) bool {
	// do x ao ponto de y par: y² = x³ + 7
	x := new(big.Int).SetBytes(publica)
	y := new(big.Int).Exp(x, big.NewInt(3), curvaP)
	if y.ModSqrt(y.Add(y, big.NewInt(7)), curvaP) == nil {
		return false
	}
	if y.Bit(0) == 1 {
		y.Sub(curvaP, y)
	}
	r, s := assinatura[:32], new(big.Int).SetBytes(assinatura[32:])
	e := new(big.Int).SetBytes(resumoMarcado("BIP0340/challenge", r, publica, m))
	// R = s·G - e·P
	p := vezes(s, curvaG).soma(vezes(e.Sub(curvaN, e.Mod(e, curvaN)), pontoCurva{x, y}))
	return p.x != nil && p.y.Bit(0) == 0 && bytes.Equal(p.x.FillBytes(make([]byte, 32)), r)
}

// Os exemplos oficiais do BIP-340 que trazem a chave secreta (bip-0340/test-vectors.csv, linhas 0 a 3), e o 4, só de conferir.
func TestBIP340(t *testing.T) {
	t.Parallel()
	zeros, uns := hex.EncodeToString(make([]byte, 32)), hex.EncodeToString(bytes.Repeat([]byte{0xff}, 32))
	for i, v := range []struct{ segredo, publica, sorteio, m, assinatura string }{
		{"0000000000000000000000000000000000000000000000000000000000000003", "f9308a019258c31049344f85f89d5229b531c845836f99b08601f113bce036f9", zeros, zeros,
			"e907831f80848d1069a5371b402410364bdf1c5f8307b0084c55f1ce2dca821525f66a4a85ea8b71e482a74f382d2ce5ebeee8fdb2172f477df4900d310536c0"},
		{"b7e151628aed2a6abf7158809cf4f3c762e7160f38b4da56a784d9045190cfef", "dff1d77f2a671c5f36183726db2341be58feae1da2deced843240f7b502ba659",
			"0000000000000000000000000000000000000000000000000000000000000001", "243f6a8885a308d313198a2e03707344a4093822299f31d0082efa98ec4e6c89",
			"6896bd60eeae296db48a229ff71dfe071bde413e6d43f917dc8dcf8c78de33418906d11ac976abccb20b091292bff4ea897efcb639ea871cfa95f6de339e4b0a"},
		{"c90fdaa22168c234c4c6628b80dc1cd129024e088a67cc74020bbea63b14e5c9", "dd308afec5777e13121fa72b9cc1b7cc0139715309b086c960e18fd969774eb8",
			"c87aa53824b4d7ae2eb035a2b5bbbccc080e76cdc6d1692c4b0b62d798e6d906", "7e2d58d8b3bcdf1abadec7829054f90dda9805aab56c77333024b9d0a508b75c",
			"5831aaeed7b44bb74e5eab94ba9d4294c49bcf2a60728d8b4c200f50dd313c1bab745879a5ad954a72c45a91c3a51d3c7adea98d82f8481e0e1e03674a6f3fb7"},
		{"0b432b2677937381aef05bb02a66ecd012773062cf3fa2549e44f58ed2401710", "25d1dff95105f5253c4022f628a996ad3a0d95fbf21d468a1b33f8c160d8f517", uns, uns,
			"7eb0509757e246f19449885651611cb965ecc1a187dd51b64fda1edc9637d5ec97582b9cb13db3933705b32ba982af5af25fd78881ebb32771fc5922efc66ea3"},
		{"", "d69c3509bb99e412e68b0fe8544e72837dfa30746d8be2aa65975f29d22dc7b9", "", "4df3c3f68fcc83b27e9d42c90431a72499f17875c81a599b566c9889b9696703",
			"00000000000000000000003b78ce563f89a0ed9414f5aa28ad0d96d6795f9c6376afb1548af603b3eb45c9f8207dee1060cb71c04e80f593060b07d28308d7f4"},
	} {
		publica, m, quer := deHex(t, v.publica), deHex(t, v.m), deHex(t, v.assinatura)
		if v.segredo != "" {
			a := assinanteDe(deBase16(v.segredo))
			if veio := a.assina(m, deHex(t, v.sorteio)); !bytes.Equal(a.publica, publica) || !bytes.Equal(veio, quer) {
				t.Errorf("exemplo %d: chave %x, assinatura %x", i, a.publica, veio)
			}
		}
		if !confere340(publica, m, quer) {
			t.Errorf("exemplo %d: a assinatura oficial não conferiu", i)
		}
		quer[63] ^= 1
		if confere340(publica, m, quer) {
			t.Errorf("exemplo %d: a assinatura estragada conferiu", i)
		}
	}
}

// O relay repassa por tipo e tópico, e confere id e assinatura: os nossos eventos têm de sair como os do plugin. O exemplo veio
// do createEvent do Trystero, no tópico do servidor de testdata/envelope.json.
func TestEventoIgualAoDoPlugin(t *testing.T) {
	t.Parallel()
	_, doPlugin := leEvento([]byte(`["EVENT",{"kind":22605,"tags":[["x","d5f6730bf0b86f0358a04c4610696c04a90b0759"]],"created_at":1798830273,"content":"AQID_-09","pubkey":"f2fa40beb0f36d7dfc975646509bf01d70de7c51df38c027d0f5fa10019afa50","id":"becf59bac2b4d48a20c0ffa7ed75a2032a657fc035ccf41bcbd8d2bd6300fba3","sig":"5392c3c371e163e5a40d6aff38febd57feb546fb53f8865f29517ee97e4608b28efc8a3cd37ec1c186ea7d9bc99fa570374735100d5e82cc8ec684eef8322025"}]`))
	_, f := leExemplos(t)
	if !doPlugin.vale() || doPlugin.topico() != f.topico || doPlugin.Tipo != tipoDoTopico(f.topico) {
		t.Errorf("não lemos o do plugin: vale %v, tópico %q, tipo %d (daqui, %d)", doPlugin.vale(), doPlugin.topico(), doPlugin.Tipo, tipoDoTopico(f.topico))
	}
	a := novoAssinante()
	for range 4 { // o y da chave e o do sorteio são pares metade das vezes
		tipo, nosso := leEvento(a.publicacao(f.topico, doPlugin.Texto, time.Unix(doPlugin.Hora, 0)))
		if tipo != "EVENT" || !nosso.vale() || nosso.topico() != f.topico || nosso.Tipo != doPlugin.Tipo || nosso.Hora != doPlugin.Hora || nosso.Texto != doPlugin.Texto {
			t.Errorf("o nosso saiu diferente: %+v", nosso)
		}
		a = novoAssinante()
	}
}
