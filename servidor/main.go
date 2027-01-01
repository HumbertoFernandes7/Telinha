// SPDX-License-Identifier: GPL-3.0-or-later

// telinha-servidor recebe UMA live por WebRTC (WHIP) e repassa a quem assiste (WHEP), sem recodificar. Protótipo para a
// rede de casa: a combinação por código, pelos mesmos relays do Telinha, vem numa etapa seguinte. Ver LEIA-ME.md.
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
	"os"
	"os/signal"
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
}

func leConfig(args []string, ambiente func(string) string) (config, error) {
	var c config
	var ip, arquivo string
	f := flag.NewFlagSet("telinha-servidor", flag.ContinueOnError)
	f.StringVar(&ip, "ip", "", "endereço deste aparelho na rede de casa, por onde o vídeo passa (obrigatório)")
	f.IntVar(&c.portaVideo, "porta-video", 8788, "porta UDP do vídeo")
	f.StringVar(&c.http, "http", "127.0.0.1:8787", "endereço da combinação (WHIP/WHEP) e da página de teste")
	f.StringVar(&arquivo, "token-arquivo", "", "arquivo com o token (ou a variável TELINHA_TOKEN)")
	f.IntVar(&c.maxEspectadores, "max-espectadores", 5, "quantos podem assistir ao mesmo tempo")
	f.Float64Var(&c.totalMbps, "total-mbps", 45, "quanto o aparelho envia no total, somando todos")
	f.Float64Var(&c.liveMbps, "live-mbps", 20, "teto da live, com folga de gente")
	f.StringVar(&c.stun, "stun", "", "servidor STUN (endereço:porta), para quem assiste de fora de casa; vazio desliga")
	if err := f.Parse(args); err != nil {
		return c, err
	}

	if c.ip = net.ParseIP(ip).To4(); c.ip == nil || c.ip.IsUnspecified() {
		return c, errors.New("-ip: informe o IPv4 deste aparelho na rede de casa (ex.: 192.168.0.110), não 0.0.0.0")
	}
	maquina, _, err := net.SplitHostPort(c.http)
	if h := net.ParseIP(maquina); err != nil || h == nil || h.IsUnspecified() {
		return c, errors.New("-http: informe um IP e uma porta (ex.: 127.0.0.1:8787), não todas as interfaces")
	}
	if c.stun != "" {
		if h, p, err := net.SplitHostPort(c.stun); err != nil || h == "" || p == "" {
			return c, errors.New("-stun: informe endereço e porta (ex.: stun.exemplo.com:3478)")
		}
	}
	if c.maxEspectadores < 1 || c.totalMbps/cabecalhos < pisoMbps || c.liveMbps < 1 {
		return c, fmt.Errorf("limites inválidos: ao menos 1 espectador, total de %.1f Mbps e live de 1 Mbps", pisoMbps*cabecalhos)
	}

	token := ambiente("TELINHA_TOKEN")
	if token == "" && arquivo != "" {
		if token, err = leToken(arquivo); err != nil {
			return c, err
		}
	}
	if len(token) < minimoToken {
		return c, fmt.Errorf("falta o token, com %d caracteres ou mais: -token-arquivo ou TELINHA_TOKEN (ver LEIA-ME.md)", minimoToken)
	}
	c.token = sha256.Sum256([]byte(token)) // daqui em diante só o resumo fica na memória
	return c, nil
}

func leToken(arquivo string) (string, error) {
	info, err := os.Stat(arquivo)
	if err != nil {
		return "", err
	}
	if runtime.GOOS != "windows" && info.Mode().Perm()&0o077 != 0 {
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
	c, err := leConfig(os.Args[1:], os.Getenv)
	if errors.Is(err, flag.ErrHelp) {
		return
	}
	if err == nil {
		err = roda(c)
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, "erro:", err)
		os.Exit(1)
	}
}

func roda(c config) error {
	_ = os.Unsetenv("TELINHA_TOKEN")
	mux, desvio, err := abreMux(c.ip, c.portaVideo)
	if err != nil {
		return err
	}
	defer mux.Close()
	s := &servidor{cfg: c, mux: mux, desvio: desvio}
	web := &http.Server{
		Addr: c.http, Handler: s.rotas(), MaxHeaderBytes: 16 << 10,
		ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 10 * time.Second, WriteTimeout: 20 * time.Second,
	}

	sinal, solta := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer solta()
	caiu := make(chan error, 1)
	go func() { caiu <- web.ListenAndServe() }()
	log.Printf("página e combinação em http://%s, vídeo em %s:%d/udp", c.http, c.ip, c.portaVideo)

	select {
	case err = <-caiu:
	case <-sinal.Done():
		_ = web.Close()
	}
	s.encerra("o servidor foi desligado")
	return err
}
