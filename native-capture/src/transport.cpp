// SPDX-License-Identifier: GPL-3.0-or-later
#include "transport.h"

#include <iphlpapi.h>
#include <mswsock.h>

#include <algorithm>
#include <thread>
#include <utility>

#include "hevc.h"

namespace {

constexpr BYTE kFromPc = 0xE1, kFromServer = 0xE2;
enum : BYTE { kVideo = 0x01, kAgain = 0x02, kProbe = 0x03, kBye = 0x04, kEcho = 0x81, kReport = 0x82, kServerProbe = 0x83, kServerBye = 0x84 };
enum : BYTE { kChosen = 1, kStill = 2, kHasLast = 4 };   // sinais da SONDA
constexpr size_t kReportSize = 24;

constexpr Hns kSilentAfter = 3 * kHnsPerSecond;
constexpr Hns kLostAfter = 15 * kHnsPerSecond;
constexpr Hns kTail = 50 * kHnsPerMs;          // a fila esvaziou e nada saiu: conta ao servidor qual foi o ultimo pacote
constexpr Hns kBurst = 2 * kHnsPerMs;
constexpr Hns kResendWindow = 250;             // ms de reenvio que podem sair de uma vez, para uma perda em rajada voltar a tempo
constexpr UINT64 kLossSample = 200;            // com menos pacotes, um perdido vira porcentagem demais
constexpr size_t kMaxRoutes = 6;
constexpr Hns kStunPatience = kHnsPerSecond;    // do nome a resposta: a live nao espera mais que isto pelo endereco publico
constexpr size_t kStunHeader = 20;
constexpr int kMaxPerTurn = 64;                // quem inunda a porta nao segura o envio

void Put16(BYTE* p, UINT32 v) {
    p[0] = static_cast<BYTE>(v >> 8);
    p[1] = static_cast<BYTE>(v);
}
void Put32(BYTE* p, UINT32 v) {
    Put16(p, v >> 16);
    Put16(p + 2, v);
}
UINT32 Get16(const BYTE* p) { return static_cast<UINT32>(p[0]) << 8 | p[1]; }
UINT32 Get32(const BYTE* p) { return Get16(p) << 16 | Get16(p + 2); }
UINT64 Get64(const BYTE* p) { return static_cast<UINT64>(Get32(p)) << 32 | Get32(p + 4); }

UINT32 Millis(Hns t) { return static_cast<UINT32>(t / kHnsPerMs); }

bool Same(const sockaddr_in& a, const sockaddr_in& b) { return a.sin_addr.s_addr == b.sin_addr.s_addr && a.sin_port == b.sin_port; }

std::string Text(const sockaddr_in& a) {
    char ip[INET_ADDRSTRLEN] = {};
    inet_ntop(AF_INET, &a.sin_addr, ip, sizeof(ip));
    return ip + (":" + std::to_string(ntohs(a.sin_port)));
}

StageError NetworkError(int code = WSAGetLastError()) { return { "network", HRESULT_FROM_WIN32(code) }; }

int UnitType(ByteSpan unit) { return unit[0] >> 1 & 0x3F; }

/** Separa os NALs que interessam. Aviso de imagem, enchimento e SEI ficam: quem recebe nao usa, e o enchimento gasta banda. */
void Split(ByteSpan data, std::vector<ByteSpan>& units) {
    for (size_t at = NextStart(data.data(), data.size(), 0); at < data.size();) {
        const size_t next = NextStart(data.data(), data.size(), at + 3);
        ByteSpan unit = data.subspan(at + 3, next - at - 3);
        while (!unit.empty() && unit.back() == 0) unit = unit.first(unit.size() - 1);   // zero que e do proximo inicio
        if (unit.size() > 2 && !(UnitType(unit) >= 35 && UnitType(unit) <= 40)) units.push_back(unit);
        at = next;
    }
}

/** Onde fica o servidor STUN. O nome e procurado numa thread so para isso: sem internet, o Windows leva muitos segundos para desistir. */
std::optional<sockaddr_in> Find(const std::wstring& stun, Hns deadline, Transport::Lookup lookup) {
    struct Search {
        std::wstring name, port;
        Event done;
        std::optional<sockaddr_in> found;
    };
    const auto search = std::make_shared<Search>();   // dos dois: a thread pode acabar bem depois daqui
    const size_t colon = stun.rfind(L':');
    search->name = stun.substr(0, colon);
    search->port = stun.substr(colon + 1);
    std::thread([search, lookup] {
        ADDRINFOW hints = {};
        hints.ai_family = AF_INET;
        hints.ai_socktype = SOCK_DGRAM;
        ADDRINFOW* list = nullptr;
        if (!lookup(search->name.c_str(), search->port.c_str(), &hints, &list) && list) {
            search->found = *reinterpret_cast<const sockaddr_in*>(list->ai_addr);
            FreeAddrInfoW(list);
        }
        search->done.Set();
    }).detach();
    if (WaitForSingleObject(search->done.get(), Millis(deadline - Now())) != WAIT_OBJECT_0) return {};
    return search->found;
}

/** O endereco que a resposta traz (XOR-MAPPED-ADDRESS, RFC 8489). Nada, se ela e de outra pergunta ou esta torta. */
std::optional<sockaddr_in> PublicAddress(ByteSpan answer, const BYTE* question) {
    const BYTE* m = answer.data();
    // do byte 4 em diante o cabecalho e o da pergunta: o numero fixo do STUN e o sorteado
    if (answer.size() < kStunHeader || Get16(m) != 0x0101 || Get16(m + 2) != answer.size() - kStunHeader ||
        memcmp(m + 4, question + 4, kStunHeader - 4))
        return {};
    for (size_t at = kStunHeader; at + 4 <= answer.size();) {
        const BYTE* value = m + at + 4;
        const size_t size = Get16(m + at + 2);
        if (size > answer.size() - at - 4) return {};
        if (Get16(m + at) == 0x0020 && size == 8 && value[1] == 1) {
            sockaddr_in found = {};
            found.sin_family = AF_INET;
            found.sin_port = htons(static_cast<u_short>(Get16(value + 2) ^ Get16(m + 4)));
            found.sin_addr.s_addr = htonl(Get32(value + 4) ^ Get32(m + 4));
            if (!found.sin_port) return {};   // o servidor da live recusaria a lista inteira
            return found;
        }
        at += 4 + ((size + 3) & ~size_t{ 3 });
    }
    return {};
}

}  // namespace

