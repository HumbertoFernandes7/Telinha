// SPDX-License-Identifier: GPL-3.0-or-later

package main

import (
	"errors"
	"fmt"
	"slices"
	"strconv"
	"strings"

	"github.com/pion/sdp/v3"
	"github.com/pion/webrtc/v4"
)

// Quem oferta é sempre o navegador (ou o Discord). Antes de entregar a oferta ao Pion, ela fica com UM codec de vídeo
// (mais o RTX dele) e o Opus, e esse codec é registrado com os parâmetros que vieram nela. Assim:
//   - o H.265 é aceito com o level-id de quem ofertou: sem ele vale o nível 3.1 (RFC 7798), pouco para 1080p60;
//   - o WebRTC não tem para onde trocar sozinho quando o codificador da placa falha: o codec de quem assiste é fixo.

var (
	errSemVideo = errors.New("a oferta não tem um codec de vídeo que dê para repassar")
	errOferta   = errors.New("oferta SDP inválida")
)

// Endereços numa oferta: cada um vira pacotes que o servidor manda.
const maxCandidatos = 64

// Na oferta de um amigo que entra pelas mensagens.
const maxCandidatosAmigo = 24

// formato é um codec da oferta, com os parâmetros exatamente como vieram.
type formato struct {
	nome    string // como na oferta: H265, H264, AV1, opus
	pt      uint8
	rtx     uint8 // 0 = sem RTX
	relogio uint32
	canais  uint16
	fmtp    string
}

func (f formato) video() bool { return !strings.EqualFold(f.nome, "opus") }

func (f formato) mime() string {
	if f.video() {
		return "video/" + f.nome
	}
	return "audio/" + f.nome
}

func (f formato) capacidade(fb ...webrtc.RTCPFeedback) webrtc.RTPCodecCapability {
	return webrtc.RTPCodecCapability{
		MimeType: f.mime(), ClockRate: f.relogio, Channels: f.canais, SDPFmtpLine: f.fmtp, RTCPFeedback: fb,
	}
}

// parametro lê uma chave do fmtp ("profile-id=1;level-id=123"); ausente, vale o padrão da norma do codec.
func (f formato) parametro(chave, padrao string) string {
	for p := range strings.SplitSeq(f.fmtp, ";") {
		k, v, _ := strings.Cut(strings.TrimSpace(p), "=")
		if strings.EqualFold(k, chave) {
			return strings.ToLower(v)
		}
	}
	return padrao
}

// nivel e o level-id do H.265; ausente, vale 93 (RFC 7798).
func (f formato) nivel() int {
	n, _ := strconv.Atoi(f.parametro("level-id", "93"))
	return n
}

// nivelPara e o menor level-id que decodifica um video deste tamanho; 0 = nenhum dos que usamos.
func nivelPara(largura, altura, fps int) int {
	area := largura * altura
	for _, n := range []struct{ id, area, porSegundo int }{
		{93, 983_040, 33_177_600},
		{120, 2_228_224, 66_846_720},
		{123, 2_228_224, 133_693_440},
		{150, 8_912_896, 267_386_880},
		{153, 8_912_896, 534_773_760},
	} {
		if area <= n.area && area*fps <= n.porSegundo {
			return n.id
		}
	}
	return 0
}

// impressao e a do certificado de quem ofertou, para saber se duas ofertas sao do mesmo PC.
func impressao(oferta string) string {
	_, resto, _ := strings.Cut(oferta, "a=fingerprint:")
	linha, _, _ := strings.Cut(resto, "\n")
	return strings.ToLower(strings.TrimSpace(linha))
}

// mesmoFormato diz se quem aceita `b` consegue decodificar um vídeo em `a`. O nível fica de fora de propósito: cada lado
// anuncia o seu (a placa que codifica, 4.1; a que decodifica, 6.0), e isso não muda o formato do que passa aqui.
func mesmoFormato(a, b formato) bool {
	if !strings.EqualFold(a.nome, b.nome) {
		return false
	}
	igual := func(chave, padrao string) bool { return a.parametro(chave, padrao) == b.parametro(chave, padrao) }
	switch strings.ToUpper(a.nome) {
	case "H265":
		return igual("profile-id", "1") && igual("tier-flag", "0") && igual("tx-mode", "srst")
	case "H264":
		// os 2 primeiros bytes do profile-level-id são o perfil e as restrições; o 3º é o nível
		pa, pb := a.parametro("profile-level-id", "42001f"), b.parametro("profile-level-id", "42001f")
		return igual("packetization-mode", "0") && len(pa) == 6 && len(pb) == 6 && pa[:4] == pb[:4]
	case "AV1":
		return igual("profile", "0")
	}
	return true
}

func repassavel(f formato) bool {
	return slices.Contains([]string{"H265", "H264", "AV1"}, strings.ToUpper(f.nome))
}

