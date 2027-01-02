// SPDX-License-Identifier: GPL-3.0-or-later

// telinha-servidor recebe as lives, uma por pessoa e enquanto couber, e repassa cada uma a quem assiste, sem recodificar. Quem
// transmite está na lista do dono e combina tudo por um canal cifrado (canal.go); no modo de teste, por HTTP. Ver LEIA-ME.md.
package main

import (
	"context"
	"crypto/sha256"
	"errors"
	"flag"
	"fmt"
	"log"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"
	"time"
)

const minimoToken = 20

type config struct {
	ip              net.IP
	portaVideo      int
	http            string
	stun            string // vazio: só a rede de casa
	token           [sha256.Size]byte
	maxEspectadores int
	totalMbps       float64
	liveMbps        float64
	pesoEntrada     float64       // o que cada live além da primeira gasta para entrar, em amigos
	modoTeste       bool          // liga o POST /mensagem, o WHIP, o WHEP e a pagina
	prazoConectar   time.Duration // 0: o padrao
	interfaceRede   string        // vazio: o endereço veio em -ip e não é vigiado
	dados           string        // a pasta com a lista e a chave; vazia no modo de teste, que não tem conta
	relays          []*url.URL    // por onde chegam os pedidos; nenhum no modo de teste
}

// prazo e quanto quem mandou a oferta tem para conectar.
func (c config) prazo() time.Duration {
	if c.prazoConectar == 0 {
		return prazoConectar
	}
	return c.prazoConectar
}

func leConfig(args []string, ambiente func(string) string) (config, error) {
	var c config
	var ip, arquivo, relays string
	f := flag.NewFlagSet("telinha-servidor", flag.ContinueOnError)
	f.StringVar(&ip, "ip", "", "endereço deste aparelho na rede de casa, por onde o vídeo passa (este ou -interface)")
	f.StringVar(&c.interfaceRede, "interface", "", "no lugar de -ip: usa o IPv4 desta interface (ex.: wlan0) e sai se ele mudar, para o serviço ligar de novo no certo")
	f.IntVar(&c.portaVideo, "porta-video", 8788, "porta UDP do vídeo")
	f.StringVar(&c.http, "http", "127.0.0.1:8787", "endereço da combinação (WHIP/WHEP) e da página de teste; com -modo-teste, - usa a entrada e a saída do programa, sem abrir porta (ver linha.go)")
	f.StringVar(&arquivo, "token-arquivo", "", "arquivo com o token (ou a variável TELINHA_TOKEN)")
	f.IntVar(&c.maxEspectadores, "max-espectadores", 5, "quantos podem assistir ao mesmo tempo, somando todas as lives")
	f.Float64Var(&c.totalMbps, "total-mbps", 45, "quanto o aparelho envia no total, somando todos")
	f.Float64Var(&c.liveMbps, "live-mbps", 20, "teto de cada live, com folga de gente")
	f.Float64Var(&c.pesoEntrada, "peso-entrada", 0.5, "quanto cada Mbps que entra tira do que sai, da segunda live em diante (no cabo, 0)")
	f.StringVar(&c.stun, "stun", "", "servidor STUN (endereço:porta), para quem assiste de fora de casa; vazio desliga")
	f.BoolVar(&c.modoTeste, "modo-teste", false, "liga as mensagens por POST, o WHIP, o WHEP e a página (só em 127.0.0.1)")
	f.StringVar(&c.dados, "dados", "", "pasta feita pelo comando prepara (padrão "+pastaDados+"); não convive com -modo-teste")
	f.StringVar(&relays, "relays", "", "relays Nostr, separados por vírgula (vazio: os mesmos do Telinha); não convive com -modo-teste")
	f.DurationVar(&c.prazoConectar, "prazo-conectar", prazoConectar, "quanto uma oferta pode demorar a conectar (só com -modo-teste)")
	if err := f.Parse(args); err != nil {
		return c, err
	}

	var err error
	if c.interfaceRede != "" {
		if ip != "" {
			return c, errors.New("-ip e -interface: informe só um dos dois")
		}
		ips, err := ipv4sDa(c.interfaceRede)
		if err != nil {
			return c, err
		}
		c.ip = ips[0]
	} else if c.ip = net.ParseIP(ip).To4(); c.ip == nil || c.ip.IsUnspecified() {
		return c, errors.New("-ip: informe o IPv4 deste aparelho na rede de casa (ex.: 192.168.0.50), não 0.0.0.0")
	}
	if c.http != semPorta {
		maquina, _, falha := net.SplitHostPort(c.http)
		if h := net.ParseIP(maquina); falha != nil || h == nil || h.IsUnspecified() {
			return c, errors.New("-http: informe um IP e uma porta (ex.: 127.0.0.1:8787), não todas as interfaces")
		}
		if c.modoTeste && maquina != "127.0.0.1" {
			return c, errors.New("-modo-teste: o -http tem de ser 127.0.0.1 ou -")
		}
	} else if !c.modoTeste {
		return c, errors.New("-http -: só com -modo-teste")
	}
	if c.prazoConectar <= 0 || !c.modoTeste && c.prazoConectar != prazoConectar {
		return c, errors.New("-prazo-conectar: só com -modo-teste, e maior que zero")
	}
	if c.modoTeste && c.dados != "" {
		return c, errors.New("-modo-teste e -dados: no modo de teste quem tem o token faz tudo, e a lista não valeria nada")
	}
	if c.modoTeste && relays != "" {
		return c, errors.New("-modo-teste e -relays: no modo de teste ninguém chega pelos relays")
	}
	if !c.modoTeste {
		if c.dados == "" {
			c.dados = pastaDados
		}
		if relays == "" {
			relays = strings.Join(relaysDoTelinha, ",")
		}
		if c.relays, err = leRelays(relays); err != nil {
			return c, err
		}
	}
	if c.stun != "" {
		if h, p, err := net.SplitHostPort(c.stun); err != nil || h == "" || p == "" {
			return c, errors.New("-stun: informe endereço e porta (ex.: stun.exemplo.com:3478)")
		}
	}
	if c.maxEspectadores < 1 || c.totalMbps/cabecalhos < pisoMbps || c.liveMbps < 1 {
		return c, fmt.Errorf("limites inválidos: ao menos 1 espectador, total de %.1f Mbps e live de 1 Mbps", pisoMbps*cabecalhos)
	}

	if !(c.pesoEntrada >= 0 && c.pesoEntrada <= 10) { // assim o NaN também não passa
		return c, errors.New("-peso-entrada: de 0 a 10")
	}

	token := ambiente("TELINHA_TOKEN")
	if token == "" && arquivo != "" {
		if token, err = leToken(arquivo, ambiente("CREDENTIALS_DIRECTORY")); err != nil {
			return c, err
		}
	}
	if len(token) < minimoToken {
		return c, fmt.Errorf("falta o token, com %d caracteres ou mais: -token-arquivo ou TELINHA_TOKEN (ver LEIA-ME.md)", minimoToken)
	}
	c.token = sha256.Sum256([]byte(token)) // daqui em diante só o resumo fica na memória
	return c, nil
}