std::string JoinRoutes(std::vector<std::string> routes, const std::string& fromInternet) {
    if (!fromInternet.empty() && std::ranges::find(routes, fromInternet) == routes.end()) {
        if (routes.size() == kMaxRoutes) routes.pop_back();
        routes.push_back(fromInternet);
    }
    std::string all;
    for (const auto& r : routes) all += (all.empty() ? "" : ",") + r;
    return all;
}

Cipher::Cipher(const std::array<BYTE, 16>& key, const std::array<BYTE, 4>& salt) : salt_(salt) {
    Check(HRESULT_FROM_NT(BCryptGenerateSymmetricKey(BCRYPT_AES_GCM_ALG_HANDLE, &key_, nullptr, 0, const_cast<PUCHAR>(key.data()),
              static_cast<ULONG>(key.size()), 0)), "cipher");
}

bool Cipher::Open(BYTE* packet, size_t textSize) { return Run(false, packet + kPacketHeader, static_cast<ULONG>(textSize), packet); }

bool Cipher::Run(bool seal, const BYTE* text, ULONG size, BYTE* packet) {
    BYTE nonce[12];
    memcpy(nonce, salt_.data(), 4);
    memcpy(nonce + 4, packet + 4, 8);   // o contador do pacote
    BCRYPT_AUTHENTICATED_CIPHER_MODE_INFO mode;
    BCRYPT_INIT_AUTH_MODE_INFO(mode);
    mode.pbNonce = nonce;
    mode.cbNonce = sizeof(nonce);
    mode.pbAuthData = packet;
    mode.cbAuthData = kPacketHeader;
    mode.pbTag = packet + kPacketHeader + size;
    mode.cbTag = kPacketTag;
    ULONG done = 0;
    const auto run = seal ? BCryptEncrypt : BCryptDecrypt;
    return run(key_, const_cast<PUCHAR>(text), size, &mode, nullptr, 0, packet + kPacketHeader, size, &done, 0) >= 0;
}

