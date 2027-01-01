# Telinha: servidor da live (protótipo)

Recebe **uma** live por WebRTC e repassa para alguns amigos, sem recodificar. Quem transmite manda uma cópia só.
Protótipo para a rede de casa: a combinação é por HTTP (WHIP para transmitir, WHEP para assistir). O encontro por
código, pelos relays do Telinha, vem numa etapa seguinte.

## Compilar

Precisa do Go 1.26 ou mais novo. No PC, para o G5S (Linux de 64 bits ARM), no Git Bash:

```sh
cd servidor
GOOS=linux GOARCH=arm64 CGO_ENABLED=0 go build -trimpath -ldflags "-s -w" -o ../dist/telinha-servidor .
```

É um arquivo só, com a página de teste dentro. Copie para o aparelho e dê `chmod +x`.

## Rodar

```sh
(umask 077; head -c 24 /dev/urandom | base64 > token)          # uma vez só
./telinha-servidor -ip 192.168.0.110 -token-arquivo token
```

`-ip` é o endereço do aparelho na rede de casa e a única porta de vídeo abre só nele (8788/udp). A combinação fica em
`127.0.0.1:8787`, que só o próprio aparelho alcança. Para usar do PC, abra um túnel e deixe a janela aberta:

```sh
ssh -N -L 8787:127.0.0.1:8787 usuario@192.168.0.110
```

| Opção | Padrão | |
|---|---|---|
| `-max-espectadores` | 5 | quantos assistem ao mesmo tempo |
| `-total-mbps` | 45 | quanto o aparelho envia, somando todos |
| `-live-mbps` | 20 | teto da live |
| `-stun` | vazio | servidor STUN (`endereço:porta`), para quem assiste de fora de casa |
| `-http`, `-porta-video` | `127.0.0.1:8787`, 8788 | `0.0.0.0` é recusado |

O teto de quem transmite é o total, menos uns 10% de cabeçalhos, dividido por quem assiste (3 = 13,6 Mbps, 4 = 10,2). Se
ficaria abaixo de 8 Mbps, o próximo é recusado. O token também pode vir em `TELINHA_TOKEN`; ele nunca aparece no log.

Com `-stun`, a resposta leva também o endereço público, pela mesma porta UDP: nada se abre no roteador. Não resolve
roteador com NAT simétrico. Quem está de fora precisa de um STUN do lado dele, e a combinação ainda não chega lá fora.

## Para quem for escrever o transmissor

Nunca recomece a numeração RTP no mesmo SSRC. O SRTP trata o número repetido como ataque e joga fora, e a imagem para.
Ao reiniciar o codificador, continue a sequência ou refaça a conexão.

## Testar

- **Página:** com o túnel aberto, `http://localhost:8787` no Chrome ou no Edge. Uma aba transmite a tela de teste, outra
  assiste. Libere o microfone: ele não é transmitido. Sem ele faltam os dados da placa, e o Chrome esconde o endereço do
  PC: a conexão só fecha se o firewall do aparelho deixar entrar a porta 8788, e o do G5S não deixa.
  Para não digitar: `http://localhost:8787/#token=...&modo=assistir&n=3`.
- **Automáticos:** `go test ./...` (~30 s; `-short` pula os dois mais lentos). Não pegam incompatibilidade com o navegador.
- **Carga sem navegador (Linux):** compile `./carga` do mesmo jeito e, com o servidor no ar:
  `TELINHA_TOKEN="$(cat token)" ./carga -ip 192.168.0.110 -pid "$(pidof telinha-servidor)" -espectadores 3 -mbps 15`.
  No mesmo aparelho, isso mede o processador, não o Wi-Fi.
- **Estado:** `curl -H "Authorization: Bearer $(cat token)" http://127.0.0.1:8787/estado`

## Desinstalar

Pare com Ctrl+C e apague o programa e o arquivo `token`. Ele não grava mais nada, não cria serviço e não mexe no firewall.

## Licenças

GPL-3.0-or-later, como o Telinha. Dependências, com versão fixa no `go.mod`: [Pion](https://github.com/pion) (MIT) e o
que ele traz (`google/uuid`, `wlynxg/anet` e `golang.org/x/*`, BSD de 3 cláusulas).
