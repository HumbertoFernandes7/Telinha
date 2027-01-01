/*
 * Telinha, transmissão de tela P2P dentro do Discord
 * Copyright (c) 2026 Humberto Fernandes
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// ============================================================================
// PROTOCOLO TELINHA v1
//
// ATENCAO: o "amigo virtual" no navegador (tools/telinha-peer/) implementa este
// MESMO protocolo. As duas copias PRECISAM ficar em sincronia: app id, derivacao
// da sala, relays, servidores ICE, handshake, nomes das acoes, formato das
// mensagens, metadado do stream e versao. Mudou aqui, mude la (e vice-versa).
//
// Este arquivo tambem e importado pelo native.ts (processo main do Electron):
// nada aqui pode depender do navegador/Discord em tempo de carga.
//
// Fluxo (Trystero 0.26, estrategia Nostr):
// 1. joinRoom({ appId: APP_ID, password?, relayConfig: { urls: RELAY_URLS }, rtcConfig: { iceServers: ICE_SERVERS } }, roomId)
// 2. onPeerHandshake: cada lado envia HelloMessage e le o do outro. O handshake NUNCA rejeita
//    (rejeitar faz o Trystero repetir o peer em loop, ~100x/s): peer com hello invalido/versao
//    diferente e ignorado; peer cujo discordUserId nao esta no nosso canal de voz (com
//    rejectOutsiders ligado) nao recebe presenca nem stream e seus pedidos sao ignorados.
// 3. "presence": para cada peer novo admitido ao entrar e para todos a cada mudanca.
// 4. "watch" { op: "start" }: o transmissor faz room.addStream(stream, { target: peerId,
//    metadata: { kind: STREAM_KIND_SCREEN } }) so para esse peer; { op: "stop" } →
//    room.removeStream(stream, { target: peerId }). Ao parar de transmitir: presenca com
//    streaming:false e removeStream para todos. O espectador recebe em onPeerStream.
// 5. Resposta do transmissor (opcional, adicionada sem mudar PROTOCOL_VERSION), na MESMA acao
//    "watch", transmissor → espectador (WatchReplyMessage):
//      { op: "pending" }            o pedido espera a aprovacao do transmissor (opcao "aprovar
//                                   quem vai assistir"); o espectador estende o prazo de resposta
//                                   (ate ~60 s + folga) e mostra "aguardando aprovacao".
//      { op: "denied", reason }     o transmissor nao vai mandar (ou parou de mandar) o stream:
//                                   reason = "kicked" (expulso), "declined" (recusado),
//                                   "timeout" (pedido de aprovacao expirou; pode pedir de novo) ou
//                                   "duplicate" (outra conexao na sala diz ter o mesmo discordUserId).
//                                   O espectador para de esperar e mostra o motivo.
//    So e enviado a peers admitidos (quem esta fora do canal de voz continua sem resposta).
//    Compatibilidade: isWatchMessage so aceita "start"/"stop", entao versoes antigas ignoram essas
//    mensagens (o amigo virtual em tools/telinha-peer/ ja trata pending/denied); o lado novo ignora
//    "reason" desconhecido tratando como "declined".
// 6. Prova de identidade do Discord (opcional, adicionada sem mudar PROTOCOL_VERSION; docs/identity.md):
//    - o hello pode trazer `idToken`: id_token OIDC do Discord (JWT RS256, escopo openid) cujo `nonce`
//      amarra o token ao certificado DTLS persistente de quem o envia (rtcConfig.certificates);
//    - acao ACTION_IDENTITY ("identity") { idToken }: token novo/renovado durante a sala, enviado uma vez
//      a cada peer compativel (quem autoriza no meio da call nao precisa reconectar);
//    - quem recebe confere assinatura (JWKS do Discord), aud = nosso client id, sub = discordUserId
//      anunciado e nonce = hash do fingerprint DTLS que o peer usou NESTA conexao, so depois do DTLS
//      conectado. Peer sem token = "nao verificado"; prova falsa = ignorado (nunca admitido).
//    Compatibilidade: versoes sem a prova (v0.1.0, amigo virtual) ignoram o campo; mensagens da acao
//    "identity" para quem nao a registrou expiram sozinhas no Trystero (por isso sao raras: uma por
//    token novo por peer). Hellos sem `idToken` continuam validos.
// 7. "Quem pode assistir" (v0.2.0, adicionado sem mudar PROTOCOL_VERSION; regras em core/access.ts):
//    - a presenca anuncia o modo da transmissao em `stream.access`: "all" (todos da call), "friends" (so
//      amigos do Discord com identidade verificada), "approval" (cada pedido espera Permitir/Recusar) ou
//      "password" (com senha). Ausente = "all" (v0.1.0); valor desconhecido e descartado.
//    - com senha, desafio-resposta na propria acao "watch" (a senha nunca trafega):
//        espectador → { op: "start" }
//        transmissor → { op: "password", nonce, attemptsLeft?, wrong? }   nonce aleatorio (16 bytes,
//                     base64url), de uso unico, vale ~2 min; wrong = a ultima prova estava errada
//        espectador → { op: "start", proof }
//          proof = base64url(HMAC-SHA256(chave = UTF-8 da senha (NFC, sem espacos nas pontas),
//                  msg = "telinha-pw-v1|" + nonce + "|" + discordUserId do transmissor + "|" + discordUserId do espectador))
//        prova certa → o stream vem; errada → novo { op: "password", wrong: true, attemptsLeft }; nonce
//        vencido/ja usado → novo { op: "password" } (nao conta como erro); 5 erros → { op: "denied",
//        reason: "tooManyAttempts" } e a conexao e o discordUserId ficam bloqueados ate a transmissao acabar.
//    - novos motivos de "denied": "friendsOnly" (verificado, mas nao e amigo), "notVerified" (modo
//      "friends" e o espectador nao provou a identidade), "tooManyAttempts".
//    - motivo "nogpu": nenhum formato pela placa de vídeo para este espectador (o Telinha não transmite pelo processador); Telinha antigo mostra o genérico "recusou".
//    Compatibilidade: a v0.1.0 ignora `stream.access` e { op: "password" } (parseWatchReply dela so conhece
//    pending/denied): como espectadora de uma transmissao com senha, o pedido dela expira sem resposta; os
//    motivos novos viram "declined" nela.
// 8. Pedido de codec (depois da v0.2.6, adicionado sem mudar PROTOCOL_VERSION): acao ACTION_CODEC ("codec"),
//    espectador → transmissor, { codec: "vp9" } (CodecRequestMessage): o stream chegou, o video vem em H.264 (ou
//    nenhum pacote de video chegou, codec desconhecido; desde a v0.2.8) e nenhum quadro foi decodificado em ~10 s
//    (core/viewing.ts → NO_FRAME_HINT_MS). Na v0.2.7, um por "assistir"; desde a v0.2.8, repetido a cada ~10 s
//    enquanto nenhum quadro chega (no maximo 4 por stream, ate o aviso de 45 s).
//    O transmissor atende so se o codec dele estiver no automatico e o peer estiver recebendo a transmissao em
//    H.264 (desde a v0.2.8, tambem so com a captura dele entregando quadros nos ultimos ~10 s), uma vez por envio:
//    troca so o envio para ele (sem renegociar, como a queda do H.264 por software; core/streaming.ts →
//    onCodecRequest), sem contar como falha do encoder deste PC (pode ser o decodificador de quem pediu).
//    Compatibilidade: versoes sem o pedido (a v0.2.6 e anteriores, o amigo virtual) nao registram a acao e a
//    mensagem expira sozinha no Trystero; codec diferente de "vp9" e ignorado.
// 9. Diagnostico compartilhado (depois da v0.2.8, adicionado sem mudar PROTOCOL_VERSION; core/diagShare.ts): opcao
//    "Compartilhar diagnóstico para ajudar a depurar", desligada por padrao. As duas pontas precisam dela ligada.
//    - a presenca anuncia `caps.diag: true` enquanto a opcao estiver ligada (ausente = desligada ou versao antiga);
//    - acao ACTION_DIAG ("diag"), DiagMessage:
//        quem pede → quem manda   { op: "subscribe" }     comecar a mandar o registro do Telinha deste PC
//        quem pede → quem manda   { op: "unsubscribe" }   parar
//        quem manda → quem pede   { op: "lines", lines: [{ t, level, text }], dropped? }
//          t = hora local de quem manda ("HH:MM:SS.mmm"; nas linhas da sessao anterior "AAAA-MM-DD HH:MM:SS.mmm"),
//          level = "info" | "warn" | "error", text = a linha (ate DIAG_MAX_LINE_CHARS caracteres, sem caracteres de
//          controle, IPs, caminhos de usuario, ids numericos do Discord, o nome da janela capturada nem tokens; os nomes
//          de quem esta na call ficam); ate DIAG_MAX_LINES_PER_MESSAGE linhas por mensagem; dropped = quantas linhas
//          ficaram de fora pelos limites desde a mensagem anterior (inclusive com mais de 10 mensagens esperando o canal).
//    - quem manda so aceita "subscribe" de um peer admitido, no seu canal de voz, com a identidade do Discord verificada
//      e com caps.diag. Depois do "subscribe", sem pergunta nem aviso (so uma linha nas configuracoes e no log), na
//      ordem: as ultimas linhas da sessao anterior (%APPDATA%\Telinha\logs\renderer.log), o mesmo texto do "Copiar
//      diagnóstico" (no maximo uma vez a cada ~30 s por pessoa) e, dali em diante, cada linha nova do log do Telinha
//      (no maximo DIAG_MAX_LINES_PER_SECOND por segundo; o excesso so conta em dropped). Para quando chega
//      "unsubscribe", quando quem pede sai da sala ou do canal de voz, perde a caps.diag ou deixa de passar nas regras,
//      quando a opcao e desligada aqui ou quando qualquer um recarrega o Discord (a conexao cai).
//    - quem pede so aceita "lines" de uma conexao a qual mandou "subscribe" e escreve cada linha no console com o
//      prefixo "[Telinha] [diag <nome>]" (vai para o renderer_js.log do Discord), com a hora de la e a daqui; o que
//      ficou de fora vira no maximo um aviso por segundo. Cada ponta recebe mensagens de ate 1 MB (joinRoom
//      maxReceiveBytes, core/session.ts → MAX_RECEIVE_BYTES; a maior "lines" fica abaixo de ~620 KB).
//    Compatibilidade: versoes sem a acao (a v0.2.8 e anteriores, o amigo virtual) nunca anunciam caps.diag, entao
//    nenhuma mensagem "diag" vai para elas; o sanitizePresence delas descarta o campo novo. Mensagem, linha ou campo
//    malformado e ignorado (parseDiagMessage).
// 10. Placa de video travada (v0.2.9, adicionado sem mudar PROTOCOL_VERSION): na acao "watch", transmissor →
//    espectador, { op: "stuck" }: a placa de video de quem transmite travou no envio para esse espectador (o encoder
//    H.264 nao solta nada; core/streaming.ts → containStuck) e nada vai chegar ate o transmissor reiniciar o Discord.
//    Tambem e a resposta a um "start" ou a um pedido de codec enquanto isso durar, e vale para um video que ja chegava e
//    parou no meio (checkMuted). O espectador para de esperar e mostra "A placa de vídeo de X travou; ele precisa reiniciar
//    o Discord." em vez do aviso generico de 45 s (ate a 0.4.18, com a imagem ja na tela ele ignorava).
//    Compatibilidade: versoes antigas ignoram o op desconhecido (parseWatchReply devolve null) e caem no aviso de 45 s.
// 11. Decodificacao por hardware por perfil (depois da v0.3.2, adicionado sem mudar PROTOCOL_VERSION): a presenca pode
//    trazer `caps.hwDecode`, um objeto VERSIONADO: { v: HW_DECODE_CAPS_VERSION, h264High?: true, h265?: true, av1?: true }.
//    - h264High: este PC decodifica H.264 High (6400xx) na placa de video (mediaCapabilities.decodingInfo do perfil
//      High do receiver, powerEfficient). O transmissor so manda High (core/codec.ts → chooseCodec) quando o
//      espectador anuncia isto E o transmissor codifica High na placa com a sonda WebCodecs do High "ok" neste ambiente;
//      senao, o mesmo H.264 Baseline (42001f) de antes.
//    - so sai quando ha pelo menos uma marca verdadeira (sem nada a anunciar = a presenca de antes);
//    - `v` diferente de HW_DECODE_CAPS_VERSION (uma versao futura que mude o sentido das marcas) = o campo inteiro e
//      ignorado; marca desconhecida (H.265, AV1 nas proximas versoes, sem mudar `v`) e descartada.
//    Compatibilidade: a v0.3.2 e anteriores (e o amigo virtual) descartam o campo no sanitizePresence: como espectadoras
//    nunca anunciam High e recebem o Baseline de sempre; como transmissoras ignoram o campo de quem assiste.
//    - h265 (depois da v0.3.3, a mesma `v`): este PC decodifica H.265 Main na placa de video (mediaCapabilities
//      .decodingInfo "video/H265;<fmtp Main do receiver>", powerEfficient). O Chromium nao tem decodificador H.265 por
//      software, entao sem isto o transmissor NUNCA manda H.265 (core/codec.ts → chooseCodec: H.265 so com ele fixado
//      no formato de video, a placa dos dois lados e a sonda WebCodecs do H.265 "ok" no transmissor; o automatico nunca
//      o escolhe; senao, o H.264 de antes).
//      Compatibilidade: a v0.3.3 le { v: 1, h264High: true, h265: true } como { v: 1, h264High: true } (o parse dela
//      reconstroi o campo so com o h264High), e { v: 1, h265: true } como sem o campo: nunca manda H.265 e o High
//      continua valendo. Como espectadora, a v0.3.3 nunca anuncia h265 e recebe o H.264 de sempre.
//    - av1 (depois da v0.3.3, a mesma `v`): este PC decodifica AV1 Main na placa de video (mediaCapabilities
//      .decodingInfo "video/AV1;<fmtp Main do receiver>", powerEfficient; RTX 30 e mais novas). O transmissor so manda
//      AV1 com o AV1 fixado no formato de video, o encoder AV1 da placa dele confirmado (encodingInfo e a sonda WebCodecs
//      do AV1 "ok") e esta marca de quem assiste (core/codec.ts → whyNoHwOnly); senao, o que o automatico escolheria.
//      Compatibilidade: as versoes que so conhecem h264High/h265 reconstroem o campo sem o av1 (o parse delas monta o
//      objeto so com as marcas conhecidas): nunca mandam AV1 e o resto continua valendo. Como espectadoras, nunca
//      anunciam av1 e recebem o de sempre.
// 12. Live pelo servidor (depois da v0.4.19, adicionado sem mudar PROTOCOL_VERSION; core/server/): o video vai uma vez
//    de quem transmite para um servidor, que o repassa; sala, senha, aprovacao, expulsao e som continuam diretos.
//    - a presenca anuncia `caps.server: 1` em quem SABE RECEBER (Discord de mesa com H.265 na placa), com ou sem a opcao;
//    - na acao "watch", transmissor → espectador, depois de aprovado e no lugar do video:
//      { op: "server", live: "<16 hex>", audio }. Repetido com o mesmo `live`, o espectador faz oferta nova;
//    - acao ACTION_SERVER ("server"), registrada por quem anuncia caps.server e por quem pode
//      transmitir pelo servidor (chaves de core/server/flags.ts):
//        espectador → transmissor   { op: "offer", live, n, sdp, idToken? }   n de 1 a 1000000; uma a cada 800 ms; vale o maior n
//        transmissor → espectador   { op: "answer", live, n, sdp }
//                                   { op: "error", live, n, reason, owner?, mbps? }   reason desconhecido = "server"
//                                   { op: "waiting", live, n, owner }
//        dono → amigo               { op: "address", address: "TL1-…" }   so de amigo com identidade verificada
//    - o som vai pela conexao direta, so a faixa de som, com metadado STREAM_KIND_AUDIO;
//    - motivo "noh265" de "denied": este espectador sabe receber, mas nao abre o H.265 desta live.
//    Compatibilidade: versoes antigas descartam caps.server, ignoram { op: "server" }, a acao "server" e o stream de
//    tipo desconhecido; quem transmite pelo servidor as recusa com "nogpu", que elas ja conhecem.
// ============================================================================

/** Versao do protocolo; vai no handshake (`v`) e na presenca (`v`). */
export const PROTOCOL_VERSION = 1;