void Transport::Open() {
    WSADATA data;
    if (const int failed = WSAStartup(MAKEWORD(2, 2), &data)) throw NetworkError(failed);
    socket_ = socket(AF_INET, SOCK_DGRAM, IPPROTO_UDP);
    sockaddr_in any = {};
    any.sin_family = AF_INET;
    if (socket_ == INVALID_SOCKET || bind(socket_, reinterpret_cast<const sockaddr*>(&any), sizeof(any)) ||
        WSAEventSelect(socket_, packet_.get(), FD_READ))
        throw NetworkError();
    const int buffer = 1 << 20;
    setsockopt(socket_, SOL_SOCKET, SO_SNDBUF, reinterpret_cast<const char*>(&buffer), sizeof(buffer));
    // sem isto, a resposta "porta fechada" de uma das rotas testadas derruba a leitura das outras
    BOOL reset = FALSE;
    DWORD done = 0;
    WSAIoctl(socket_, SIO_UDP_CONNRESET, &reset, sizeof(reset), nullptr, 0, &done, nullptr, nullptr);
    ring_ = std::make_unique_for_overwrite<Slot[]>(kRing);
}

std::string Transport::Routes(const std::wstring& stun, Lookup lookup) const {
    return JoinRoutes(LocalRoutes(), stun.empty() ? "" : PublicRoute(stun, lookup));
}

/** Pergunta pela porta do video, que e a que o roteador tem de abrir. Vazio = nao veio resposta que sirva. */
std::string Transport::PublicRoute(const std::wstring& stun, Lookup lookup) const {
    const Hns deadline = Now() + kStunPatience;
    const auto server = Find(stun, deadline, lookup);
    BYTE question[kStunHeader] = { 0, 1, 0, 0, 0x21, 0x12, 0xA4, 0x42 };
    if (!server || BCryptGenRandom(nullptr, question + 8, 12, BCRYPT_USE_SYSTEM_PREFERRED_RNG) < 0) return {};
    for (const Hns until : { deadline - (deadline - Now()) / 2, deadline }) {   // duas vezes: a primeira pode se perder
        sendto(socket_, reinterpret_cast<const char*>(question), sizeof(question), 0, reinterpret_cast<const sockaddr*>(&*server), sizeof(*server));
        for (;;) {
            BYTE data[1500];
            sockaddr_in from = {};
            int fromSize = sizeof(from);
            const int n = recvfrom(socket_, reinterpret_cast<char*>(data), sizeof(data), 0, reinterpret_cast<sockaddr*>(&from), &fromSize);
            if (n > 0 && Same(from, *server))
                if (const auto found = PublicAddress({ data, static_cast<size_t>(n) }, question)) return Text(*found);
            const Hns left = until - Now();
            if (left <= 0) break;   // nunca entre o aviso e a leitura: o Windows so avisa do proximo pacote depois de um recvfrom
            if (n < 0) WaitForSingleObject(packet_.get(), Millis(left) + 1);
        }
    }
    return {};
}