// filtraOferta deixa na oferta o primeiro codec de vídeo que `aceita` aprovar (a ordem é a preferência de quem ofertou),
// o RTX dele e o Opus. Devolve a oferta já filtrada e os codecs escolhidos; audio == nil quando a oferta não tem som.
func filtraOferta(oferta string, aceita func(formato) bool) (filtrada string, video formato, audio *formato, err error) {
	if n := strings.Count(oferta, "a=candidate:"); n > maxCandidatos {
		return "", video, nil, fmt.Errorf("%w: %d endereços, o limite é %d", errOferta, n, maxCandidatos)
	}
	var s sdp.SessionDescription
	if err := s.UnmarshalString(oferta); err != nil {
		return "", video, nil, fmt.Errorf("%w: %w", errOferta, err)
	}
	achouVideo := false
	for _, m := range s.MediaDescriptions {
		switch m.MediaName.Media {
		case "video":
			if achouVideo {
				return "", video, nil, fmt.Errorf("%w: mais de um vídeo", errOferta)
			}
			formatos := leFormatos(m)
			i := slices.IndexFunc(formatos, aceita)
			if i < 0 {
				return "", video, nil, errSemVideo
			}
			video, achouVideo = formatos[i], true
			soEste(m, video)
		case "audio":
			if audio != nil {
				return "", video, nil, fmt.Errorf("%w: mais de um som", errOferta)
			}
			formatos := leFormatos(m)
			if i := slices.IndexFunc(formatos, func(f formato) bool { return !f.video() }); i >= 0 {
				audio = &formatos[i]
				soEste(m, *audio)
			}
		}
	}
	if !achouVideo {
		return "", video, nil, errSemVideo
	}
	b, err := s.Marshal()
	return string(b), video, audio, err
}

// leFormatos lê os codecs de uma m-section, na ordem da oferta, já com o RTX casado pelo apt.
func leFormatos(m *sdp.MediaDescription) []formato {
	rtpmap, fmtp := map[string]string{}, map[string]string{}
	for _, a := range m.Attributes {
		pt, resto, _ := strings.Cut(a.Value, " ")
		switch a.Key {
		case "rtpmap":
			rtpmap[pt] = resto
		case "fmtp":
			fmtp[pt] = resto
		}
	}
	rtxDe := map[string]uint8{} // PT do vídeo -> PT do RTX dele
	var saida []formato
	for _, pt := range m.MediaName.Formats {
		n, err := strconv.ParseUint(pt, 10, 7)
		partes := strings.Split(rtpmap[pt], "/") // nome/relógio[/canais]
		if err != nil || len(partes) < 2 {
			continue
		}
		f := formato{nome: partes[0], pt: uint8(n), fmtp: fmtp[pt]}
		if strings.EqualFold(f.nome, "rtx") {
			rtxDe[f.parametro("apt", "")] = f.pt
			continue
		}
		relogio, _ := strconv.ParseUint(partes[1], 10, 32)
		f.relogio = uint32(relogio)
		if len(partes) > 2 {
			canais, _ := strconv.ParseUint(partes[2], 10, 16)
			f.canais = uint16(canais)
		}
		saida = append(saida, f)
	}
	for i := range saida {
		saida[i].rtx = rtxDe[strconv.Itoa(int(saida[i].pt))]
	}
	return saida
}

// soEste tira da m-section todos os codecs menos `f` e o RTX dele.
func soEste(m *sdp.MediaDescription, f formato) {
	fica := []string{strconv.Itoa(int(f.pt))}
	if f.rtx != 0 {
		fica = append(fica, strconv.Itoa(int(f.rtx)))
	}
	m.MediaName.Formats = fica
	m.Attributes = slices.DeleteFunc(m.Attributes, func(a sdp.Attribute) bool {
		if a.Key != "rtpmap" && a.Key != "fmtp" && a.Key != "rtcp-fb" {
			return false
		}
		pt, _, _ := strings.Cut(a.Value, " ")
		return pt != "*" && !slices.Contains(fica, pt)
	})
}

// somaFmtp acrescenta parâmetros ("chave=valor") ao fmtp de um codec numa SDP pronta. Os que já estão lá ficam como estão.
func somaFmtp(texto string, pt uint8, params ...string) string {
	linhas := strings.Split(texto, "\r\n")
	prefixo := fmt.Sprintf("a=fmtp:%d ", pt)
	i := slices.IndexFunc(linhas, func(l string) bool { return strings.HasPrefix(l, prefixo) })
	if i < 0 {
		mapa := slices.IndexFunc(linhas, func(l string) bool { return strings.HasPrefix(l, fmt.Sprintf("a=rtpmap:%d ", pt)) })
		if mapa < 0 {
			return texto
		}
		i = mapa + 1
		linhas = slices.Insert(linhas, i, prefixo)
	}
	for _, p := range params {
		chave, _, _ := strings.Cut(p, "=")
		if (formato{fmtp: strings.TrimPrefix(linhas[i], prefixo)}).parametro(chave, "") != "" {
			continue
		}
		if linhas[i] != prefixo {
			linhas[i] += ";"
		}
		linhas[i] += p
	}
	return strings.Join(linhas, "\r\n")
}