/** appId do Trystero (estrategia Nostr). Peers com appId diferente nunca se encontram. */
export const APP_ID = "telinha-v1";

/** Prefixo da sala: hex minusculo de SHA-256("telinha-v1|" + (guildId ?? "dm") + "|" + voiceChannelId). */
export const ROOM_PREFIX = "telinha-v1";

/**
 * Relays Nostr publicos (medidos no spike em 2026-10-28: todos aceitaram E entregaram o evento
 * efemero do Trystero em 3/3 tentativas). O native.ts libera exatamente estes hosts no connect-src.
 */
export const RELAY_URLS = [
    "wss://relay.nostr.dev.br",
    "wss://cdn.satellite.earth",
    "wss://nostr.red5d.dev",
    "wss://nostrcity-club.fly.dev",
    "wss://relay.snort.social",
    "wss://nostr-pub.wellorder.net",
    "wss://nos.lol",
    "wss://relay.primal.net"
];

/** STUN gratuito. Sem TURN na v1: se nao houver caminho P2P direto, a conexao falha. */
export const ICE_SERVERS: RTCIceServer[] = [
    { urls: "stun:stun.l.google.com:19302" },
    { urls: "stun:stun.cloudflare.com:3478" }
];

/** Nomes das acoes do Trystero (maximo 32 bytes cada). */
export const ACTION_PRESENCE = "presence";
export const ACTION_WATCH = "watch";
export const ACTION_IDENTITY = "identity";
export const ACTION_CODEC = "codec";
export const ACTION_DIAG = "diag";
export const ACTION_SERVER = "server";