std::vector<std::string> Transport::LocalRoutes() const {
    sockaddr_in self = {};
    int size = sizeof(self);
    getsockname(socket_, reinterpret_cast<sockaddr*>(&self), &size);

    std::vector<BYTE> buffer(16 * 1024);
    ULONG needed = static_cast<ULONG>(buffer.size());
    ULONG result = ERROR_BUFFER_OVERFLOW;
    const auto list = [&] { return reinterpret_cast<IP_ADAPTER_ADDRESSES*>(buffer.data()); };
    for (int i = 0; i < 3 && result == ERROR_BUFFER_OVERFLOW; i++) {
        buffer.resize(needed);
        result = GetAdaptersAddresses(AF_INET, GAA_FLAG_SKIP_ANYCAST | GAA_FLAG_SKIP_MULTICAST | GAA_FLAG_SKIP_DNS_SERVER | GAA_FLAG_INCLUDE_GATEWAYS,
            nullptr, list(), &needed);
    }
    if (result != NO_ERROR) return {};

    std::vector<std::string> routes;
    // primeiro quem tem saida para a rede: maquina virtual e VPN tambem ocupam lugar na lista
    for (const bool gateway : { true, false })
        for (const auto* a = list(); a; a = a->Next) {
            if (a->OperStatus != IfOperStatusUp || a->IfType == IF_TYPE_SOFTWARE_LOOPBACK || (a->FirstGatewayAddress != nullptr) != gateway) continue;
            for (const auto* u = a->FirstUnicastAddress; u && routes.size() < kMaxRoutes; u = u->Next) {
                const in_addr ip = reinterpret_cast<const sockaddr_in*>(u->Address.lpSockaddr)->sin_addr;
                if (ip.S_un.S_un_b.s_b1 == 127 || (ip.S_un.S_un_b.s_b1 == 169 && ip.S_un.S_un_b.s_b2 == 254)) continue;
                self.sin_addr = ip;
                routes.push_back(Text(self));
            }
        }
    return routes;
}

void Transport::Connect(const Session& session) {
    session_ = session;
    up_.emplace(session.upKey, session.upSalt);
    down_.emplace(session.downKey, session.downSalt);
    start_ = heard_ = before_ = Now();
    thread_.attach(CreateThread(nullptr, 0, Thread, this, 0, nullptr));
    if (!thread_) throw StageError{ "network", LastError() };
}

void Transport::Close() {
    if (thread_) {
        end_.Set();
        WaitForSingleObject(thread_.get(), INFINITE);
        thread_.close();
    }
    if (socket_ == INVALID_SOCKET) return;
    closesocket(socket_);
    socket_ = INVALID_SOCKET;
    WSACleanup();
}

void Transport::Send(ByteSpan prefix, ByteSpan image, Hns time, bool key) {
    units_.clear();
    Split(prefix, units_);
    Split(image, units_);
    UINT32 count = 0;
    for (const ByteSpan unit : units_) count += Packets(unit);
    if (!count) return;

    const std::lock_guard lock(mutex_);
    if (!thread_ || state_ != State::connected || (needKey_ && !key)) return;
    if (queueEnd_ - next_ + count > kRing) {   // a rede nao da conta: o que nunca saiu e largado inteiro, sem deixar buraco na numeracao
        queueEnd_ = next_;
        needKey_ = true;
        if (!key || count > kRing) {
            news_.key = true;
            SetEvent(signal_);
            return;
        }
    }
    needKey_ = false;
    if (!queueEnd_) base_ = time;
    const auto stamp = static_cast<UINT32>((time - base_) * 9 / 1000);   // de 100 ns para 90 kHz
    for (size_t i = 0; i < units_.size(); i++) {
        const ByteSpan unit = units_[i];
        const bool last = i + 1 == units_.size();
        if (unit.size() <= kMaxUnit) {
            Packet({}, unit, stamp, last);
            continue;
        }
        // NAL grande vai em pedacos (FU, tipo 49): o cabecalho dele vira o de cada pedaco, com a marca de comeco e de fim
        BYTE head[3] = { static_cast<BYTE>((unit[0] & 0x81) | 49 << 1), unit[1], static_cast<BYTE>(0x80 | UnitType(unit)) };
        for (ByteSpan rest = unit.subspan(2); !rest.empty();) {
            const ByteSpan piece = rest.first(std::min(rest.size(), kMaxPiece));
            rest = rest.subspan(piece.size());
            if (rest.empty()) head[2] |= 0x40;
            Packet(head, piece, stamp, last && rest.empty());
            head[2] &= 0x3F;
        }
    }
    work_.Set();
}

