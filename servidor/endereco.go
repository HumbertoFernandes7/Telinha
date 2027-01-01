// SPDX-License-Identifier: GPL-3.0-or-later

package main

import (
	"context"
	"fmt"
	"net"
	"slices"
	"time"
)

// O endereço pela interface (-interface wlan0), para o serviço que liga sozinho: o roteador pode dar outro IP ao aparelho,
// e a porta do vídeo abre num endereço só. Mudou, o programa sai com erro e o systemd liga de novo no endereço certo.

// confereEndereco é de quanto em quanto tempo o serviço olha se o IP dele ainda é o mesmo.
const confereEndereco = 10 * time.Second

// ipv4sDa lista os IPv4 da interface. Sem nenhum (o Wi-Fi ainda não entrou), é erro.
func ipv4sDa(nome string) ([]net.IP, error) {
	i, err := net.InterfaceByName(nome)
	if err != nil {
		return nil, err
	}
	enderecos, err := i.Addrs()
	if err != nil {
		return nil, err
	}
	var ips []net.IP
	for _, e := range enderecos {
		if rede, ok := e.(*net.IPNet); ok {
			if ip := rede.IP.To4(); ip != nil {
				ips = append(ips, ip)
			}
		}
	}
	if len(ips) == 0 {
		return nil, fmt.Errorf("a interface %s ainda não tem endereço IPv4", nome)
	}
	return ips, nil
}

// vigiaEndereco volta com erro quando a interface tem outro endereço e o nosso não está mais lá, em duas olhadas seguidas.
// Interface sem endereço nenhum é o Wi-Fi caindo: costuma voltar com o mesmo, e a live continua.
func vigiaEndereco(ctx context.Context, nosso net.IP, le func() ([]net.IP, error), passo <-chan time.Time) error {
	trocado := false
	for {
		select {
		case <-ctx.Done():
			return nil
		case <-passo:
		}
		ips, err := le()
		mudou := err == nil && !slices.ContainsFunc(ips, nosso.Equal)
		if mudou && trocado {
			return fmt.Errorf("o endereço deste aparelho mudou de %s para %s", nosso, ips[0])
		}
		trocado = mudou
	}
}
