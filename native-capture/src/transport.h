// SPDX-License-Identifier: GPL-3.0-or-later
// O video ate o servidor: H.265 em pacotes RTP (RFC 7798) cifrados com AES-128-GCM, por UDP, com reenvio e ritmo. A rede tem a
// thread dela, para o codificador ocupado nao atrasar um reenvio. Ela nunca escreve no stdout: o que acontece vira `signal`, e a
// thread principal busca em TakeNews. O formato de cada pacote esta em servidor/entrada.go.
#pragma once

#include <winsock2.h>

#include <bcrypt.h>
#include <ws2tcpip.h>

#include <array>
#include <atomic>
#include <memory>
#include <mutex>
#include <optional>
#include <span>
#include <string>
#include <vector>

#include "common.h"

using ByteSpan = std::span<const BYTE>;

constexpr size_t kPacketHeader = 12, kPacketTag = 16;   // o que a cifra soma a cada pacote

/** O que o servidor combinou para esta sessao. Sao as chaves do video: nada daqui vai para log, aviso ou mensagem de erro. */
struct Session {
    UINT32 id = 0;   // 24 bits
    std::array<BYTE, 16> upKey{}, downKey{};
    std::array<BYTE, 4> upSalt{}, downSalt{};
    std::vector<sockaddr_in> routes;   // onde o servidor pode estar
};

enum class NetEvent { connected, silent, back, lost, bye };

/** Os numeros da rede no segundo que passou. */
struct NetStats {
    double loss = 0;   // % dos pacotes daqui ate o servidor
    UINT rttMs = 0;
    UINT resent = 0;
    UINT viewers = 0;
    UINT capKbps = 0;   // teto do servidor; 0 = ainda nao veio
};

/** Junta a rota da internet as deste PC, sem repetir. Com 6 na lista ela fica no lugar da ultima, que costuma ser de rede sem saida. */
std::string JoinRoutes(std::vector<std::string> routes, const std::string& fromInternet);

/** AES-128-GCM do Windows, um por sentido. */
class Cipher {
public:
    Cipher(const std::array<BYTE, 16>& key, const std::array<BYTE, 4>& salt);
    ~Cipher() { BCryptDestroyKey(key_); }
    Cipher(const Cipher&) = delete;
    Cipher& operator=(const Cipher&) = delete;
    /** `packet` ja tem o cabecalho; recebe o texto cifrado e a assinatura. */
    bool Seal(ByteSpan text, BYTE* packet) { return Run(true, text.data(), static_cast<ULONG>(text.size()), packet); }
    /** Confere a assinatura e decifra no lugar. */
    bool Open(BYTE* packet, size_t textSize);

private:
    bool Run(bool seal, const BYTE* text, ULONG size, BYTE* packet);

    BCRYPT_KEY_HANDLE key_ = nullptr;
    std::array<BYTE, 4> salt_;
};

class Transport {
public:
    /** `signal`: avisado quando ha o que buscar em TakeNews. */
    explicit Transport(HANDLE signal) : signal_(signal) { }
    ~Transport() { Close(); }
    Transport(const Transport&) = delete;
    Transport& operator=(const Transport&) = delete;

    // Tudo daqui ate o private e da thread principal.

    /** Abre a porta. Antes do Connect so passa por ela a pergunta do Routes. Lanca StageError. */
    void Open();
    using Lookup = decltype(&GetAddrInfoW);
    /**
     * Os enderecos deste PC nessa porta: "192.168.0.10:52288,...", ate 6. `stun` ("nome:porta", ou vazio) soma o da internet; se ele nao
     * responder em 1 s, vao so os locais. Uma vez basta: o roteador guarda esse endereco por 30 s ou mais parado, o connect vem em
     * menos de 12 s, e dai as sondas o mantem. `lookup`: so o teste troca.
     */
    std::string Routes(const std::wstring& stun, Lookup lookup = GetAddrInfoW) const;
    /** Procura o servidor e fica com a primeira rota que responder. Uma vez so. */
    void Connect(const Session& session);
    /** Da TCHAU ao servidor e fecha a porta. */
    void Close();