UINT32 Transport::Packets(ByteSpan unit) {
    return unit.size() <= kMaxUnit ? 1 : static_cast<UINT32>((unit.size() - 2 + kMaxPiece - 1) / kMaxPiece);
}

/** Poe um pacote no fim da fila. Com a trava tomada. */
void Transport::Packet(ByteSpan head, ByteSpan body, UINT32 stamp, bool last) {
    Slot& slot = ring_[queueEnd_ % kRing];
    BYTE* rtp = slot.text + 1;
    slot.sent = 0;
    slot.text[0] = kVideo;
    rtp[0] = 0x80;
    rtp[1] = static_cast<BYTE>(96 | (last ? 0x80 : 0));
    Put16(rtp + 2, queueEnd_);
    Put32(rtp + 4, stamp);
    Put32(rtp + 8, 1);
    if (!head.empty()) memcpy(rtp + kRtpHeader, head.data(), head.size());
    memcpy(rtp + kRtpHeader + head.size(), body.data(), body.size());
    slot.size = static_cast<UINT32>(1 + kRtpHeader + head.size() + body.size());
    queueEnd_++;
}

Transport::News Transport::TakeNews() {
    const std::lock_guard lock(mutex_);
    News news = std::move(news_);
    news_ = {};
    news_.capKbps = news.capKbps;
    return news;
}

NetStats Transport::TakeStats() {
    const std::lock_guard lock(mutex_);
    if (const UINT64 sent = highest_ - countedHighest_; sent >= kLossSample) {
        const UINT32 arrived = received_ - countedReceived_;
        stats_.loss = arrived < sent ? 100.0 * static_cast<double>(sent - arrived) / static_cast<double>(sent) : 0;
        countedHighest_ = highest_;
        countedReceived_ = received_;
    }
    const NetStats now = stats_;
    stats_.resent = 0;
    return now;
}

// ---- Daqui para baixo, so a thread da rede.

DWORD WINAPI Transport::Thread(LPVOID self) {
    static_cast<Transport*>(self)->Run();
    return 0;
}

void Transport::Run() {
    const HANDLE waits[] = { end_.get(), packet_.get(), work_.get(), timer_.get() };
    while (const Hns sleep = Step()) {
        timer_.In(sleep);
        const DWORD woke = WaitForMultipleObjects(ARRAYSIZE(waits), waits, FALSE, INFINITE);
        if (woke == WAIT_OBJECT_0) break;
        if (woke == WAIT_OBJECT_0 + 1) Receive();
    }
    if (saidBye_) return;
    static constexpr BYTE kText[] = { kBye, 0 };
    for (int i = 0; i < 3; i++) {
        if (i) Sleep(10);
        for (const auto& to : Targets()) {
            Seal(kText);
            Transmit(to);
        }
    }
}

/** Com o caminho aberto, ele; senao, todas as rotas. */
std::span<const sockaddr_in> Transport::Targets() const {
    return state_ == State::connected ? std::span<const sockaddr_in>(&server_, 1) : std::span<const sockaddr_in>(session_.routes);
}