/** Marcador da mensagem de handshake (onPeerHandshake). */
export const HELLO_TYPE = "telinha-hello";

/** Metadado do addStream: `{ kind: STREAM_KIND_SCREEN }`. */
export const STREAM_KIND_SCREEN = "telinha-screen";
/** Metadado do addStream so com a faixa de som, na live pelo servidor (passo 12). */
export const STREAM_KIND_AUDIO = "telinha-audio";

/**
 * Sonda de `caps.h264HwDecode`: navigator.mediaCapabilities.decodingInfo(H264_PROBE).powerEfficient
 * (false em erro). A mesma configuracao com encodingInfo diz se o envio em H.264 e por hardware.
 * Desde a v0.2.1 o contentType vai com o perfil: "video/H264;" + sdpFmtpLine de uma variante packetization-mode=1
 * (core/codec.ts). O "video/h264" puro abaixo o Chromium le como 42e01f, perfil que a placa de video pode nao codificar.
 * So muda a sonda local: o campo da presenca continua o mesmo booleano. O High (6400xx) e uma consulta a parte, com o
 * fmtp High do receiver, e vai em caps.hwDecode.h264High (passo 11).
 */
export const H264_PROBE = {
    type: "webrtc",
    video: { contentType: "video/h264", width: 1920, height: 1080, bitrate: 8e6, framerate: 60 }
} as const;