    /** A taxa do codificador: o ritmo do envio e o limite do reenvio saem dela. */
    void SetRate(UINT kbps) { kbps_ = kbps; }
    /**
     * Uma imagem do codificador: `prefix` (o que o ParameterSets mandou por antes) e o resto. Fora de `connected` ela e largada, e
     * depois de ligar, de um silencio ou de a fila encher, so um quadro-chave recomeca.
     */
    void Send(ByteSpan prefix, ByteSpan image, Hns time, bool key);

    struct News {
        std::vector<NetEvent> events;
        bool key = false;   // o servidor precisa de um quadro-chave
        UINT capKbps = 0;
    };
    News TakeNews();
    NetStats TakeStats();

private:
    std::vector<std::string> LocalRoutes() const;
    std::string PublicRoute(const std::wstring& stun, Lookup lookup) const;

    static constexpr size_t kRtpHeader = 12, kMaxRtp = 1200;
    static constexpr size_t kMaxUnit = kMaxRtp - kRtpHeader;   // NAL ate aqui vai inteiro
    static constexpr size_t kMaxPiece = kMaxUnit - 3;          // maior que isso vai em pedacos
    static constexpr UINT32 kRing = 2048;   // pacotes guardados: 1,6 s a 12 Mbps
    enum class State { opening, connected, silent };
    struct Slot {
        Hns sent = 0;   // 0 = ainda na fila
        UINT32 size = 0;
        BYTE text[1 + kMaxRtp];   // tipo da mensagem e o RTP
    };

    static UINT32 Packets(ByteSpan unit);
    void Packet(ByteSpan head, ByteSpan body, UINT32 stamp, bool last);

    static DWORD WINAPI Thread(LPVOID self);
    void Run();
    Hns Step();
    void Receive();
    void Handle(ByteSpan message, const sockaddr_in& from, bool newest);
    void Resend(UINT16 number, Hns now);
    bool SendNext(Hns now);
    void Probe(const sockaddr_in& to, Hns now);
    std::span<const sockaddr_in> Targets() const;
    void Seal(ByteSpan text);
    void Transmit(const sockaddr_in& to) const;
    void Tell(NetEvent event);
    void Enter(State state, NetEvent event);

    HANDLE signal_;
    Event end_, packet_, work_;
    WaitTimer timer_;
    SOCKET socket_ = INVALID_SOCKET;
    winrt::handle thread_;
    std::atomic<UINT> kbps_{ 12000 };
    std::vector<ByteSpan> units_;   // as partes da imagem que esta saindo

    // Da thread da rede, depois que ela comeca.
    Session session_;
    std::optional<Cipher> up_, down_;
    UINT64 counter_ = 0;               // nunca se repete com a mesma chave
    UINT64 newest_ = 0, seen_ = 0;     // contra pacote repetido: o maior contador e os 64 anteriores a ele
    std::array<BYTE, kPacketHeader + 1 + kMaxRtp + kPacketTag> out_;
    int outSize_ = 0;
    sockaddr_in server_ = {};
    bool saidBye_ = false;             // foi o servidor que encerrou
    BYTE keyAsked_ = 0;
    Hns start_ = 0, heard_ = 0, before_ = 0, nextProbe_ = 0;
    Hns lastVideo_ = 0;
    bool tail_ = false;                // o fim da ultima imagem ainda nao foi contado ao servidor
    Hns credit_ = 0, resendCredit_ = 0;   // bytes que ja podem sair

    std::mutex mutex_;   // daqui para baixo: das duas threads
    State state_ = State::opening;
    std::unique_ptr<Slot[]> ring_;
    UINT32 next_ = 0, queueEnd_ = 0;   // o proximo a sair e o proximo a entrar; o numero do RTP sao os 16 bits de baixo
    bool needKey_ = true;
    Hns base_ = 0;                         // hora da primeira imagem da sessao
    News news_;
    NetStats stats_;
    UINT64 highest_ = 0, countedHighest_ = 0;   // o que o servidor diz que recebeu, e ate onde a perda ja foi contada
    UINT32 received_ = 0, countedReceived_ = 0;
    bool counting_ = false;   // as sondas que procuram o caminho vao tambem para rota que nao existe: nao sao perda
};
