# Telinha: servidor da live (protótipo)

Recebe as lives de quem está na lista do dono, uma por pessoa e enquanto [couber](#quem-cabe), e repassa cada uma para alguns
amigos, sem recodificar. Quem transmite manda uma cópia só, e chega pelos relays do Telinha, de qualquer lugar. No modo de teste
não há lista, e a combinação é por HTTP (WHIP para transmitir, WHEP para assistir; `?conta=2` no endereço faz de conta que é
outra pessoa, para haver mais de uma live).

## Compilar

Precisa do Go 1.26.5 ou mais novo. No PC, para o G5S (Linux de 64 bits ARM), no Git Bash:

```sh
cd servidor
GOOS=linux GOARCH=arm64 CGO_ENABLED=0 go build -trimpath -ldflags "-s -w" -o ../dist/telinha-servidor .
```

É um arquivo só, com a página de teste dentro. Copie para o aparelho e dê `chmod +x`.

## Rodar

```sh
(umask 077; head -c 24 /dev/urandom | base64 > token)          # uma vez só
./telinha-servidor -ip 192.168.0.50 -token-arquivo token -modo-teste
```

Sem `-modo-teste` vale a lista de [quem pode usar](#quem-pode-usar), que precisa estar preparada, e por HTTP só o `/estado`
responde: as mensagens, o WHIP, o WHEP e a página não existem.

`-ip` é o endereço do aparelho na rede de casa e a única porta de vídeo abre só nele (8788/udp). A combinação fica em
`127.0.0.1:8787`, que só o próprio aparelho alcança. Para usar do PC, abra um túnel e deixe a janela aberta:

```sh
ssh -N -L 8787:127.0.0.1:8787 usuario@192.168.0.50
```

Se o aparelho não deixa abrir túnel (`AllowTcpForwarding no`), a ponte leva os pedidos pela própria sessão de ssh, sem porta
nenhuma aberta nele; fechou a ponte, o servidor desliga:

```
node teste/ponte.mjs servidor.log ssh -T usuario@192.168.0.50 "./telinha-servidor -ip 192.168.0.50 -token-arquivo token -modo-teste -http -"
```

| Opção | Padrão | |
|---|---|---|
| `-max-espectadores` | 5 | quantos assistem ao mesmo tempo, somando todas as lives. Os canais são 12, ou o dobro disto num aparelho maior |
| `-total-mbps` | 45 | quanto o aparelho envia, somando todos |
| `-live-mbps` | 20 | teto de cada live |
| `-peso-entrada` | 0,5 | quanto cada Mbps que entra tira do que o aparelho envia, da segunda live em diante (no cabo, 0) |
| `-interface` | vazio | no lugar de `-ip`: usa o IPv4 dela e sai se ele mudar |
| `-stun` | vazio | servidor STUN (`endereço:porta`), para quem assiste de fora de casa |
| `-http`, `-porta-video` | `127.0.0.1:8787`, 8788 | `0.0.0.0` é recusado; `-` (só com `-modo-teste`) fala pela entrada e saída do programa |
| `-modo-teste` | desligado | liga as mensagens, o WHIP, o WHEP e a página; exige `-http` em `127.0.0.1` ou `-` |
| `-dados` | `/var/lib/telinha-servidor` | pasta feita pelo comando `prepara`; não convive com `-modo-teste` |
| `-relays` | os 8 do Telinha | outros relays Nostr (`wss://`), separados por vírgula; não convive com `-modo-teste` |
| `-prazo-conectar` | 15s | quanto uma oferta pode demorar a conectar, só com `-modo-teste` (resposta copiada à mão: `180s`) |

O token também pode vir em `TELINHA_TOKEN`; ele nunca aparece no log.

Com `-stun`, a resposta leva também o endereço público, pela mesma porta UDP: nada se abre no roteador. Não resolve
roteador com NAT simétrico. Quem está de fora precisa de um STUN do lado dele.

## Quem cabe

O teto de cada live é o total, menos uns 10% de cabeçalhos, dividido por quem assiste, somando todas (3 = 13,6 Mbps, 4 = 10,2).
Cada live além da primeira pesa mais meio amigo (`-peso-entrada`), e a que está sem ninguém conta um: o lugar que ela guarda. O
teto também desce com a perda (ver Internet ruim).

Uma live ou um amigo a mais só entra se couber nos lugares e se todas as lives continuarem com 8 Mbps ou mais. Vale a ordem de
chegada, até para o dono, e ninguém que já está sai para outro entrar. Com os valores de fábrica: 1 live com até 5 amigos, 2 com 4
ao todo, ou 3 com 4 ao todo. Quem recomeça a própria live fica com o lugar dela.

No G5S, 2 lives de 2 amigos ou 3 de 1, a 8 Mbps cada, usaram até 70% de um núcleo e 94 MB, sem perder nada. Duas pessoas
transmitindo de verdade, a 12 Mbps cada: metade de um núcleo. Para medir, ver [Testar](#testar).

### Outro aparelho

Os limites são de cada aparelho e vêm das opções: `-total-mbps`, `-max-espectadores`, `-live-mbps` e `-peso-entrada`. No serviço
instalado, ponha as suas em `/etc/systemd/system/telinha-servidor.service.d/aparelho.conf`, que o `instalar.sh` não apaga. Um
exemplo, para um aparelho no cabo (os números são só ilustração, meça o seu):

```ini
[Service]
# a linha vazia apaga a do serviço; a de baixo é a dele, com os limites no fim
ExecStart=
ExecStart=/telinha-servidor -interface eth0 -token-arquivo ${CREDENTIALS_DIRECTORY}/token -stun stun.l.google.com:19302 -total-mbps 200 -max-espectadores 20 -peso-entrada 0
Environment=GOMEMLIMIT=400MiB
MemoryMax=512M
```

Depois, `sudo systemctl daemon-reload && sudo systemctl restart telinha-servidor` (derruba quem está no ar). Como o arquivo
repete o `ExecStart`, confira-o quando uma atualização mudar o do serviço.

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
- **Mais de uma live perdendo:** se uma corta (acima de 10%) no mesmo segundo em que outra perde 2% ou mais, o limite é do
  aparelho, como o Wi-Fi dele. A outra também desce, até 20% abaixo do teto da mais alta, e as duas guardam o mesmo limite e
  sobem juntas. Quem perde há 3 s com as outras bem tem a internet ruim: esse corte é só dela. E quem perdia até 10% desce só
  esse degrau: se a perda continua depois dele, não era do aparelho, e até ela passar os cortes das outras não contam.
- **Tela parada, menu, saguão:** a perda só é medida a cada 200 pacotes; até lá o teto não mexe e ninguém sai pelo que já
  passou. E o teto só sobe no segundo em que a entrada usou pelo menos metade dele.
- **Quem transmite ignora o teto:** acima de 1,5 vez ele, na média de 3 s, a live acaba (`semBanda`). Conta tudo o que o programa
  manda, e não só o vídeo.

O log diz cada descida do teto, com o motivo, e quem saiu. No `/estado`: `teto_mbps` abaixo de `teto_sem_perda_mbps` é corte
por perda; `perda_entrada_pct` é a de quem transmite; em cada amigo, `perda_pct`, `reenvio_mbps`, `reenvio_negado` e
`quadro_negado`. O `saida_mbps` soma os reenvios.

O `/estado` tem os números do aparelho e, em `lives`, uma entrada para cada live no ar (lista vazia: nenhuma). Os `teto_mbps`,
`perda_entrada_pct` e os amigos são de cada live. Fora da lista: `entrada_mbps` e `saida_mbps` somando todas, `nivel_mbps` (o
teto sem perda de cada live; 0 sem nenhuma), `lugares` ocupados (cada live ocupa ao menos um) e `acima_do_total` (o que sai passou
do total).

Cada live ganha um `numero` (1, 2, 3... desde que o servidor ligou), e as linhas dela no log começam com `live 3:`. O `/estado` e o
log não têm ID do Discord, nome nem IP das pessoas: os amigos são 6 letras sorteadas.

## Ligado junto com o aparelho

A pasta `instalacao` transforma o servidor num serviço (systemd e nftables), com usuário próprio. Copie os arquivos dela e o
programa para uma pasta do aparelho e rode `sudo sh instalar.sh <ID do dono>`. O ID é só na primeira vez, que cria a chave e a
lista. Repetir atualiza, e o programa de antes fica em `/usr/local/lib/telinha-servidor/anterior`.

- **Disco:** ele só enxerga o próprio programa, o endereço do DNS e os certificados da internet, e só grava na pasta dele,
  `/var/lib/telinha-servidor`.
- **Rede:** a `63_telinha_servidor.nft` vale só para o usuário dele. Passam o vídeo pela 8788, o DNS e a saída pela 443 (os relays
  e as chaves do Discord). O próprio aparelho, o roteador e a rede de casa ficam fora, menos as portas altas UDP, porque quem
  transmite pode estar na mesma casa.
- **Endereço:** `-interface wlan0` no lugar de `-ip`. Se o roteador trocar o IP, ele sai e liga de novo no certo.

Estado: `systemctl status telinha-servidor`, `journalctl -u telinha-servidor` e, com a live no ar,
`curl -H "Authorization: Bearer $(sudo cat /etc/telinha-servidor/token)" http://127.0.0.1:8787/estado`.

## Mensagens

Um JSON de até 32 KB: `{"v":1,"n":7,"op":"iniciar",…}`. A resposta repete o `n`; recusado, `op` é `erro` e `motivo` diz por quê.
Operações: `estado`, `iniciar`, `entrar`, `tirar`, `encerrar`. Sem mensagem de quem transmite por 15 s, a live acaba.

O `estado` fala só da live de quem pergunta: em `live`, a dele, ou vazio se ele não tem e cabe uma. Sem lugar para uma nova, o
`estado` e o `iniciar` dizem `ocupado`. Com `quem`, a live é da própria conta, em outro PC. Da live de outra pessoa não vai o id nem de
quem é: os outros só sabem que algo mudou, ou que não cabe mais. O amigo que não cabe ouve `cheio` (lugares) ou `semBanda`.

- **Pelo canal** (`telinha-live`, um canal de dados WebRTC): ao abrir, o servidor manda um `oi`; os avisos vêm na hora. Só o
  dono pode `lista`, `liberar`, `remover` e `trocarEndereco`. Quem usa o Telinha vem em partes: com `"mais":true` na resposta, a
  seguinte é `{"op":"lista","depois":"<último ID>"}`. `entrar`, `tirar` e `encerrar` dizem em `live` de qual falam: se não é a que
  a pessoa tem no ar, a resposta é `semLive`. Cada pessoa tem até 4 canais abertos (o quinto fecha o mais parado), e quem não lê o que
  recebe perde o canal.
- **No modo de teste:** `POST /mensagem`, com o token e `Content-Type: application/json`. A resposta vem com 200 mesmo no
  `erro`, e traz em `avisos` o que aconteceu desde a anterior.

O canal abre com um pedido só, o `ligar`, que passa pelos relays cifrado para este servidor: leva a prova de quem é e a oferta
da conexão, e volta a resposta ou o motivo. Fora ele, por lá só passa o `uso`, de [quem usa o Telinha](#quem-usa-o-telinha). Quem
pede repete o pedido, e ouve a mesma resposta no máximo 4 vezes. Até 8 pedidos esperam o canal abrir. Com os lugares tomados, quem
chega fica com o de quem já espera há 3 s. Se todos forem mais novos que isso, quem tem menos de 2 fica com um de quem passou de
2, e os outros ouvem `muitosPedidos`.

## Quem pode usar

Sem `-modo-teste`, só transmite quem está nesta lista. O servidor sabe quem é a pessoa pela prova assinada do Discord, e
combina a live com ela por um canal cifrado, com as mesmas mensagens de cima. É uma live por conta, e ela é da conta naquele PC:
outra conta, ou a mesma em outro PC, não mexe nela. Quem assiste não precisa estar na lista.

Os pedidos chegam por 8 relays públicos, os mesmos do Telinha. O servidor é que liga neles (TCP 443): nenhuma porta se abre para
isso, e basta um no ar. Eles só servem para ligar: se todos caírem, a live e quem assiste continuam. O log diz quando um
conecta ou cai.

O endereço (`TL1-…`) não é segredo, porque quem não está na lista não usa. Mas um estranho que o tenha pode mandar pedidos
falsos. O limite de pedidos é de cada relay, e nunca de uma pessoa: o ID dela é público, e qualquer um gastaria a vez dela.
Para calar alguém ele precisa encher todos os relays sem parar. As provas são conferidas uma de cada vez, com uma folga para o
vídeo entre elas: no meio de uma enxurrada, ligar demora cerca de 1 s a mais. Com a live no ar, um relay que traga mais de 1000
mensagens ou 2 MB em 10 s fica de fora por 5 min. Saem no máximo 4 ao mesmo tempo (ou a metade, com menos de 8); os outros
esperam os 10 s acabarem. Se o log disser que há pedidos sem resposta e ninguém conseguir ligar, troque o endereço
(`endereco -novo`) e passe o novo a quem está na lista.

Os comandos mexem nos arquivos de `/var/lib/telinha-servidor` (outra pasta: `-dados <pasta>`, logo depois do nome do comando).
Com o servidor ligado, o que eles mudam passa a valer em uns 2 s: quem sai perde a live e o canal, e trocar o endereço não
derruba quem já está no canal.

```sh
telinha-servidor prepara -dono <ID>      # uma vez só: cria a chave e a lista, e mostra o endereço
telinha-servidor endereco [-novo]        # mostra o endereço, ou troca por outro
telinha-servidor lista                   # e também quem usa o Telinha
telinha-servidor liberar <ID> <nome>
telinha-servidor remover <ID>
telinha-servidor dono <ID>               # passa o servidor para outra pessoa
```

`<ID>` é o do Discord. Rode com o usuário do servidor, nunca como root: o servidor não conseguiria ler o arquivo novo e
seguiria com a lista velha. A pasta é só dele (`chmod 700`); se ela ainda não existe, crie antes com
`sudo install -d -m 700 -o <usuário> /var/lib/telinha-servidor`.

`acesso.json` pode ser editado à mão. Com um erro nele o servidor não liga; já ligado, continua com a última lista boa e
os comandos recusam mudar até ele ser consertado.

## Quem usa o Telinha

Para o dono escolher quem liberar sem ter de procurar em todos os amigos, o servidor anota quem usa o Telinha. Uma vez por dia o
Telinha de quem autorizou o aplicativo no Discord manda um `uso`, cifrado como o `ligar` e com a mesma prova de quem é. Ele vale
para todo mundo, e anotar não libera ninguém. Cada pessoa é atendida até 5 vezes por dia; depois disso ouve `muitosPedidos`.

- **O que fica guardado**, em `pessoas.json`: o ID do Discord, o nome de usuário e o dia do último uso (no horário de Brasília). Não
  fica o endereço de internet, a hora, a call, a live, a versão nem os amigos. O log não diz ID nem nome.
- **Por quanto tempo:** sem prazo, e ninguém sai sozinho. Cabem 20.000, só para o disco não encher: cheio, quem é novo não entra,
  e o log diz isso uma vez por dia.
- **Quem vê:** só o dono, na configuração do Telinha e no comando `lista`.
- **Apagar alguém:** desligue o servidor, tire a pessoa do arquivo (e a vírgula que sobrar antes do `]`) e ligue de novo. Com ele
  ligado, quem usasse o Telinha enquanto você edita sumiria junto. Se a pessoa usar o Telinha de novo, ela volta.

O nome é o que o Telinha da pessoa disse: confira o ID antes de liberar alguém pelo terminal. Com `pessoas.json` estragado o
servidor liga do mesmo jeito: recomeça a lista vazia e guarda o arquivo como `pessoas.json.ruim` (o seguinte, `.ruim2`, e assim
por diante). O histórico está ali. Para recuperar, desligue o servidor, conserte o `.ruim` e junte as pessoas dele às do
`pessoas.json` atual, cada ID uma vez só. Pôr um no lugar do outro apagaria quem entrou depois.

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
- **Carga sem navegador:** o `./carga` faz os transmissores e os amigos, contra um servidor em `-modo-teste`. Compile com
  `GOOS=linux GOARCH=arm64 CGO_ENABLED=0 go build -o ../dist/carga ./carga` (aparelho) ou `go build -o ../dist/carga.exe ./carga`
  (PC com Windows). `-lives` é quantos transmitem (padrão 1), `-espectadores` quantos assistem **cada** live, e `-mbps` a taxa de
  **cada** uma. Ele manda essa taxa mesmo que o teto seja menor, e o servidor encerra quem passa de 1,5 vez o teto: com 2 lives
  de 2 amigos o teto é 9, então use `-mbps 8`.
  - No mesmo aparelho, mede o processador e a memória, não o Wi-Fi:
    `TELINHA_TOKEN="$(cat token)" ./carga -ip 192.168.0.50 -pid "$(pidof telinha-servidor)" -lives 2 -mbps 8`
  - De um PC, com o túnel aberto e o token do servidor em `TELINHA_TOKEN`, o Wi-Fi entra na conta (`-ip` é o do PC):
    `./carga.exe -ip 192.168.0.20 -lives 2 -mbps 8`. O processador, a memória e a temperatura do aparelho ficam sem medir, e o
    `-temp-max` não vale: acompanhe por lá.
- **Estado:** `curl -H "Authorization: Bearer $(cat token)" http://127.0.0.1:8787/estado`

## Desinstalar

Ligado à mão: pare com Ctrl+C e apague o programa, o arquivo `token` e a pasta `/var/lib/telinha-servidor`; ele não grava
mais nada. Como serviço: `sudo sh instalar.sh remover`.

## Licenças

GPL-3.0-or-later, como o Telinha. Dependências, com versão fixa no `go.mod`: [Pion](https://github.com/pion) (MIT) e o
que ele traz (`google/uuid`, `wlynxg/anet` e `golang.org/x/*`, BSD de 3 cláusulas).