/** Maior id_token aceito da rede (um do Discord tem ~1 KB); = MAX_ID_TOKEN_LENGTH em core/identity/config.ts. */
export const MAX_ID_TOKEN_CHARS = 8192;

/** Handshake (primeira e unica mensagem de cada lado no onPeerHandshake). */
export type HelloMessage = {
    type: typeof HELLO_TYPE;
    v: number;
    discordUserId: string;
    username: string;
    /** prova de identidade do Discord (passo 6); ausente em quem nao autorizou o Telinha e na v0.1.0 */
    idToken?: string;
};

/** Acao "identity": id_token novo/renovado durante a sala (passo 6). */
export type IdentityMessage = {
    idToken: string;
};

/** Quem pode assistir a uma transmissao (passo 7). */
export const STREAM_ACCESS_MODES = ["all", "friends", "approval", "password"] as const;
export type StreamAccess = typeof STREAM_ACCESS_MODES[number];

export function isStreamAccess(value: unknown): value is StreamAccess {
    return STREAM_ACCESS_MODES.some(m => m === value);
}

export type PresenceStream = {
    kind: "screen" | "window";
    title: string;
    hasAudio: boolean;
    width: number;
    height: number;
    fps: number;
    /** quem pode assistir (passo 7); ausente = "all" (v0.1.0) */
    access?: StreamAccess;
};

