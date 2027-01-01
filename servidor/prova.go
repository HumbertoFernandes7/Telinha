// SPDX-License-Identifier: GPL-3.0-or-later

package main

import (
	"crypto"
	"crypto/rsa"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"slices"
	"strings"
	"time"
)

// Quem é a pessoa: o id_token que o Discord assinou para ela, pedido com um nonce que é o resumo do certificado DTLS dela.
// Copiar o token não adianta: falta a chave privada do certificado. É a mesma conferência de verifyPeerIdentity
// (src/plugins/telinha/core/identity/verify.ts), e os dois lados leem os casos de testdata/provas.json.

// Os mesmos valores de core/identity/config.ts.
const (
	clienteTelinha = "1565419793446862929"
	emissor        = "https://discord.com"
	contextoNonce  = "telinha-dtls-v1"
	folgaRelogio   = 5 * time.Minute
	carencia       = 7 * 24 * time.Hour // depois do exp, que é de ~60 min
	maxToken       = 8192
	respiro        = 5 * time.Millisecond
)

var (
	errSemProva     = errors.New("sem a prova de identidade")
	errProvaErrada  = errors.New("a prova não é desta pessoa, desta conexão ou do Discord")
	errProvaVencida = errors.New("a prova venceu")
	errRelogio      = errors.New("a prova é do futuro: o relógio daqui ou o do Discord está errado")
	errSemChaves    = errors.New("sem a chave do Discord que assinou a prova")
	errNaoLiberado  = errors.New("a pessoa não está na lista")

	// separada das outras erradas porque o "ligar" não responde a ela: quem inventa provas está sondando
	errAssinatura = fmt.Errorf("%w: a assinatura não é dele", errProvaErrada)
)

var (
	reID        = regexp.MustCompile(`^\d{17,20}$`)
	reImpressao = regexp.MustCompile(`(?m)^a=fingerprint:(\S+)[ \t]+([0-9A-Fa-f:]+)[ \t]*\r?$`)
	reResumo    = regexp.MustCompile(`^[0-9a-f]{64}$`)
)

// impressaoUnica devolve a única impressão de certificado da oferta, em 64 letras hex. Com duas diferentes, o Pion usaria
// uma e não avisaria: a prova seria conferida contra a de uma pessoa, e a conexão fechada com o certificado de outra.
func impressaoUnica(oferta string) (string, error) {
	achadas := reImpressao.FindAllStringSubmatch(oferta, -1)
	// uma linha que só um dos dois leitores entende também é motivo de recusa
	if len(achadas) == 0 || len(achadas) != strings.Count(strings.ToLower(oferta), "a=fingerprint") {
		return "", fmt.Errorf("%w: sem impressão de certificado que dê para ler", errOferta)
	}
	var unica string
	for _, a := range achadas {
		h := strings.ToLower(strings.ReplaceAll(a[2], ":", ""))
		if !strings.EqualFold(a[1], "sha-256") || !reResumo.MatchString(h) || (unica != "" && h != unica) {
			return "", fmt.Errorf("%w: mais de uma impressão de certificado", errOferta)
		}
		unica = h
	}
	return unica, nil
}

// nonceDa é o nonce com que o Telinha pede a prova para o certificado desta impressão.
func nonceDa(impressao string) string {
	r := sha256.Sum256([]byte(contextoNonce + "|sha-256:" + impressao))
	return base64.RawURLEncoding.EncodeToString(r[:])
}

// b64 recusa o que o Go deixaria passar: quebra de linha no meio, como no verify.ts, e bits soltos no fim.
func b64(s string) ([]byte, error) {
	if s == "" || strings.ContainsAny(s, "\r\n") {
		return nil, errors.New("base64url inválido")
	}
	return base64.RawURLEncoding.Strict().DecodeString(s)
}

// objeto lê uma parte do token. Num mapa, e não num struct: o struct do Go aceita "ALG" no lugar de "alg".
func objeto(s string) (o map[string]any, err error) {
	b, err := b64(s)
	if err == nil {
		err = json.Unmarshal(b, &o)
	}
	return o, err
}

