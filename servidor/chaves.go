// SPDX-License-Identifier: GPL-3.0-or-later

package main

import (
	"crypto/ecdh"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"log"
	"math/big"
	"net/http"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

// As chaves públicas com que o Discord assina as provas. Ficam no disco para o servidor conferir provas mesmo quando o
// Discord não responde, e o servidor só vai buscar outras quando aparece uma que ele não conhece.

const (
	urlChaves      = "https://discord.com/api/oauth2/keys"
	arquivoChaves  = "chaves-discord.json"
	validadeChaves = 30 * 24 * time.Hour
	entreBuscas    = time.Minute
	prazoBusca     = 5 * time.Second // quem está ligando desiste em 8 s
	maxResposta    = 64 << 10
	minimoRSA      = 256 // bytes do módulo: 2048 bits, o mesmo do core/identity/jwt.ts; a do Discord tem 4096
)

type jwk struct {
	Kty string `json:"kty"`
	Kid string `json:"kid,omitempty"`
	Use string `json:"use,omitempty"`
	Alg string `json:"alg,omitempty"`
	N   string `json:"n"`
	E   string `json:"e"`
}

// rsa devolve nil para a chave que não serve para conferir RS256.
func (k jwk) rsa() *rsa.PublicKey {
	n, err1 := b64(k.N)
	e, err2 := b64(k.E)
	if errors.Join(err1, err2) != nil || k.Kty != "RSA" || (k.Use != "" && k.Use != "sig") || (k.Alg != "" && k.Alg != "RS256") ||
		len(n) < minimoRSA || len(e) > 4 {
		return nil
	}
	return &rsa.PublicKey{N: new(big.Int).SetBytes(n), E: int(new(big.Int).SetBytes(e).Int64())}
}

type chavesGuardadas struct {
	Em   time.Time `json:"em"` // quando o Discord as entregou
	Keys []jwk     `json:"keys"`
}

type chavesDiscord struct {
	url     string
	arquivo string
	agora   func() time.Time

	busca  sync.Mutex // uma busca de cada vez; quem precisa de uma chave nova espera a que está no ar
	tentou time.Time

	mu sync.Mutex // separado: quem usa uma chave conhecida não espera a busca de ninguém
	g  chavesGuardadas
}

// abreChaves começa com as do disco. Arquivo ruim só custa uma busca: nada dele é aproveitado.
func abreChaves(pasta string, agora func() time.Time) *chavesDiscord {
	c := &chavesDiscord{url: urlChaves, arquivo: filepath.Join(pasta, arquivoChaves), agora: agora}
	b, err := leProtegido(c.arquivo)
	if err == nil {
		var g chavesGuardadas
		if err = json.Unmarshal(b, &g); err == nil {
			err = c.poe(g)
		}
	}
	if err != nil && !errors.Is(err, fs.ErrNotExist) {
		log.Printf("chaves do Discord guardadas em %s não servem, busco de novo: %v", c.arquivo, err)
	}
	return c
}

// para devolve as chaves que podem ter assinado um token com esta etiqueta; sem etiqueta, todas. Se não conhece, busca:
// no máximo uma vez por minuto, porque a etiqueta vem de quem ainda não provou nada.
func (c *chavesDiscord) para(kid string) []*rsa.PublicKey {
	if k := c.acha(kid); k != nil {
		return k
	}
	c.busca.Lock()
	defer c.busca.Unlock()
	if k := c.acha(kid); k != nil {
		return k // chegou enquanto este esperava
	}
	agora := c.agora()
	if !c.tentou.IsZero() && agora.Sub(c.tentou) < entreBuscas {
		return nil
	}
	c.tentou = agora
	if err := c.baixa(agora); err != nil {
		log.Printf("sem as chaves do Discord: %v", err)
		return nil
	}
	return c.acha(kid)
}

func (c *chavesDiscord) acha(kid string) (r []*rsa.PublicKey) {
	c.mu.Lock()
	defer c.mu.Unlock()
	// do futuro: foram guardadas com o relógio errado, e sem isto valeriam até lá
	if idade := c.agora().Sub(c.g.Em); idade >= validadeChaves || idade < -folgaRelogio {
		return nil
	}
	for _, k := range c.g.Keys {
		if p := k.rsa(); p != nil && (kid == "" || kid == k.Kid) {
			r = append(r, p)
		}
	}
	return r
}

// poe troca todas: a chave que o Discord tirou do ar deixa de valer aqui também.
func (c *chavesDiscord) poe(g chavesGuardadas) error {
	serve := false
	for _, k := range g.Keys {
		serve = serve || k.rsa() != nil
	}
	if !serve {
		return errors.New("nenhuma chave RSA que sirva")
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	c.g = g
	return nil
}

var clienteDiscord = &http.Client{
	Timeout: prazoBusca,
	// quem diz qual é a chave é só este endereço: um desvio para outro lugar é erro
	CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
}

func (c *chavesDiscord) baixa(agora time.Time) error {
	pedido, err := http.NewRequest(http.MethodGet, c.url, nil)
	if err != nil {
		return err
	}
	pedido.Header.Set("Accept", "application/json")
	pedido.Header.Set("User-Agent", "telinha-servidor")
	r, err := clienteDiscord.Do(pedido)
	if err != nil {
		return err
	}
	defer r.Body.Close()
	if r.StatusCode != http.StatusOK {
		return fmt.Errorf("o Discord respondeu %d", r.StatusCode)
	}
	b, err := io.ReadAll(io.LimitReader(r.Body, maxResposta))
	if err != nil {
		return err
	}
	var g chavesGuardadas
	if err = json.Unmarshal(b, &g); err != nil {
		return err
	}
	g.Em = agora.Round(0).UTC() // só a hora de parede: o outro relógio do Go para com o aparelho dormindo
	if err = c.poe(g); err != nil {
		return err
	}
	if b, err = json.Marshal(g); err == nil {
		err = gravaInteiro(c.arquivo, b)
	}
	if err != nil {
		log.Printf("as chaves do Discord valem só até o servidor desligar: %v", err)
	}
	return nil
}

// A chave deste servidor (X25519). O endereço que os amigos colam é a parte pública dela: não é segredo, e quem não está na
// lista não faz nada com ele.

const (
	arquivoChave  = "chave"
	marcaEndereco = "telinha-live-1|endereco"
)

func leChave(pasta string) (*ecdh.PrivateKey, error) {
	arquivo := filepath.Join(pasta, arquivoChave)
	texto, err := leProtegido(arquivo)
	if err != nil {
		return nil, err
	}
	b, err := b64(strings.TrimSpace(string(texto)))
	if err == nil {
		var k *ecdh.PrivateKey
		if k, err = ecdh.X25519().NewPrivateKey(b); err == nil {
			return k, nil
		}
	}
	return nil, fmt.Errorf("%s não é a chave de um servidor: apague e use o comando prepara, que cria outra (o endereço muda)", arquivo)
}

// novaChave troca a chave, e com ela o endereço: quem só tem o antigo não liga mais.
func novaChave(pasta string) (*ecdh.PrivateKey, error) {
	k, err := ecdh.X25519().GenerateKey(rand.Reader)
	if err != nil {
		return nil, err
	}
	texto := base64.RawURLEncoding.EncodeToString(k.Bytes()) + "\n"
	return k, gravaInteiro(filepath.Join(pasta, arquivoChave), []byte(texto))
}

// escreveEndereco: TL1- e 48 letras, com 32 bytes de chave pública e 4 de conferência, que pegam uma letra trocada.
func escreveEndereco(publica *ecdh.PublicKey) string {
	b := publica.Bytes()
	r := sha256.Sum256(append([]byte(marcaEndereco), b...))
	return "TL1-" + base64.RawURLEncoding.EncodeToString(append(b, r[:4]...))
}