/** Versao de `caps.hwDecode` (passo 11). Muda so se o sentido de uma marca mudar; marca nova nao muda a versao. */
export const HW_DECODE_CAPS_VERSION = 1;

/** Decodificacao por hardware por perfil (passo 11). Ausente = nada alem de h264HwDecode (ou versao antiga). */
export type HwDecodeCaps = {
    v: number;
    /** decodifica H.264 High (6400xx) na placa de video */
    h264High?: boolean;
    /** decodifica H.265 Main na placa de video (depois da v0.3.3; o Chromium nao tem decodificador H.265 por software) */
    h265?: boolean;
    /** decodifica AV1 Main na placa de video (depois da v0.3.3) */
    av1?: boolean;
};

export type PresenceCaps = {
    h264HwDecode: boolean;
    /** "Compartilhar diagnóstico" ligado (passo 9); ausente = desligado ou versao antiga */
    diag?: boolean;
    /** perfis que decodifica na placa de video (passo 11); ausente = so o Baseline de h264HwDecode, ou versao antiga */
    hwDecode?: HwDecodeCaps;
    /** sabe receber a live pelo servidor (passo 12); ausente = nao sabe, ou versao antiga */
    server?: 1;
};

/** Presenca: enviada a cada peer novo ao entrar e a todos em qualquer mudanca. */
export type PresenceMessage = {
    v: number;
    discordUserId: string;
    username: string;
    streaming: boolean;
    stream?: PresenceStream;
    caps: PresenceCaps;
};

/** O `caps.hwDecode` que anunciamos (passo 11): null quando nao ha nada a anunciar (a presenca fica a de antes). */
export function buildHwDecodeCaps(h264High: boolean, h265 = false, av1 = false): HwDecodeCaps | null {
    if (!h264High && !h265 && !av1) return null;
    return { v: HW_DECODE_CAPS_VERSION, ...(h264High ? { h264High: true } : {}), ...(h265 ? { h265: true } : {}), ...(av1 ? { av1: true } : {}) };
}

/** `caps.hwDecode` recebido, so com as marcas conhecidas e verdadeiras; versao diferente ou nada verdadeiro = null. */
export function parseHwDecodeCaps(data: unknown): HwDecodeCaps | null {
    if (!isObject(data) || data.v !== HW_DECODE_CAPS_VERSION) return null;
    return buildHwDecodeCaps(data.h264High === true, data.h265 === true, data.av1 === true);
}

/**
 * Pedido do espectador para o transmissor: comecar/parar de mandar o stream so para ele. `proof` responde a um
 * { op: "password" } (passo 7).
 */
export type WatchMessage =
    | { op: "start"; proof?: string; }
    | { op: "stop"; };

/** Motivo de uma recusa do transmissor (WatchReplyMessage "denied"). */
export type WatchDeniedReason = "kicked" | "declined" | "timeout" | "duplicate" | "friendsOnly" | "notVerified" | "tooManyAttempts" | "nogpu" | "noh265";

/** "A live vai pelo servidor" (passo 12), no lugar do video. */
export type ServerWatchReply = { op: "server"; live: string; audio: boolean; };

/** Resposta do transmissor para o espectador, na mesma acao "watch" (ver os passos 5 e 7 no topo). */
export type WatchReplyMessage =
    | { op: "pending"; }
    | { op: "denied"; reason: WatchDeniedReason; }
    | { op: "password"; nonce: string; attemptsLeft?: number; wrong?: boolean; }
    | { op: "stuck"; }
    | ServerWatchReply;