// paraNos diz se o token foi feito para o aplicativo do Telinha. Com vários destinos, o azp tem de ser ele (OIDC 3.1.3.7).
func paraNos(aud, azp any) bool {
	varios, _ := aud.([]any)
	return aud == clienteTelinha || slices.Contains(varios, any(clienteTelinha)) && (len(varios) == 1 || azp == clienteTelinha)
}

// conferente diz de quem é uma prova. Não sabe nada de rede: as chaves chegam por `chaves`.
type conferente struct {
	pode   func(id string) bool              // a lista, na hora da pergunta
	chaves func(kid string) []*rsa.PublicKey // vazio: o Discord não tem essa chave, ou não respondeu
	agora  func() time.Time
	vez    chan struct{} // de fazer a conta RSA. Canal, e não Mutex: o relógio do synctest anda com gente esperando nele
}

func novoConferente(pode func(string) bool, chaves func(string) []*rsa.PublicKey, agora func() time.Time) *conferente {
	return &conferente{pode: pode, chaves: chaves, agora: agora, vez: make(chan struct{}, 1)}
}

// assinou faz uma conta RSA de cada vez no servidor inteiro, e respira antes de dar a vez. Com a chave do Discord (4096 bits) ela
// leva uns 2 ms no G5S, no mesmo núcleo que repassa a imagem: uma rajada de provas falsas, sem isto, pararia o vídeo.
func (c *conferente) assinou(k *rsa.PublicKey, resumo, assinatura []byte) bool {
	c.vez <- struct{}{}
	defer func() { <-c.vez }()
	defer time.Sleep(respiro)
	return rsa.VerifyPKCS1v15(k, crypto.SHA256, resumo, assinatura) == nil
}

// confere devolve o ID de quem apresentou a prova, se ela vale nesta conexão e a pessoa está na lista. Aprova o mesmo que
// o verify.ts, mas pergunta do mais barato para o mais caro: a conta RSA é a última.
//
// `quem` é o ID que foi anunciado; vazio só quando ninguém anunciou nenhum (ligar). `impressao` vem de impressaoUnica.
//
// Quem está fora da lista passa pelas mesmas perguntas, e só ouve errNaoLiberado depois de provar quem é. Responder antes
// contaria quem está na lista a qualquer um que inventasse um token.
func (c *conferente) confere(token, quem, impressao string) (string, error) {
	if token == "" {
		return "", errSemProva
	}
	p := strings.SplitN(token, ".", 4)
	if len(token) > maxToken || len(p) != 3 {
		return "", errProvaErrada
	}
	cab, err1 := objeto(p[0])
	corpo, err2 := objeto(p[1])
	assinatura, err3 := b64(p[2])
	_, critico := cab["crit"]
	id, _ := corpo["sub"].(string)
	exp, temExp := corpo["exp"].(float64)
	iat, temIat := corpo["iat"].(float64)
	nbf, _ := corpo["nbf"].(float64) // sem ele, 0: sempre no passado
	if errors.Join(err1, err2, err3) != nil || cab["alg"] != "RS256" || critico ||
		!reID.MatchString(id) || (quem != "" && quem != id) ||
		corpo["iss"] != emissor || !paraNos(corpo["aud"], corpo["azp"]) || corpo["nonce"] != nonceDa(impressao) ||
		!temExp || !temIat {
		return "", errProvaErrada
	}
	// em milissegundos e float, como no verify.ts: nenhum número do token estoura a conta
	agora, folga := float64(c.agora().UnixMilli()), float64(folgaRelogio.Milliseconds())
	if exp*1000+float64(carencia.Milliseconds())+folga <= agora {
		return "", errProvaVencida
	}
	if max(iat, nbf)*1000-folga > agora {
		return "", errRelogio
	}

	kid, _ := cab["kid"].(string)
	chaves := c.chaves(kid)
	if len(chaves) == 0 {
		return "", errSemChaves
	}
	assinado := sha256.Sum256([]byte(p[0] + "." + p[1]))
	if !slices.ContainsFunc(chaves, func(k *rsa.PublicKey) bool { return c.assinou(k, assinado[:], assinatura) }) {
		return "", errAssinatura
	}
	if !c.pode(id) { // perguntada aqui no fim: a chave e a vez podem levar segundos, e o dono pode ter tirado a pessoa
		return "", errNaoLiberado
	}
	return id, nil
}
