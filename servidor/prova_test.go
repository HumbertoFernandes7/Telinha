// SPDX-License-Identifier: GPL-3.0-or-later

package main

import (
	"crypto"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"maps"
	"math/big"
	"os"
	"slices"
	"strings"
	"sync"
	"testing"
	"testing/synctest"
	"time"
)

// Nenhum ID destes é de gente.
const (
	idDono = "111111111111111111"
	idAna  = "222222222222222222"
	idBia  = "333333333333333333"
	idFora = "999999999999999999"
)

var impAna, impOutra = strings.Repeat("ab", 32), strings.Repeat("cd", 32)

// discordFalso assina provas com uma chave de teste.
type discordFalso struct {
	k   *rsa.PrivateKey
	kid string
}

func novoDiscord(t testing.TB, kid string) discordFalso {
	t.Helper()
	k, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	return discordFalso{k, kid}
}

func (d discordFalso) jwk() jwk {
	e := base64.RawURLEncoding.EncodeToString
	return jwk{Kty: "RSA", Kid: d.kid, Use: "sig", Alg: "RS256", N: e(d.k.N.Bytes()), E: e(big.NewInt(int64(d.k.E)).Bytes())}
}

func (d discordFalso) assina(cab, corpo map[string]any) string {
	a, _ := json.Marshal(cab)
	b, _ := json.Marshal(corpo)
	s := base64.RawURLEncoding.EncodeToString(a) + "." + base64.RawURLEncoding.EncodeToString(b)
	r := sha256.Sum256([]byte(s))
	x, _ := rsa.SignPKCS1v15(nil, d.k, crypto.SHA256, r[:])
	return s + "." + base64.RawURLEncoding.EncodeToString(x)
}

// corpoDe é o da prova de `id` no certificado `imp`, emitida agora; `mais` troca ou acrescenta campos.
func corpoDe(id, imp string, mais campos) campos {
	corpo := campos{"iss": emissor, "aud": clienteTelinha, "sub": id, "nonce": nonceDa(imp),
		"iat": time.Now().Unix(), "exp": time.Now().Add(time.Hour).Unix()}
	maps.Copy(corpo, mais)
	return corpo
}

func (d discordFalso) prova(id, imp string, mais campos) string {
	return d.assina(campos{"alg": "RS256", "kid": d.kid, "typ": "JWT"}, corpoDe(id, imp, mais))
}

// com devolve um conferente em que só `liberados` estão na lista e só estas chaves existem.
func com(liberados []string, discords ...discordFalso) *conferente {
	return novoConferente(
		func(id string) bool { return slices.Contains(liberados, id) },
		func(kid string) (r []*rsa.PublicKey) {
			for _, d := range discords {
				if kid == "" || kid == d.kid {
					r = append(r, d.jwk().rsa())
				}
			}
			return r
		},
		time.Now,
	)
}

func quer(t *testing.T, oque string, veio, quer error) {
	t.Helper()
	if !errors.Is(veio, quer) || (veio != nil) != (quer != nil) {
		t.Errorf("%s: veio %v, queria %v", oque, veio, quer)
	}
}

// Os mesmos casos passam pelo verify.ts em src/plugins/telinha/core/identity/provas.test.ts.
func TestProvas(t *testing.T) {
	b, err := os.ReadFile("testdata/provas.json")
	if err != nil {
		t.Fatal(err)
	}
	var f struct {
		Agora int64           `json:"agora"`
		Jwks  chavesGuardadas `json:"jwks"`
		Casos []struct {
			Nome, Token, Quem, Impressao, Motivo string
		} `json:"casos"`
	}
	if err = json.Unmarshal(b, &f); err != nil || len(f.Casos) < 30 {
		t.Fatal(err, len(f.Casos))
	}
	for _, c := range f.Casos {
		chaves := &chavesDiscord{agora: func() time.Time { return time.UnixMilli(f.Agora) }}
		f.Jwks.Em = chaves.agora()
		if err = chaves.poe(f.Jwks); err != nil {
			t.Fatal(err)
		}
		chaves.tentou = chaves.agora() // ninguém busca nada na rede
		conf := novoConferente(func(string) bool { return true }, chaves.para, chaves.agora)
		id, err := conf.confere(c.Token, c.Quem, c.Impressao)
		if m := ""; err != nil {
			if m = motivoDoErro(err); m != c.Motivo || id != "" {
				t.Errorf("%s: deu %q (%q), queria %q", c.Nome, m, id, c.Motivo)
			}
		} else if c.Motivo != "" || id != c.Quem {
			t.Errorf("%s: passou como %q, queria %q", c.Nome, id, c.Motivo)
		}
	}
}