/** O que depende da hora: silencio, video no ritmo e sondas. Devolve quanto pode dormir; 0 = acabou. */
Hns Transport::Step() {
    const Hns now = Now();
    if (saidBye_) return 0;
    if (now - heard_ >= kLostAfter) {
        Tell(NetEvent::lost);
        return 0;
    }
    if (state_ == State::connected && now - heard_ >= kSilentAfter) {
        Enter(State::silent, NetEvent::silent);
        nextProbe_ = now;
    }

    const bool connected = state_ == State::connected;
    const Hns rate = kbps_;   // kbps = bits por ms
    const Hns elapsed = now - before_;
    before_ = now;
    // video a 2,5 vezes a taxa, em rajadas curtas; o reenvio tem uma parte so dele, de 25%
    const Hns perMs = rate * 5 / 2 / 8;
    credit_ = std::min(credit_ + elapsed * perMs / kHnsPerMs, perMs * kBurst / kHnsPerMs);
    resendCredit_ = std::min(resendCredit_ + elapsed * rate / 32 / kHnsPerMs, rate * kResendWindow / 32);
    bool more = connected;
    while (more && credit_ > 0) more = SendNext(now);

    const bool still = connected && !more && now - lastVideo_ >= kTail;
    if (now >= nextProbe_ || (still && tail_)) {
        for (const auto& to : Targets()) Probe(to, now);
        nextProbe_ = now + (connected ? kHnsPerSecond : (now - start_ < kHnsPerSecond ? 50 : 200) * kHnsPerMs);
        if (still) tail_ = false;
    }

    Hns wake = std::min(nextProbe_, heard_ + (connected ? kSilentAfter : kLostAfter));
    if (more) wake = std::min(wake, now + kBurst);
    else if (tail_ && connected) wake = std::min(wake, lastVideo_ + kTail);
    return std::max<Hns>(wake - now, 1);
}

/** Manda o proximo da fila. false = nao tem mais. */
bool Transport::SendNext(Hns now) {
    bool more = false;
    {
        const std::lock_guard lock(mutex_);
        if (next_ == queueEnd_) return false;
        Slot& slot = ring_[next_++ % kRing];
        slot.sent = now;
        Seal({ slot.text, slot.size });
        credit_ -= slot.size;
        more = next_ != queueEnd_;
    }
    Transmit(server_);
    lastVideo_ = now;
    tail_ = true;
    return more;
}

void Transport::Resend(UINT16 number, Hns now) {
    {
        const std::lock_guard lock(mutex_);
        Slot& slot = ring_[number % kRing];
        // ja foi sobrescrito, ainda esta na fila ou acabou de sair de novo
        if (!slot.size || Get16(slot.text + 3) != number || !slot.sent) return;
        if (now - slot.sent < std::max<Hns>(10, stats_.rttMs / 2) * kHnsPerMs) return;
        slot.sent = now;
        slot.text[0] = kAgain;
        Seal({ slot.text, slot.size });
        resendCredit_ -= slot.size;
        stats_.resent++;
    }
    Transmit(server_);
}

void Transport::Probe(const sockaddr_in& to, Hns now) {
    BYTE text[10] = { kProbe };
    const bool connected = state_ == State::connected;
    if (connected) text[1] |= kChosen;
    if (connected && now - lastVideo_ >= kTail) text[1] |= kStill;
    if (next_) text[1] |= kHasLast;   // so com a tela parada isto conta ao servidor que o fim da ultima imagem se perdeu
    Put16(text + 2, std::min(stats_.rttMs, 65535u));
    Put32(text + 4, Millis(now));
    Put16(text + 8, next_ - 1);
    Seal(text);
    Transmit(to);
}

/** Cifra direto em out_, sem copia no meio. */
void Transport::Seal(ByteSpan text) {
    Put32(out_.data(), static_cast<UINT32>(kFromPc) << 24 | session_.id);
    counter_++;
    Put32(out_.data() + 4, static_cast<UINT32>(counter_ >> 32));
    Put32(out_.data() + 8, static_cast<UINT32>(counter_));
    outSize_ = up_->Seal(text, out_.data()) ? static_cast<int>(kPacketHeader + text.size() + kPacketTag) : 0;
}

void Transport::Transmit(const sockaddr_in& to) const {
    // o que o Windows recusar conta como perdido no caminho: o servidor cobra
    if (outSize_) sendto(socket_, reinterpret_cast<const char*>(out_.data()), outSize_, 0, reinterpret_cast<const sockaddr*>(&to), sizeof(to));
}

