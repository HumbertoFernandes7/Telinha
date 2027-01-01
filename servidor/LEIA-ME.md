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
./telinha-servidor -ip 192.168.0.110 -token-arquivo token -modo-teste
```

Sem `-modo-teste` só o `/estado` responde: as mensagens, o WHIP, o WHEP e a página não existem.

`-ip` é o endereço do aparelho na rede de casa e a única porta de vídeo abre só nele (8788/udp). A combinação fica em
`127.0.0.1:8787`, que só o próprio aparelho alcança. Para usar do PC, abra um túnel e deixe a janela aberta:

```sh
ssh -N -L 8787:127.0.0.1:8787 usuario@192.168.0.110
```

Se o aparelho não deixa abrir túnel (`AllowTcpForwarding no`), a ponte leva os pedidos pela própria sessão de ssh, sem porta
nenhuma aberta nele; fechou a ponte, o servidor desliga:

```
node teste/ponte.mjs servidor.log ssh -T usuario@192.168.0.110 "./telinha-servidor -ip 192.168.0.110 -token-arquivo token -modo-teste -http -"
```

| Opção | Padrão | |
|---|---|---|
| `-max-espectadores` | 5 | quantos assistem ao mesmo tempo |
| `-total-mbps` | 45 | quanto o aparelho envia, somando todos |
| `-live-mbps` | 20 | teto da live |
| `-interface` | vazio | no lugar de `-ip`: usa o IPv4 dela e sai se ele mudar |
| `-stun` | vazio | servidor STUN (`endereço:porta`), para quem assiste de fora de casa |
| `-http`, `-porta-video` | `127.0.0.1:8787`, 8788 | `0.0.0.0` é recusado; `-` (só com `-modo-teste`) fala pela entrada e saída do programa |
| `-modo-teste` | desligado | liga as mensagens, o WHIP, o WHEP e a página; exige `-http` em `127.0.0.1` ou `-` |
| `-prazo-conectar` | 15s | quanto uma oferta pode demorar a conectar, só com `-modo-teste` (resposta copiada à mão: `180s`) |

O teto de quem transmite é o total, menos uns 10% de cabeçalhos, dividido por quem assiste (3 = 13,6 Mbps, 4 = 10,2). Se
ficaria abaixo de 8 Mbps, o próximo é recusado. Ele também desce com a perda (ver Internet ruim). O token também pode vir em `TELINHA_TOKEN`; ele nunca aparece no log.

Com `-stun`, a resposta leva também o endereço público, pela mesma porta UDP: nada se abre no roteador. Não resolve
roteador com NAT simétrico. Quem está de fora precisa de um STUN do lado dele, e a combinação ainda não chega lá fora.

## Internet ruim

Tudo em `banda.go`, conferido uma vez por segundo:

- **Perda de um amigo, ou de até metade deles:** os outros não sentem. O que volta para ele fica em 25% do vídeo dele, e os
  pedidos de quadro completo, em 3 e depois um a cada 5 s. Com mais de 15% de perda por 10 s, e os outros bem, ele sai
  (`internetFraca`).
- **Perda de mais da metade, do único amigo, ou de quem transmite até aqui:** acima de 10%, o teto desce 20% a cada 2 s, até
  3 Mbps. Ninguém sai. Com menos de 2% por 3 s, volta 5% por segundo; entre 2% e 10%, 5% a cada 10 s.
- **Internet no limite:** se o corte vem até 6 s depois de uma subida, e de novo perto do mesmo teto (8%), a subida para lá
  espera o dobro: 20 s, 40, até 160, e depois um degrau a cada 10 s. Longe dele, o ritmo normal: um soluço de Wi-Fi corta em
  qualquer teto, e não pode segurar a live embaixo. A espera volta ao começo com 6 s no teto cheio, 5 min sem corte, um corte
  em outro teto, ou quando alguém sai da live.
- **Tela parada, menu, saguão:** a perda só é medida a cada 200 pacotes; até lá o teto não mexe e ninguém sai pelo que já
  passou. E o teto só sobe no segundo em que a entrada usou pelo menos metade dele.
- **Quem transmite ignora o teto:** acima de 1,5 vez ele, na média de 3 s, a live acaba (`semBanda`).

O log diz cada descida do teto, com o motivo, e quem saiu. No `/estado`: `teto_mbps` abaixo de `teto_sem_perda_mbps` é corte
por perda; `perda_entrada_pct` é a de quem transmite; em cada amigo, `perda_pct`, `reenvio_mbps`, `reenvio_negado` e
`quadro_negado`. O `saida_mbps` da live soma os reenvios.

## Ligado junto com o aparelho

A pasta `instalacao` transforma o servidor num serviço (systemd e nftables), com usuário próprio. Copie os arquivos dela e o
programa para uma pasta do aparelho e rode `sudo sh instalar.sh`. Repetir atualiza, e o programa de antes fica em
`/usr/local/lib/telinha-servidor/anterior`.

- **Disco:** ele só enxerga o próprio programa e o endereço do DNS, e não grava nada.
- **Rede:** a `63_telinha_servidor.nft` vale só para o usuário dele. Passam o vídeo pela 8788 e o DNS. O próprio aparelho, o
  roteador e a rede de casa ficam fora, menos as portas altas UDP, porque quem transmite pode estar na mesma casa.
- **Endereço:** `-interface wlan0` no lugar de `-ip`. Se o roteador trocar o IP, ele sai e liga de novo no certo.
- **Do PC, sem túnel:** `instalacao/ponte.py` faz no aparelho o outro lado da `teste/ponte.mjs`. Fechar a ponte não desliga
  mais o servidor.

Estado: `systemctl status telinha-servidor` e `journalctl -u telinha-servidor`.

## Mensagens (modo de teste)

`POST /mensagem`, com o token e `Content-Type: application/json`, até 32 KB:
`{"v":1,"n":7,"op":"iniciar",…}`. Operações: `estado`, `iniciar`, `entrar`, `tirar`, `encerrar`. A resposta repete o
`n`, vem com 200 mesmo quando `op` é `erro`, e traz em `avisos` o que aconteceu desde a anterior. Sem mensagem por 15 s,
a live de um `iniciar` acaba.

## Quem pode usar

Ainda não vale para as lives: por enquanto só os comandos existem. O servidor vai saber quem é a pessoa pela prova
assinada do Discord, e só aceitar quem está nesta lista. Os comandos mexem nos arquivos de `/var/lib/telinha-servidor`
(outra pasta: `-dados <pasta>`, logo depois do nome do comando):

```sh
telinha-servidor prepara -dono <ID>      # uma vez só: cria a chave e a lista, e mostra o endereço
telinha-servidor endereco [-novo]        # mostra o endereço, ou troca por outro
telinha-servidor lista
telinha-servidor liberar <ID> <nome>
telinha-servidor remover <ID>
telinha-servidor dono <ID>               # passa o servidor para outra pessoa
```

`<ID>` é o do Discord. Rode com o usuário do servidor, nunca como root: o servidor não conseguiria ler o arquivo novo e
seguiria com a lista velha. A pasta é só dele (`chmod 700`); se ela ainda não existe, crie antes com
`sudo install -d -m 700 -o <usuário> /var/lib/telinha-servidor`.

`acesso.json` pode ser editado à mão. Com um erro nele o servidor não liga; já ligado, continua com a última lista boa e
os comandos recusam mudar até ele ser consertado.

## Provar o caminho, sem o Discord

1. No aparelho, o servidor com `-modo-teste -prazo-conectar 180s -stun stun.l.google.com:19302`. No PC, o túnel.
2. No PC: `node teste\caminho.mjs --token-arquivo token --video video.h265`. Ele abre o `prova.exe`
   (`native-capture\build.cmd --test`), que manda o vídeo gravado sem usar a placa. Para capturar de verdade:
   `--programa ..\native-capture\bin\telinha-live.exe --fonte window:<HWND>`.
3. Quem assiste abre `teste/assistir.html` do disco, manda a oferta, e cola a resposta que o `caminho.mjs` mostrar.

## Para quem for escrever o transmissor

Nunca recomece a numeração RTP no mesmo SSRC. O SRTP trata o número repetido como ataque e joga fora, e a imagem para.
Ao reiniciar o codificador, continue a sequência ou refaça a conexão.

## Testar

- **Página:** com o servidor em `-modo-teste` e o túnel aberto, `http://localhost:8787` no Chrome ou no Edge. Uma aba transmite a tela de teste, outra
  assiste. Libere o microfone: ele não é transmitido. Sem ele faltam os dados da placa, e o Chrome esconde o endereço do
  PC: a conexão só fecha se o firewall do aparelho deixar entrar a porta 8788, e o do G5S não deixa.
  Para não digitar: `http://localhost:8787/#token=...&modo=assistir&n=3`.
- **Automáticos:** `go test ./...` (~1 min; `-short` pula os mais lentos). Não pegam incompatibilidade com o navegador.
- **Carga sem navegador (Linux):** compile `./carga` do mesmo jeito e, com o servidor no ar:
  `TELINHA_TOKEN="$(cat token)" ./carga -ip 192.168.0.110 -pid "$(pidof telinha-servidor)" -espectadores 3 -mbps 15`.
  No mesmo aparelho, isso mede o processador, não o Wi-Fi.
- **Estado:** `curl -H "Authorization: Bearer $(cat token)" http://127.0.0.1:8787/estado`

## Desinstalar

Ligado à mão: pare com Ctrl+C e apague o programa, o arquivo `token` e a pasta `/var/lib/telinha-servidor`; ele não grava
mais nada. Como serviço: `sudo sh instalar.sh remover`.

## Licenças

GPL-3.0-or-later, como o Telinha. Dependências, com versão fixa no `go.mod`: [Pion](https://github.com/pion) (MIT) e o
que ele traz (`google/uuid`, `wlynxg/anet` e `golang.org/x/*`, BSD de 3 cláusulas).