/** Tudo o que trafega na acao "watch". */
export type WatchActionMessage = WatchMessage | WatchReplyMessage;

/** Acao "codec" (passo 8): o espectador nao decodificou nenhum quadro (video em H.264, ou nenhum pacote) e pede para receber em `codec`. */
export type CodecRequestMessage = {
    codec: "vp9";
};

/** Nivel de uma linha do diagnostico compartilhado (passo 9): o mesmo do log do Telinha. */
export const DIAG_LEVELS = ["info", "warn", "error"] as const;
export type DiagLevel = typeof DIAG_LEVELS[number];

/** Uma linha do registro do Telinha de quem manda (passo 9). */
export type DiagLine = {
    /** hora local de quem manda: "HH:MM:SS.mmm", ou "AAAA-MM-DD HH:MM:SS.mmm" (sessao anterior) */
    t: string;
    level: DiagLevel;
    text: string;
};

/** Acao "diag" (passo 9). */
export type DiagMessage =
    | { op: "subscribe"; }
    | { op: "unsubscribe"; }
    | { op: "lines"; lines: DiagLine[]; dropped?: number; };

/** Mais linhas que isto numa mensagem "lines": o resto e descartado (e contado em dropped). */
export const DIAG_MAX_LINES_PER_MESSAGE = 200;
/** Maior linha aceita; quem manda corta antes, com "…". */
export const DIAG_MAX_LINE_CHARS = 1000;
/** Linhas novas (ao vivo) que quem manda envia por segundo, no maximo. */
export const DIAG_MAX_LINES_PER_SECOND = 30;
const DIAG_TIME_RE = /^(?:\d{4}-\d{2}-\d{2} )?\d{2}:\d{2}:\d{2}\.\d{3}$/;
/** maior `dropped` aceito */
const MAX_DROPPED_FIELD = 1_000_000;

/** Motivos de { op: "error" } na acao "server" (passo 12). */
export const SERVER_ERROR_REASONS = ["wait", "full", "codec", "server", "weak", "noProof", "expired", "notAllowed"] as const;
export type ServerErrorReason = typeof SERVER_ERROR_REASONS[number];

/** Espectador → transmissor, na acao "server". */
export type ServerOfferMessage = { op: "offer"; live: string; n: number; sdp: string; idToken?: string; };

/** Transmissor (ou o dono do servidor) → espectador, na acao "server". */
export type ServerViewerMessage =
    | { op: "answer"; live: string; n: number; sdp: string; }
    | { op: "error"; live: string; n: number; reason: ServerErrorReason; owner?: string; mbps?: number; }
    | { op: "waiting"; live: string; n: number; owner: string; }
    | { op: "address"; address: string; };

export type ServerMessage = ServerOfferMessage | ServerViewerMessage;

export const SERVER_LIVE_ID_RE = /^[0-9a-f]{16}$/;
export const SERVER_MAX_SDP_CHARS = 16_384;
// quem assiste insiste a cada 10 s na mesma live: o teto nao pode ser alcancavel (com 999, parava em menos de 3 h)
const SERVER_MAX_OFFER_N = 1_000_000;
const SERVER_MAX_MBPS = 1000;
/** so o endereco publicado: o do tunel de teste nunca vem de outra pessoa */
const SERVER_ADDRESS_RE = /^TL1-[A-Za-z0-9_-]{48}$/;

const SNOWFLAKE_RE = /^\d{1,25}$/;
const MAX_NAME = 64;
const MAX_TITLE = 200;
/** nonce do desafio de senha: base64url, 16 bytes = 22 caracteres (aceita ate 64) */
export const PASSWORD_NONCE_RE = /^[A-Za-z0-9_-]{16,64}$/;
/** prova da senha: HMAC-SHA256 em base64url sem padding = 43 caracteres */
export const PASSWORD_PROOF_RE = /^[A-Za-z0-9_-]{43}$/;
/** maior numero de tentativas que um { op: "password" } pode anunciar */
const MAX_ATTEMPTS_FIELD = 99;

const isObject = (d: unknown): d is Record<string, unknown> => !!d && typeof d === "object" && !Array.isArray(d);
const finiteNonNeg = (n: unknown) => typeof n === "number" && Number.isFinite(n) && n >= 0;

/** Deriva o roomId (hex minusculo de 64 caracteres) a partir do servidor e do canal de voz. */
export async function deriveRoomId(guildId: string | null | undefined, voiceChannelId: string): Promise<string> {
    const input = `${ROOM_PREFIX}|${guildId ?? "dm"}|${voiceChannelId}`;
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
    return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("");
}

export function isHelloMessage(data: unknown): data is HelloMessage {
    return isObject(data)
        && data.type === HELLO_TYPE
        && typeof data.v === "number"
        && typeof data.discordUserId === "string" && SNOWFLAKE_RE.test(data.discordUserId)
        && typeof data.username === "string";
}