void Transport::Receive() {
    BYTE data[512];   // a maior mensagem do servidor tem 308; maior que isto o Windows joga fora
    for (int i = 0; i < kMaxPerTurn && !saidBye_; i++) {   // o TCHAU vem tres vezes: o primeiro encerra
        sockaddr_in from = {};
        int fromSize = sizeof(from);
        const int n = recvfrom(socket_, reinterpret_cast<char*>(data), sizeof(data), 0, reinterpret_cast<sockaddr*>(&from), &fromSize);
        if (n < 0 && WSAGetLastError() == WSAEWOULDBLOCK) return;
        if (n <= static_cast<int>(kPacketHeader + kPacketTag) || Get32(data) != (static_cast<UINT32>(kFromServer) << 24 | session_.id)) continue;
        const UINT64 count = Get64(data + 4);
        if (count <= newest_ && (newest_ - count >= 64 || seen_ >> (newest_ - count) & 1)) continue;
        const size_t size = n - kPacketHeader - kPacketTag;
        if (!down_->Open(data, size)) continue;
        const bool newest = count > newest_;
        if (newest) {
            seen_ = count - newest_ >= 64 ? 0 : seen_ << (count - newest_);
            newest_ = count;
        }
        seen_ |= 1ull << (newest_ - count);
        Handle({ data + kPacketHeader, size }, from, newest);
    }
}

void Transport::Handle(ByteSpan message, const sockaddr_in& from, bool newest) {
    const BYTE* m = message.data();
    const Hns now = heard_ = Now();
    switch (m[0]) {
    case kServerProbe:
        if (state_ != State::connected) Probe(from, now);
        break;
    case kEcho:   // foi e voltou: esta rota serve
        if (message.size() < 8 || (state_ == State::connected && !Same(from, server_))) break;
        {
            const std::lock_guard lock(mutex_);
            stats_.rttMs = std::max(1u, Millis(now) - Get32(m + 4));
        }
        if (state_ == State::connected) break;
        server_ = from;
        // achado pela procura do servidor, ele nao veio no connect, e depois de um silencio pode ser o unico que responde
        if (std::ranges::none_of(session_.routes, [&](const sockaddr_in& r) { return Same(r, from); })) session_.routes.push_back(from);
        Enter(State::connected, state_ == State::opening ? NetEvent::connected : NetEvent::back);
        Probe(from, now);   // conta ja ao servidor qual rota ficou, antes do video
        nextProbe_ = now + kHnsPerSecond;
        break;
    case kServerBye:
        saidBye_ = true;
        Tell(NetEvent::bye);
        break;
    case kReport:
        if (message.size() < kReportSize) break;
        if (newest) {
            const std::lock_guard lock(mutex_);
            highest_ = Get64(m + 4);
            received_ = Get32(m + 12);
            stats_.capKbps = Get32(m + 16);
            stats_.viewers = m[22];
            if (!counting_) {
                countedHighest_ = highest_;
                countedReceived_ = received_;
                counting_ = true;
            }
            if (m[1] != keyAsked_ || stats_.capKbps != news_.capKbps) SetEvent(signal_);
            news_.key |= m[1] != keyAsked_;
            news_.capKbps = stats_.capKbps;
            keyAsked_ = m[1];
        }
        if (state_ != State::connected) break;
        for (size_t i = 0; i < Get16(m + 2) && kReportSize + 4 * i + 4 <= message.size(); i++) {
            const BYTE* pair = m + kReportSize + 4 * i;   // um numero e um mapa dos 16 seguintes
            const UINT32 missing = Get16(pair + 2) << 1 | 1;
            for (UINT32 bit = 0; bit < 17; bit++)
                if (missing >> bit & 1 && resendCredit_ > 0) Resend(static_cast<UINT16>(Get16(pair) + bit), now);
        }
        break;
    }
}

void Transport::Tell(NetEvent event) {
    const std::lock_guard lock(mutex_);
    news_.events.push_back(event);
    SetEvent(signal_);
}

/** Muda de estado. A fila e largada e a numeracao volta ao primeiro que nunca saiu: o servidor nao ve buraco. */
void Transport::Enter(State state, NetEvent event) {
    {
        const std::lock_guard lock(mutex_);
        state_ = state;
        queueEnd_ = next_;
        needKey_ = true;
        counting_ = false;
    }
    Tell(event);
}