func TestProvaRecusada(t *testing.T) {
	d, outro := novoDiscord(t, "k1"), novoDiscord(t, "k1") // mesma etiqueta, outra chave
	c := com([]string{idDono, idAna}, d)
	p := strings.Split(d.prova(idAna, impAna, nil), ".")
	dono := strings.Split(d.prova(idDono, impAna, nil), ".")
	nada := base64.RawURLEncoding.EncodeToString([]byte(`{"alg":"none"}`))
	caixa := corpoDe(idAna, impAna, nil)
	caixa["SUB"] = caixa["sub"]
	delete(caixa, "sub")
	for _, caso := range []struct {
		nome, token string
		quer        error
	}{
		{"boa", strings.Join(p, "."), nil},
		{"corpo de outra pessoa com a assinatura desta", p[0] + "." + dono[1] + "." + p[2], errProvaErrada},
		{"alg none", nada + "." + p[1] + "." + p[2], errProvaErrada},
		{"alg none sem assinatura", nada + "." + p[1] + ".", errProvaErrada},
		{"assinada por quem não é o Discord", outro.prova(idAna, impAna, nil), errAssinatura},
		{"prova do certificado de outro", d.prova(idAna, impOutra, nil), errProvaErrada},
		{"cabeçalho com outra caixa", d.assina(campos{"ALG": "RS256", "KID": "k1"}, corpoDe(idAna, impAna, nil)), errProvaErrada},
		{"corpo com outra caixa", d.assina(campos{"alg": "RS256", "kid": "k1"}, caixa), errProvaErrada},
		{"corpo null", d.assina(campos{"alg": "RS256", "kid": "k1"}, nil), errProvaErrada},
		{"exp que estoura a conta", d.prova(idAna, impAna, campos{"exp": 1e300}), nil},
		{"exp negativo", d.prova(idAna, impAna, campos{"exp": -1e300}), errProvaVencida},
		{"iat que estoura a conta", d.prova(idAna, impAna, campos{"iat": 1e300}), errRelogio},
		{"maior que o limite", d.prova(idAna, impAna, campos{"x": strings.Repeat("x", maxToken)}), errProvaErrada},
		{"só pontos", strings.Repeat(".", 8000), errProvaErrada},
	} {
		id, err := c.confere(caso.token, idAna, impAna)
		quer(t, caso.nome, err, caso.quer)
		if (err == nil) != (id == idAna) {
			t.Errorf("%s: id %q com erro %v", caso.nome, id, err)
		}
	}
	// no ligar ninguém é anunciado: quem diz o ID é a prova
	if id, err := c.confere(dono[0]+"."+dono[1]+"."+dono[2], "", impAna); id != idDono || err != nil {
		t.Error(id, err)
	}
}

// Quem só tem o endereço do servidor não pode descobrir quem está na lista.
func TestProvaForaDaListaNaoEntrega(t *testing.T) {
	d, falso := novoDiscord(t, "k1"), novoDiscord(t, "k1")
	c := com([]string{idAna}, d)
	for nome, faz := range map[string]func(id string) string{
		"assinatura falsa":      func(id string) string { return falso.prova(id, impAna, nil) },
		"de outro aplicativo":   func(id string) string { return d.prova(id, impAna, campos{"aud": "x"}) },
		"de outro certificado":  func(id string) string { return d.prova(id, impOutra, nil) },
		"vencida":               func(id string) string { return d.prova(id, impAna, campos{"exp": 1}) },
		"do futuro":             func(id string) string { return d.prova(id, impAna, campos{"iat": 1e12}) },
		"etiqueta desconhecida": func(id string) string { return discordFalso{falso.k, "k9"}.prova(id, impAna, nil) },
	} {
		_, dentro := c.confere(faz(idAna), "", impAna)
		_, fora := c.confere(faz(idFora), "", impAna)
		if dentro == nil || !errors.Is(fora, dentro) {
			t.Errorf("%s: quem está na lista dá %v, quem não está dá %v", nome, dentro, fora)
		}
	}
	id, err := c.confere(d.prova(idFora, impAna, nil), "", impAna)
	if quer(t, "provou quem é, e está fora", err, errNaoLiberado); id != "" {
		t.Error("devolveu o ID de quem foi recusado")
	}
}