const isIdTokenField = (t: unknown): t is string => typeof t === "string" && t.length > 0 && t.length <= MAX_ID_TOKEN_CHARS;

/**
 * Hello recebido no handshake, so com os campos conhecidos (o peer remoto nao e confiavel): nome truncado e
 * `idToken` so se for texto de tamanho razoavel (senao fica de fora: "nao verificado"). null se invalido.
 * A versao (`v`) e conferida por quem chama. Nunca lanca.
 */
export function parseHello(data: unknown): HelloMessage | null {
    if (!isHelloMessage(data)) return null;
    const { idToken } = data as Record<string, unknown>;
    return {
        type: HELLO_TYPE,
        v: data.v,
        discordUserId: data.discordUserId,
        username: truncateName(data.username),
        ...(isIdTokenField(idToken) ? { idToken } : {})
    };
}

/** O nosso hello. Sem token (nao autorizou / recurso desligado) e exatamente o hello da v0.1.0. */
export function buildHello(discordUserId: string, username: string, idToken?: string | null): HelloMessage {
    return { type: HELLO_TYPE, v: PROTOCOL_VERSION, discordUserId, username, ...(idToken ? { idToken } : {}) };
}

export function isIdentityMessage(data: unknown): data is IdentityMessage {
    return isObject(data) && isIdTokenField(data.idToken);
}

function isPresenceStream(data: unknown): data is PresenceStream {
    return isObject(data)
        && (data.kind === "screen" || data.kind === "window")
        && typeof data.title === "string"
        && typeof data.hasAudio === "boolean"
        && finiteNonNeg(data.width) && finiteNonNeg(data.height) && finiteNonNeg(data.fps);
}

/** Valida a presenca. Campos opcionais malformados (stream/caps) sao tolerados e normalizados por sanitizePresence. */
export function isPresenceMessage(data: unknown): data is PresenceMessage {
    return isObject(data)
        && typeof data.v === "number"
        && typeof data.discordUserId === "string" && SNOWFLAKE_RE.test(data.discordUserId)
        && typeof data.username === "string"
        && typeof data.streaming === "boolean";
}

/** Copia so os campos conhecidos, com limites de tamanho (o peer remoto nao e confiavel). */
export function sanitizePresence(data: PresenceMessage): PresenceMessage {
    const caps: Record<string, unknown> = isObject(data.caps) ? data.caps : {};
    const hwDecode = parseHwDecodeCaps(caps.hwDecode);
    const stream = data.streaming && isPresenceStream(data.stream)
        ? {
            kind: data.stream.kind,
            title: data.stream.title.slice(0, MAX_TITLE),
            hasAudio: data.stream.hasAudio,
            width: Math.round(data.stream.width),
            height: Math.round(data.stream.height),
            fps: Math.round(data.stream.fps),
            // modo desconhecido (versao futura) fica de fora: sem etiqueta
            ...(isStreamAccess(data.stream.access) ? { access: data.stream.access } : {})
        }
        : undefined;
    return {
        v: data.v,
        discordUserId: data.discordUserId,
        username: data.username.slice(0, MAX_NAME),
        streaming: data.streaming,
        ...(stream ? { stream } : {}),
        caps: {
            h264HwDecode: caps.h264HwDecode === true, ...(caps.diag === true ? { diag: true } : {}), ...(hwDecode ? { hwDecode } : {}),
            ...(caps.server === 1 ? { server: 1 as const } : {})
        }
    };
}

export function isWatchMessage(data: unknown): data is WatchMessage {
    return isObject(data) && (data.op === "start" || data.op === "stop");
}

/**
 * Pedido do espectador, so com os campos conhecidos (o peer remoto nao e confiavel). `proof` so passa no formato
 * exato (43 caracteres base64url); fora dele e descartado e o pedido vira um "start" simples (recebe um desafio
 * novo). null se nao for start/stop. Nunca lanca.
 */
export function parseWatchRequest(data: unknown): WatchMessage | null {
    if (!isWatchMessage(data)) return null;
    if (data.op === "stop") return { op: "stop" };
    const { proof } = data as Record<string, unknown>;
    return typeof proof === "string" && PASSWORD_PROOF_RE.test(proof) ? { op: "start", proof } : { op: "start" };
}

const DENIED_REASONS: readonly WatchDeniedReason[] = ["kicked", "declined", "timeout", "duplicate", "friendsOnly", "notVerified", "tooManyAttempts", "nogpu", "noh265"];

/**
 * Valida a resposta do transmissor; motivo desconhecido (versao futura) vira "declined". { op: "password" } sem
 * nonce valido e ignorado (null); attemptsLeft fora de 0..99 ou nao inteiro e descartado.
 */