// credenciais é a pasta em que o systemd entrega o token ao serviço (LoadCredential). Ele a fecha por conta própria e libera o
// arquivo por ACL, que aparece como leitura do grupo: ali, conferir o modo recusaria um token que ninguém mais lê.
func leToken(arquivo, credenciais string) (string, error) {
	info, err := os.Stat(arquivo)
	if err != nil {
		return "", err
	}
	doSystemd := credenciais != "" && filepath.Dir(arquivo) == filepath.Clean(credenciais)
	if !doSystemd && runtime.GOOS != "windows" && info.Mode().Perm()&0o077 != 0 {
		return "", fmt.Errorf("outros usuários conseguem ler o token: chmod 600 %s", arquivo)
	}
	b, err := os.ReadFile(arquivo)
	return strings.TrimSpace(string(b)), err
}

func main() {
	log.SetFlags(log.Ltime)
	// Um núcleo só. O trabalho é mandar um pacote atrás do outro, e com vários o Go gasta mais procurando serviço em cada
	// um do que trabalhando. Medido no G5S com 3 espectadores a 15 Mbps: 63% de um núcleo com 1, 101% com 8, e o mesmo
	// atraso. A variável GOMAXPROCS continua valendo.
	if os.Getenv("GOMAXPROCS") == "" {
		runtime.GOMAXPROCS(1)
	}
	var c config
	var err error
	if args := os.Args[1:]; ehComando(args) {
		err = comando(args, os.Stdout, os.Getuid())
	} else if c, err = leConfig(args, os.Getenv); err == nil {
		err = roda(c)
	}
	if errors.Is(err, flag.ErrHelp) {
		return
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, "erro:", err)
		os.Exit(1)
	}
}

func roda(c config) error {
	_ = os.Unsetenv("TELINHA_TOKEN")
	s := &servidor{cfg: c}
	var err error
	if !c.modoTeste {
		if s.portaria, err = abrePortaria(s, c.dados, time.Now); err != nil {
			return err
		}
	}
	if s.mux, s.desvio, err = abreMux(c.ip, c.portaVideo); err != nil {
		return err
	}
	defer s.mux.Close()
	web := &http.Server{
		Addr: c.http, Handler: s.rotas(), MaxHeaderBytes: 16 << 10,
		ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 10 * time.Second, WriteTimeout: 20 * time.Second,
	}

	sinal, solta := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer solta()
	caiu := make(chan error, 2)
	go func() {
		if c.http == semPorta {
			caiu <- atendeLinhas(os.Stdin, os.Stdout, web.Handler, prazoSemLinha)
		} else {
			caiu <- web.ListenAndServe()
		}
	}()
	if c.interfaceRede != "" {
		passo := time.NewTicker(confereEndereco)
		defer passo.Stop()
		go func() {
			if err := vigiaEndereco(sinal, c.ip, func() ([]net.IP, error) { return ipv4sDa(c.interfaceRede) }, passo.C); err != nil {
				caiu <- err
			}
		}()
	}
	if c.modoTeste {
		log.Printf("modo de teste: mensagens em %s, vídeo em %s:%d/udp", c.http, c.ip, c.portaVideo)
	} else {
		go s.portaria.acompanha(sinal)
		go novoCarteiro(s.portaria).trabalha(sinal, c.relays)
		log.Printf("só quem está na lista transmite, e chega por %d relays: vídeo em %s:%d/udp, e o /estado em http://%s",
			len(c.relays), c.ip, c.portaVideo, c.http)
	}

	select {
	case err = <-caiu:
	case <-sinal.Done():
		_ = web.Close()
	}
	s.encerra("o servidor foi desligado")
	return err
}
