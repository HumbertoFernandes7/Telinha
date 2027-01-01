#!/bin/sh
# Instala ou atualiza o servidor da live como serviço. No aparelho, como root, na pasta com estes arquivos e o programa:
#   sh instalar.sh [arquivo-do-token]     o token só na primeira vez; sem ele, cria um
#   sh instalar.sh remover                tira tudo, menos o token e o usuário
# Não mexe nas regras do firewall que já existem: soma uma tabela só do servidor.
set -eu
cd "$(dirname "$0")"
pasta=/usr/local/lib/telinha-servidor
regra=/etc/nftables.d/63_telinha_servidor.nft
unidades=/etc/systemd/system
[ "$(id -u)" = 0 ] || { echo "precisa ser root" >&2; exit 1; }

if [ "${1:-}" = remover ]; then
	systemctl disable --now telinha-servidor.service || true
	rm -f "$unidades/telinha-servidor.service" "$unidades/telinha-servidor-trava.service" "$regra" /etc/sysusers.d/telinha-servidor.conf
	nft delete table inet telinha_servidor || true
	rm -rf "$pasta"
	systemctl daemon-reload
	echo "removido; ficaram /etc/telinha-servidor e o usuário"
	exit
fi

for f in telinha-servidor telinha-servidor.service telinha-servidor-trava.service telinha-servidor.sysusers 63_telinha_servidor.nft; do
	[ -s "$f" ] || { echo "falta o arquivo $f" >&2; exit 1; }
done

# o usuário primeiro: a regra da rede vale para o número dele
install -D -m 644 telinha-servidor.sysusers /etc/sysusers.d/telinha-servidor.conf
systemd-sysusers /etc/sysusers.d/telinha-servidor.conf
[ "$(id -u telinha-servidor)" = 960 ] || { echo "o usuário telinha-servidor não é o 960: a trava da rede não valeria" >&2; exit 1; }

# A regra: confere sozinha e depois junto de todas as outras. Um erro aqui deixaria o aparelho sem firewall ao ligar.
nft -c -f 63_telinha_servidor.nft
antes=
[ ! -e "$regra" ] || { antes=$(mktemp); cp "$regra" "$antes"; }
install -m 644 63_telinha_servidor.nft "$regra"
if ! nft -c 'flush ruleset; include "/etc/nftables.nft"'; then
	if [ -n "$antes" ]; then install -m 644 "$antes" "$regra"; else rm -f "$regra"; fi
	echo "a regra não combina com as outras: desfiz" >&2
	exit 1
fi
[ -z "$antes" ] || rm -f "$antes"
nft -f "$regra"

if [ ! -s /etc/telinha-servidor/token ]; then
	install -d -m 700 /etc/telinha-servidor
	umask 077
	if [ -n "${1:-}" ]; then cp "$1" /etc/telinha-servidor/token
	else head -c 16 /dev/urandom | od -An -tx1 | tr -d ' \n' >/etc/telinha-servidor/token; fi
fi
chown root:root /etc/telinha-servidor/token
chmod 600 /etc/telinha-servidor/token

# troca o programa de uma vez, guardando o anterior
install -d -m 755 "$pasta"
[ ! -e "$pasta/telinha-servidor" ] || cp -p "$pasta/telinha-servidor" "$pasta/anterior"
install -m 755 telinha-servidor "$pasta/novo"
mv -f "$pasta/novo" "$pasta/telinha-servidor"

install -m 644 telinha-servidor.service telinha-servidor-trava.service "$unidades/"
systemctl daemon-reload
systemctl enable telinha-servidor.service
systemctl restart telinha-servidor.service
sleep 3
systemctl --no-pager --lines=5 status telinha-servidor.service