export function parseWatchReply(data: unknown): WatchReplyMessage | null {
    if (!isObject(data)) return null;
    if (data.op === "pending") return { op: "pending" };
    if (data.op === "stuck") return { op: "stuck" };
    if (data.op === "server") {
        const { live, audio } = data;
        return typeof live === "string" && SERVER_LIVE_ID_RE.test(live) && typeof audio === "boolean" ? { op: "server", live, audio } : null;
    }
    if (data.op === "password") {
        if (typeof data.nonce !== "string" || !PASSWORD_NONCE_RE.test(data.nonce)) return null;
        const left = data.attemptsLeft;
        return {
            op: "password",
            nonce: data.nonce,
            ...(Number.isInteger(left) && (left as number) >= 0 && (left as number) <= MAX_ATTEMPTS_FIELD ? { attemptsLeft: left as number } : {}),
            ...(data.wrong === true ? { wrong: true } : {})
        };
    }
    if (data.op !== "denied") return null;
    const reason = DENIED_REASONS.find(r => r === data.reason) ?? "declined";
    return { op: "denied", reason };
}

/** Pedido de codec do espectador (passo 8), so com o campo conhecido. null se nao for um objeto com codec "vp9". Nunca lanca. */
export function parseCodecRequest(data: unknown): CodecRequestMessage | null {
    return isObject(data) && data.codec === "vp9" ? { codec: "vp9" } : null;
}

function isDiagLine(data: unknown): data is DiagLine {
    return isObject(data)
        && typeof data.t === "string" && DIAG_TIME_RE.test(data.t)
        && DIAG_LEVELS.some(l => l === data.level)
        && typeof data.text === "string" && data.text.length <= DIAG_MAX_LINE_CHARS;
}

/**
 * Mensagem da acao "diag" (passo 9), so com os campos conhecidos. Em "lines", cada linha malformada (hora fora do
 * formato, nivel desconhecido, texto que nao e texto ou longo demais) e as que passam de DIAG_MAX_LINES_PER_MESSAGE
 * ficam de fora e somam em `dropped`; `dropped` que nao e inteiro de 0 a 1.000.000 e descartado. null se nao for
 * subscribe/unsubscribe/lines, ou "lines" sem nenhuma linha valida e sem nada descartado. Nunca lanca.
 */
export function parseDiagMessage(data: unknown): DiagMessage | null {
    if (!isObject(data)) return null;
    if (data.op === "subscribe" || data.op === "unsubscribe") return { op: data.op };
    if (data.op !== "lines" || !Array.isArray(data.lines)) return null;
    const lines: DiagLine[] = [];
    const considered = data.lines.slice(0, DIAG_MAX_LINES_PER_MESSAGE);
    for (const l of considered) if (isDiagLine(l)) lines.push({ t: l.t, level: l.level, text: l.text });
    const { dropped } = data;
    const declared = Number.isInteger(dropped) && (dropped as number) >= 0 && (dropped as number) <= MAX_DROPPED_FIELD ? dropped as number : 0;
    const total = declared + (data.lines.length - lines.length);
    if (!lines.length && !total) return null;
    return { op: "lines", lines, ...(total ? { dropped: total } : {}) };
}

const isSdpField = (s: unknown): s is string => typeof s === "string" && s.length > 0 && s.length <= SERVER_MAX_SDP_CHARS;

/** Mensagem da acao "server" (passo 12), so com os campos conhecidos. null se malformada ou grande demais. Nunca lanca. */
export function parseServerMessage(data: unknown): ServerMessage | null {
    if (!isObject(data)) return null;
    if (data.op === "address") {
        const { address } = data;
        return typeof address === "string" && SERVER_ADDRESS_RE.test(address) ? { op: "address", address } : null;
    }
    const { op, live, n } = data;
    if (typeof live !== "string" || !SERVER_LIVE_ID_RE.test(live)) return null;
    if (typeof n !== "number" || !Number.isInteger(n) || n < 1 || n > SERVER_MAX_OFFER_N) return null;
    const owner = typeof data.owner === "string" && SNOWFLAKE_RE.test(data.owner) ? data.owner : undefined;
    switch (op) {
        case "offer":
            return isSdpField(data.sdp) ? { op, live, n, sdp: data.sdp, ...(isIdTokenField(data.idToken) ? { idToken: data.idToken } : {}) } : null;
        case "answer":
            return isSdpField(data.sdp) ? { op, live, n, sdp: data.sdp } : null;
        case "waiting":
            return owner ? { op, live, n, owner } : null;
        case "error": {
            const reason = SERVER_ERROR_REASONS.find(r => r === data.reason) ?? "server";
            const { mbps } = data;
            return {
                op, live, n, reason, ...(owner ? { owner } : {}),
                ...(typeof mbps === "number" && mbps > 0 && mbps <= SERVER_MAX_MBPS ? { mbps } : {})
            };
        }
        default:
            return null;
    }
}

export function truncateName(name: string) {
    return name.slice(0, MAX_NAME);
}