// A busca da chave pode levar segundos, e o dono tira a pessoa nesse meio tempo.
func TestProvaRemovidaNoMeio(t *testing.T) {
	d := novoDiscord(t, "k1")
	c := com(nil, d)
	dentro, busca := true, c.chaves
	c.pode = func(string) bool { return dentro }
	c.chaves = func(kid string) []*rsa.PublicKey { dentro = false; return busca(kid) }
	_, err := c.confere(d.prova(idAna, impAna, nil), "", impAna)
	quer(t, "removida durante a conta", err, errNaoLiberado)
}

// Uma rajada de provas falsas não pode tomar o núcleo do vídeo: nunca duas contas RSA ao mesmo tempo, e uma pausa depois de cada
// uma, antes de dar a vez. O relógio é o do synctest: as contas não gastam nada, e sobram as pausas.
func TestProvaUmaContaPorVez(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		d, outro := discordFalso{chaveDiscord(), "k1"}, novoDiscord(t, "k2")
		c := com([]string{idAna}, outro, d)
		boa, falsa := d.prova(idAna, impAna, nil), discordFalso{novoDiscord(t, "").k, ""}.prova(idAna, impAna, nil)

		todas, chave := c.chaves, *outro.jwk().rsa()
		c.chaves = func(string) []*rsa.PublicKey { return []*rsa.PublicKey{&chave} }
		veio := make(chan error, 1)
		c.vez <- struct{}{} // alguém está fazendo a conta dele
		go func() { _, err := c.confere(boa, "", impAna); veio <- err }()
		synctest.Wait()
		chave = *d.jwk().rsa() // a certa só chega agora: quem não esperou a vez já recusou a prova
		<-c.vez
		quer(t, "quem esperou a vez", <-veio, nil)

		c.chaves = todas
		inicio := time.Now()
		var fim sync.WaitGroup
		for range 3 {
			fim.Go(func() {
				_, err := c.confere(falsa, "", impAna)
				quer(t, "a falsa, sem etiqueta", err, errAssinatura)
			})
		}
		fim.Go(func() {
			_, err := c.confere(boa, "", impAna)
			quer(t, "a boa no meio das falsas", err, nil)
		})
		fim.Wait()
		// sem etiqueta, são duas contas por prova: uma com cada chave
		if d := time.Since(inicio); d != 7*respiro {
			t.Errorf("7 contas levaram %v, esperava %v", d, 7*respiro)
		}
	})
}

func TestImpressaoUnica(t *testing.T) {
	dois := func(h string) string { // AB:CD:…, como vem na oferta
		var p []string
		for i := 0; i < len(h); i += 2 {
			p = append(p, strings.ToUpper(h[i:i+2]))
		}
		return strings.Join(p, ":")
	}
	ana, outra := "a=fingerprint:sha-256 "+dois(impAna), "a=fingerprint:sha-256 "+dois(impOutra)
	oferta := func(linhas ...string) string {
		return "v=0\r\n" + strings.Join(linhas, "\r\n") + "\r\nm=application 9\r\n"
	}
	for nome, o := range map[string]string{
		"uma": oferta(ana), "a mesma em cada parte": oferta(ana, "m=video 9", ana), "fim de linha só com \\n": "v=0\n" + ana + "\n",
	} {
		i, err := impressaoUnica(o)
		if err != nil || i != impAna {
			t.Errorf("%s: %q %v", nome, i, err)
		}
	}
	_, real := ofertaDeAmigo(t, "H265r")
	if i, err := impressaoUnica(real); err != nil || len(i) != 64 {
		t.Errorf("oferta de verdade: %q %v", i, err)
	}
	for nome, o := range map[string]string{
		"nenhuma": oferta(), "a da Ana antes": oferta(ana, outra), "a da Ana depois": oferta(outra, "m=video 9", ana),
		"outro resumo junto": oferta(ana, "a=fingerprint:sha-512 "+dois(impAna)), "só outro resumo": oferta("a=fingerprint:sha-1 " + dois(impAna)),
		"curta":                    oferta("a=fingerprint:sha-256 AB:CD"),
		"segunda que não dá ler":   oferta(ana, "a=fingerprint:sha-256 "+dois(impOutra)+" x"),
		"segunda sem valor":        oferta("a=fingerprint", ana),
		"segunda em maiúsculas":    oferta(ana, "A=FINGERPRINT:sha-256 "+dois(impOutra)),
		"segunda depois de um \\r": oferta(ana + "\r" + outra),
	} {
		i, err := impressaoUnica(o)
		if quer(t, nome, err, errOferta); i != "" {
			t.Errorf("%s: devolveu %q", nome, i)
		}
	}
}
