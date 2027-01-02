// SPDX-License-Identifier: GPL-3.0-or-later
// Testes do telinha-live que so usam o processador: contas de tamanho, ritmo, leitura do H.265, comandos do stdin, a conversao
// de cor, as imagens e o rodizio delas (os mesmos shaders, no desenhista por software do Windows, o WARP), e a busca do endereco publico
// com um STUN de mentira em 127.0.0.1. Nao captura, nao codifica, nao toca na placa e nao sai deste PC.
//
//     test-unit.exe           roda tudo; codigo 0 = passou
//     test-unit.exe --stuck   a thread principal trava de proposito: fechado o stdin, o processo tem de morrer sozinho em 3 s

#include <winsock2.h>

#include <d3d11on12.h>
#include <mfapi.h>

#include <cmath>
#include <cstdio>
#include <functional>
#include <optional>
#include <random>
#include <string>
#include <thread>
#include <vector>

#include "control.h"
#include "converter.h"
#include "gpu.h"
#include "hevc.h"
#include "images.h"
#include "json.h"
#include "layout.h"
#include "link.h"
#include "options.h"
#include "pacer.h"
#include "stats.h"

namespace {

int failures = 0;

void Expect(bool ok, const char* what, const std::string& detail = {}) {
    if (ok) return;
    failures++;
    printf("FALHOU: %s %s\n", what, detail.c_str());
}

std::string Text(Size s) { return std::to_string(s.w) + "x" + std::to_string(s.h); }

std::string Text(const Placement& p) {
    return Text(Size{ p.w, p.h }) + " em " + std::to_string(p.x) + "," + std::to_string(p.y) + (p.scaled ? "" : ", ponto por ponto");
}

void TestLayout() {
    Expect(OutputSize(720) == Size{ 1280, 720 } && OutputSize(1080) == Size{ 1920, 1080 } && OutputSize(1440) == Size{ 2560, 1440 }, "quadro de cada qualidade");

    struct Case { const char* what; UINT maxHeight; Size source; Placement at; };
    for (const Case& c : { Case{ "tela do tamanho do quadro", 1080, { 1920, 1080 }, { 0, 0, 1920, 1080, false } },
             { "tela maior", 1080, { 2560, 1440 }, { 0, 0, 1920, 1080, true } },
             { "ultrawide", 1440, { 3440, 1440 }, { 0, 184, 2560, 1072, true } },
             { "monitor em pe", 1080, { 1080, 1920 }, { 656, 0, 608, 1080, true } },
             { "janela pequena encosta nas bordas", 1080, { 640, 360 }, { 0, 0, 1920, 1080, true } },
             { "janela quase quadrada e pequena", 720, { 300, 200 }, { 100, 0, 1080, 720, true } },
             { "janela em pe e pequena", 1080, { 405, 720 }, { 656, 0, 608, 1080, true } },
             { "janela impar", 1080, { 1365, 767 }, { 0, 0, 1920, 1079, true } },
             { "janela larga e baixa", 1080, { 1200, 100 }, { 0, 460, 1920, 160, true } },
             { "maximizada, sem a barra de tarefas", 1080, { 1920, 1032 }, { 0, 24, 1920, 1032, false } },
             { "faltam 10%: amplia", 1080, { 1728, 972 }, { 0, 0, 1920, 1080, true } },
             { "falta menos de 10% na largura: nao borra", 1080, { 1729, 900 }, { 94, 90, 1729, 900, false } },
             { "falta menos de 10% na altura: nao borra", 1080, { 1000, 973 }, { 460, 52, 1000, 973, false } },
             { "um ponto", 720, { 1, 1 }, { 280, 0, 720, 720, true } } }) {
        const Placement p = Place(c.source, OutputSize(c.maxHeight));
        Expect(p.x == c.at.x && p.y == c.at.y && p.w == c.at.w && p.h == c.at.h && p.scaled == c.at.scaled, c.what, Text(p));
    }

    for (const UINT maxHeight : { 720u, 1080u, 1440u }) {
        const Size canvas = OutputSize(maxHeight);
        for (UINT w = 1; w < 4200; w += w < 300 ? 1 : 13)
            for (UINT h = 1; h < 2400; h += h < 200 ? 1 : 11) {
                const Placement p = Place({ w, h }, canvas);
                const bool inside = p.w && p.h && p.x % 2 == 0 && p.y % 2 == 0 && p.x + RoundUp(p.w, 2) <= canvas.w && p.y + RoundUp(p.h, 2) <= canvas.h;
                const bool centered = canvas.w - p.w - 2 * p.x <= 3 && canvas.h - p.h - 2 * p.y <= 3;
                const bool almost = w <= canvas.w && h <= canvas.h && std::max(w / double(canvas.w), h / double(canvas.h)) > 0.9;
                const double scale = p.w == canvas.w ? p.w / double(w) : p.h / double(h);
                const bool same = p.w == w && p.h == h && !p.scaled;
                const bool touches = (p.w == canvas.w || p.h == canvas.h) && std::abs(p.w - std::max(w * scale, 1.0)) <= 1 &&
                    std::abs(p.h - std::max(h * scale, 1.0)) <= 1;
                if (!inside || !centered || !(almost ? same : touches)) return Expect(false, "encaixe", Text(Size{ w, h }) + " em " + Text(canvas) + ": " + Text(p));
            }
    }
}

/** Passa `seconds` de imagens do jogo pelo pedido ao Windows e pelo ritmo, como o Live. Devolve os intervalos entre as que saem, em ms. */
std::vector<double> Pace(double sourceHz, double monitorHz, UINT fps, double seconds, double jitterMs) {
    const Hns refresh = static_cast<Hns>(kHnsPerSecond / monitorHz);
    Pacer pacer(fps, refresh);
    std::mt19937 random(1);
    std::uniform_real_distribution<double> jitter(-jitterMs, jitterMs);
    std::vector<double> gaps;
    Hns last = 0, delivered = 0, held = 0, due = 0;
    const auto take = [&](Hns t) {
        pacer.Took(t);
        if (last) gaps.push_back(Ms(t - last));
        last = t;
        held = 0;
    };
    for (int i = 0; i < sourceHz * seconds; i++) {
        const Hns t = kHnsPerSecond + static_cast<Hns>((i / sourceHz + jitter(random) / 1000) * kHnsPerSecond);
        if (t - delivered < CaptureInterval(fps, refresh)) continue;   // o Windows nem entrega
        delivered = t;
        if (held && due <= t) take(held);   // nenhuma mais nova chegou a tempo
        const Hns hold = pacer.Hold(t);
        if (!hold) {
            take(t);
        } else {
            held = t;
            due = t + hold;
        }
    }
    return gaps;
}

void TestPacer() {
    struct Case { double source, monitor; UINT fps; double jitter, minFps, maxFps, maxGapMs; };
    for (const Case& c : { Case{ 240, 240, 60, 0, 59.9, 60.1, 16.8 }, { 60, 240, 60, 0.3, 59.5, 60.1, 18 }, { 60, 60, 60, 1, 59.5, 60.1, 19 },
             { 144, 144, 60, 0, 59, 60.5, 21 }, { 75, 75, 60, 0, 59, 60.5, 27 }, { 59.94, 60, 60, 0.5, 59.5, 60.1, 19 },
             { 30, 60, 60, 0, 29.9, 30.1, 34 }, { 165, 165, 30, 0, 29.5, 30.3, 37 }, { 240, 240, 30, 0, 29.9, 30.1, 33.5 },
             // jogo fora do passo do monitor e da live: a 90 por segundo, a live ja caiu para 45
             { 62, 240, 60, 0.5, 59, 60.5, 33 }, { 75, 240, 60, 0.5, 59.5, 60.5, 28 }, { 90, 240, 60, 0.5, 59.5, 60.5, 24 },
             { 110, 240, 60, 0.5, 59.5, 60.5, 20 }, { 119, 240, 60, 0.5, 59.5, 60.5, 26 }, { 130, 240, 60, 0.5, 59.5, 60.5, 24 },
             { 170, 240, 60, 0.5, 59.5, 60.5, 25 }, { 90, 144, 60, 0.5, 59.5, 60.5, 24 }, { 50, 240, 60, 0.5, 49.9, 50.1, 22 } }) {
        const auto gaps = Pace(c.source, c.monitor, c.fps, 20, c.jitter);
        double sum = 0, worst = 0;
        for (const double g : gaps) {
            sum += g;
            worst = std::max(worst, g);
        }
        const double fps = static_cast<double>(gaps.size()) * 1000 / sum;
        char line[160];
        snprintf(line, sizeof(line), "fonte %.2f Hz, monitor %.0f Hz, limite %u: %.2f fps, maior intervalo %.1f ms", c.source, c.monitor, c.fps, fps, worst);
        printf("  ritmo: %s\n", line);
        Expect(fps >= c.minFps && fps <= c.maxFps && worst <= c.maxGapMs, "ritmo", line);
    }
}

void TestRepeater() {
    // a tela para em 1 s; o laco confere a cada 1 ms, como se algum aviso o acordasse
    Repeater repeater;
    std::string got;
    repeater.Sent(kHnsPerSecond - 16 * kHnsPerMs, false);
    Expect(repeater.Sent(kHnsPerSecond, false) == 100 * kHnsPerMs, "primeira repeticao");
    for (Hns t = kHnsPerSecond; t < 4 * kHnsPerSecond; t += kHnsPerMs) {
        if (!repeater.Due(t)) continue;
        got += std::to_string(t / kHnsPerMs) + " ";
        Expect(repeater.Sent(t + kHnsPerMs, true) == kHnsPerSecond, "repeticoes seguintes");
    }
    Expect(got == "1099 2099 3099 ", "horas das repeticoes", got);
}

using Bytes = std::vector<BYTE>;

Bytes Nal(int type, size_t size, bool longStart = true) {
    Bytes out = longStart ? Bytes{ 0, 0, 0, 1 } : Bytes{ 0, 0, 1 };
    out.push_back(static_cast<BYTE>(type << 1));
    out.push_back(1);
    for (size_t i = 0; i < size; i++) out.push_back(static_cast<BYTE>(0x80 + type));
    return out;
}

Bytes Join(std::initializer_list<Bytes> parts) {
    Bytes out;
    for (const Bytes& p : parts) out.insert(out.end(), p.begin(), p.end());
    return out;
}

void TestHevc() {
    constexpr int kIdr = 19, kTrail = 1, kSei = 39;
    const Bytes sets = Join({ Nal(32, 20), Nal(33, 30), Nal(34, 5) });
    ParameterSets p;
    bool key = true;
    Expect(p.Inspect(Nal(kTrail, 50).data(), 56, key).empty() && !key, "quadro comum");
    const Bytes alone = Nal(kIdr, 50);
    Expect(p.Inspect(alone.data(), alone.size(), key).empty() && key, "chave sem cabecalho guardado");
    for (const bool longStart : { true, false }) {
        const Bytes full = Join({ Nal(32, 20, longStart), Nal(33, 30, longStart), Nal(34, 5, longStart), Nal(kSei, 9, longStart), Nal(kIdr, 50, longStart) });
        Expect(p.Inspect(full.data(), full.size(), key).empty() && key, "chave completo nao ganha nada");
        Expect(p.Inspect(alone.data(), alone.size(), key) == sets && key, "chave sem cabecalho ganha o guardado");
    }
    for (const Bytes& broken : { Bytes{}, Bytes{ 0 }, Bytes{ 0, 0, 1 }, Bytes{ 0, 0, 0, 1 }, Bytes(64, 0), Nal(32, 0) }) {
        p.Inspect(broken.data(), broken.size(), key);
        Expect(!key, "quadro torto");
    }
}

void TestOptions() {
    static Options options;
    const auto parse = [](std::vector<std::wstring> args) {
        args.insert(args.begin(), L"exe");
        std::vector<wchar_t*> raw;
        for (auto& a : args) raw.push_back(a.data());
        std::string why;
        options = {};
        return ParseOptions(static_cast<int>(raw.size()), raw.data(), options, why);
    };
    Expect(parse({ L"--source", L"screen:0" }), "tela 0");
    Expect(!options.server && parse({ L"--server", L"--source", L"screen:0", L"--stats" }) && options.server && options.stats, "--server");

    // cada monitor pelo centro dele, inclusive os de coordenada negativa
    EnumDisplayMonitors(nullptr, nullptr, [](HMONITOR monitor, HDC, LPRECT r, LPARAM arg) -> BOOL {
        const std::wstring point = L"screen@" + std::to_wstring((r->left + r->right) / 2) + L"," + std::to_wstring((r->top + r->bottom) / 2);
        const auto& check = *reinterpret_cast<decltype(parse)*>(arg);
        Expect(check({ L"--source", point }) && options.monitor == monitor, "tela pelo ponto", Utf8(point.c_str()));
        return TRUE;
    }, reinterpret_cast<LPARAM>(&parse));
    Expect(parse({ L"--source", L"screen@-1080,200" }) == (MonitorFromPoint({ -1080, 200 }, MONITOR_DEFAULTTONULL) != nullptr), "ponto negativo");
    for (const wchar_t* bad : { L"", L"screen:63", L"screen:-1", L"screen:0x10000000000000000", L"window:1", L"screen@", L"screen@1", L"screen@a,b", L"screen@0,0,0",
             L"screen@0,", L"screen@,0", L"screen@--1,0", L"screen@0 ,0", L"screen@1000000,0", L"screen@4294967296,0", L"screen@010,0", L"screen@0,0x10", L"screen@-00,0", L"screen@00,0" })
        Expect(!parse({ L"--source", bad }), "fonte errada aceita", Utf8(bad));
    for (const auto& bad : std::vector<std::vector<std::wstring>>{ {}, { L"--source" }, { L"--source", L"screen:0", L"--max-height", L"1081" },
             { L"--source", L"screen:0", L"--fps", L"60x" }, { L"--source", L"screen:0", L"--nada", L"1" } })
        Expect(!parse(bad), "argumento errado aceito", bad.empty() ? "" : Utf8(bad.back().c_str()));

    Expect(!options.images && parse({ L"--source", L"screen:0", L"--images", L"4294967295" }) && options.images == 0xFFFFFFFF, "--images");
    for (const wchar_t* bad : { L"", L"0", L"4294967296", L"-1", L"12x" })
        Expect(!parse({ L"--source", L"screen:0", L"--images", bad }), "--images errado aceito", Utf8(bad));

    for (const wchar_t* stun : { L"stun.exemplo.com:19302", L"192.0.2.1:3478" })
        Expect(parse({ L"--source", L"screen:0", L"--server", L"--stun", stun }) && options.stun == stun, "--stun", Utf8(stun));
    for (const wchar_t* bad : { L"", L"stun.exemplo.com", L":3478", L"stun.exemplo.com:", L"stun.exemplo.com:0", L"stun.exemplo.com:65536", L"stun.exemplo.com:3478x" })
        Expect(!parse({ L"--source", L"screen:0", L"--server", L"--stun", bad }), "--stun errado aceito", Utf8(bad));
}

struct Picture {
    std::vector<BYTE> y, uv;   // sem folga entre as linhas
};

/** O desenhista por software. false = o deste Windows nao desenha em NV12. */
bool OpenWarp(Gpu& gpu) {
    Check(D3D11CreateDevice(nullptr, D3D_DRIVER_TYPE_WARP, nullptr, D3D11_CREATE_DEVICE_BGRA_SUPPORT, nullptr, 0, D3D11_SDK_VERSION,
              gpu.device.put(), nullptr, gpu.context.put()), "teste-warp");
    UINT support = 0;
    return SUCCEEDED(gpu.device->CheckFormatSupport(DXGI_FORMAT_NV12, &support)) && (support & D3D11_FORMAT_SUPPORT_RENDER_TARGET);
}

CapturedFrame Frame(const Gpu& gpu, const std::vector<UINT>& bgra, Size texture, Size content) {
    CapturedFrame frame;
    const CD3D11_TEXTURE2D_DESC desc(DXGI_FORMAT_B8G8R8A8_UNORM, texture.w, texture.h, 1, 1, D3D11_BIND_SHADER_RESOURCE);
    const D3D11_SUBRESOURCE_DATA data = { bgra.data(), texture.w * 4, 0 };
    Check(gpu.device->CreateTexture2D(&desc, &data, frame.texture.put()), "teste-textura");
    frame.content = content;
    return frame;
}

/** A textura trazida da placa: `lines` linhas de `width` bytes, sem a folga entre elas. */
std::vector<BYTE> Read(const Gpu& gpu, ID3D11Texture2D* texture, UINT width, UINT lines) {
    D3D11_TEXTURE2D_DESC desc = {};
    texture->GetDesc(&desc);
    winrt::com_ptr<ID3D11Texture2D> copy;
    const CD3D11_TEXTURE2D_DESC staging(desc.Format, desc.Width, desc.Height, 1, 1, 0, D3D11_USAGE_STAGING, D3D11_CPU_ACCESS_READ);
    Check(gpu.device->CreateTexture2D(&staging, nullptr, copy.put()), "teste-leitura");
    gpu.context->CopyResource(copy.get(), texture);
    D3D11_MAPPED_SUBRESOURCE map = {};
    Check(gpu.context->Map(copy.get(), 0, D3D11_MAP_READ, 0, &map), "teste-leitura");
    std::vector<BYTE> out;
    const auto* bytes = static_cast<const BYTE*>(map.pData);
    for (UINT i = 0; i < lines; i++) out.insert(out.end(), bytes + i * map.RowPitch, bytes + i * map.RowPitch + width);
    gpu.context->Unmap(copy.get(), 0);
    return out;
}

Picture ReadNv12(const Gpu& gpu, ID3D11Texture2D* texture, Size canvas) {
    const std::vector<BYTE> all = Read(gpu, texture, canvas.w, canvas.h * 3 / 2);
    const auto color = all.begin() + static_cast<ptrdiff_t>(canvas.w) * canvas.h;
    return { { all.begin(), color }, { color, all.end() } };
}

/** Um ponto por numero, como nas imagens que entram. */
std::vector<UINT> ReadBgra(const Gpu& gpu, ID3D11Texture2D* texture, Size canvas) {
    const std::vector<BYTE> all = Read(gpu, texture, canvas.w * 4, canvas.h);
    std::vector<UINT> out(all.size() / 4);
    memcpy(out.data(), all.data(), all.size());
    return out;
}

/** Converte uma imagem BGRA (`texture` pode ser maior que `content`) e traz o NV12 de volta. */
Picture Convert(Converter& converter, const Gpu& gpu, const Event& released, const std::vector<UINT>& bgra, Size texture, Size content) {
    const CapturedFrame frame = Frame(gpu, bgra, texture, content);
    while (!converter.Draw(frame))   // as texturas voltam por um aviso do Media Foundation, que vem de outra thread
        if (WaitForSingleObject(released.get(), 1000) != WAIT_OBJECT_0) throw StageError{ "teste-desenho", E_FAIL };

    winrt::com_ptr<IMFMediaBuffer> buffer;
    Check(converter.Sample(0, 0)->GetBufferByIndex(0, buffer.put()), "teste-amostra");
    winrt::com_ptr<ID3D11Texture2D> output;
    Check(buffer.as<IMFDXGIBuffer>()->GetResource(IID_PPV_ARGS(output.put())), "teste-amostra");
    return ReadNv12(gpu, output.get(), converter.Canvas());
}

double LumaOf(UINT bgra) {
    const double r = bgra >> 16 & 255, g = bgra >> 8 & 255, b = bgra & 255;
    return 16 + (0.2126 * r + 0.7152 * g + 0.0722 * b) * 219 / 255;
}

void TestConverter() {
    Check(MFStartup(MF_VERSION, MFSTARTUP_LITE), "teste-media-foundation");
    Gpu gpu;
    if (!OpenWarp(gpu)) {
        printf("  cor: PULADO, o WARP deste Windows nao desenha em NV12\n");
        return;
    }
    const Event released;
    Converter chapado(gpu, { 256, 144 }, released.get());

    // cores chapadas: os valores do BT.709 em faixa limitada
    struct Solid { UINT bgra; int y, u, v; };
    for (const Solid& s : { Solid{ 0xFF000000, 16, 128, 128 }, { 0xFFFFFFFF, 235, 128, 128 }, { 0xFFFF0000, 63, 102, 240 },
             { 0xFF00FF00, 173, 42, 26 }, { 0xFF0000FF, 32, 240, 118 }, { 0xFF808080, 126, 128, 128 } }) {
        const Picture p = Convert(chapado, gpu, released, std::vector<UINT>(256 * 144, s.bgra), { 256, 144 }, { 256, 144 });
        int worst = 0;
        for (const BYTE y : p.y) worst = std::max(worst, std::abs(y - s.y));
        for (size_t i = 0; i < p.uv.size(); i++) worst = std::max(worst, std::abs(p.uv[i] - (i % 2 ? s.v : s.u)));
        char line[96];
        snprintf(line, sizeof(line), "%08X: pior diferenca %d", s.bgra, worst);
        Expect(worst <= 1, "cor chapada", line);
    }

    // janela impar dentro de uma textura maior (o resto e lixo verde), a menos de 10% do quadro: sai ponto por ponto, centralizada,
    // com barra preta, sem lixo. O quadro anterior era todo branco: nada dele pode sobrar na barra
    std::mt19937 random(7);
    const Size content = { 1751, 767 }, texture = { 1792, 896 }, canvas = OutputSize(1080);
    Converter converter(gpu, canvas, released.get());
    for (int i = 0; i < 3; i++) Convert(converter, gpu, released, std::vector<UINT>(64 * 36, 0xFFFFFFFF), { 64, 36 }, { 64, 36 });
    std::vector<UINT> noise(static_cast<size_t>(texture.w) * texture.h, 0xFF00FF00);
    for (UINT y = 0; y < content.h; y++)
        for (UINT x = 0; x < content.w; x++) {
            const UINT gray = random() & 127;
            noise[static_cast<size_t>(y) * texture.w + x] = 0xFF000000 | gray * 0x010101;
        }
    const Picture odd = Convert(converter, gpu, released, noise, texture, content);
    const Placement at = Place(content, canvas);
    double worst = 0, bar = 0, tint = 0;
    for (UINT y = 0; y < canvas.h; y++)
        for (UINT x = 0; x < canvas.w; x++) {
            const double got = odd.y[static_cast<size_t>(y) * canvas.w + x];
            if (x >= at.x && y >= at.y && x < at.x + at.w && y < at.y + at.h)
                worst = std::max(worst, std::abs(got - LumaOf(noise[static_cast<size_t>(y - at.y) * texture.w + x - at.x])));
            else if (x < at.x || y < at.y || x >= at.x + RoundUp(at.w, 2) || y >= at.y + RoundUp(at.h, 2))
                bar = std::max(bar, std::abs(got - 16));
        }
    for (const BYTE c : odd.uv) tint = std::max(tint, std::abs(c - 128.0));   // tudo cinza: qualquer cor e lixo que vazou
    char line[160];
    snprintf(line, sizeof(line), "%s em %s: imagem %.1f, barra %.1f, cor %.1f (0 a 255)", Text(content).c_str(), Text(canvas).c_str(), worst, bar, tint);
    printf("  cor: pior diferenca, janela %s\n", line);
    Expect(worst <= 1 && bar == 0 && tint <= 1, "janela impar", line);

    // reduzindo 1440p para 1080p: um degrade tem de continuar o mesmo degrade, no mesmo lugar
    const Size from = { 2560, 1440 }, to = { 1920, 1080 };
    std::vector<UINT> ramp(static_cast<size_t>(from.w) * from.h);
    for (UINT y = 0; y < from.h; y++)
        for (UINT x = 0; x < from.w; x++) ramp[static_cast<size_t>(y) * from.w + x] = 0xFF000000 | (x * 255 / (from.w - 1)) << 16 | (y * 255 / (from.h - 1)) << 8;
    const Picture scaled = Convert(converter, gpu, released, ramp, from, from);
    worst = 0;
    for (UINT y = 0; y < to.h; y++)
        for (UINT x = 0; x < to.w; x++) {
            const double r = ((x + 0.5) * from.w / to.w - 0.5) * 255 / (from.w - 1), g = ((y + 0.5) * from.h / to.h - 0.5) * 255 / (from.h - 1);
            worst = std::max(worst, std::abs(scaled.y[static_cast<size_t>(y) * to.w + x] - (16 + (0.2126 * r + 0.7152 * g) * 219 / 255)));
        }
    printf("  cor: pior diferenca, 1440p em 1080p: %.1f\n", worst);
    Expect(worst <= 2, "reducao");

    // ampliando 3 vezes uma borda seca, preto e branco: a passagem tem de ser uma rampa, sem degrau (o degrau inteiro e 219)
    const Size tiny = { 640, 360 };
    std::vector<UINT> edge(static_cast<size_t>(tiny.w) * tiny.h, 0xFF000000);
    for (UINT y = 0; y < tiny.h; y++)
        for (UINT x = 0; x < tiny.w; x++)
            if (x >= tiny.w / 2 && y >= tiny.h / 2) edge[static_cast<size_t>(y) * tiny.w + x] = 0xFFFFFFFF;
    const Picture grown = Convert(converter, gpu, released, edge, tiny, tiny);
    int step = 0;
    bool back = false;
    const auto luma = [&](UINT x, UINT y) { return static_cast<int>(grown.y[static_cast<size_t>(y) * canvas.w + x]); };
    for (UINT y = 1; y < canvas.h; y++)
        for (UINT x = 1; x < canvas.w; x++)
            for (const int d : { luma(x, y) - luma(x - 1, y), luma(x, y) - luma(x, y - 1) }) {
                step = std::max(step, d);
                back |= d < 0;
            }
    printf("  cor: maior degrau, borda seca ampliada 3 vezes: %d de 219\n", step);
    Expect(step <= 219 / 3 + 1 && !back && luma(0, 0) == 16 && luma(canvas.w - 1, canvas.h - 1) == 235, "ampliacao suave");

    const auto returned = [&] {   // o aviso pode ser de um quadro anterior: confere de novo a cada um
        while (!converter.Released())
            if (WaitForSingleObject(released.get(), 1000) != WAIT_OBJECT_0) return false;
        return true;
    };
    Expect(returned(), "quadro solto");
    auto held = converter.Sample(0, 0);
    Expect(!converter.Released(), "quadro na mao do codificador");
    held = nullptr;
    Expect(returned(), "quadro solto pelo codificador");
}

/** A imagem que vai para outro processo: os valores da fonte, sem passar por NV12. */
void TestBgra() {
    Gpu gpu;
    OpenWarp(gpu);
    Size canvas;
    std::optional<Painter> painter;
    Painting target;
    const auto open = [&](UINT height) {
        canvas = OutputSize(height);
        target = painter.emplace(gpu, canvas, DXGI_FORMAT_B8G8R8A8_UNORM).Create();
    };
    const auto paint = [&](const std::vector<UINT>& bgra, Size texture, Size content) {
        painter->Draw(Frame(gpu, bgra, texture, content), target);
        return ReadBgra(gpu, target.texture.get(), canvas);
    };
    /** Uma imagem com o ponto `at(x, y)`. */
    const auto image = [](Size size, const auto& at) {
        std::vector<UINT> out;
        out.reserve(static_cast<size_t>(size.w) * size.h);
        for (UINT y = 0; y < size.h; y++)
            for (UINT x = 0; x < size.w; x++) out.push_back(at(x, y));
        return out;
    };
    /** Preto e branco entram, so cinza pode sair: outra coisa e borda colorida. */
    const auto gray = [](const std::vector<UINT>& out) {
        return std::all_of(out.begin(), out.end(), [](UINT p) { return p == (0xFF000000 | (p & 255) * 0x010101); });
    };
    std::mt19937 random(7);
    const auto noise = [&](UINT, UINT) { return static_cast<UINT>(random()); };   // todas as cores, e a transparencia e lixo

    // no tamanho certo, cada canal de cada ponto sai como entrou, nas tres qualidades
    for (const UINT height : { 720, 1080, 1440 }) {
        open(height);
        std::vector<UINT> source = image(canvas, noise);
        const std::vector<UINT> out = paint(source, canvas, canvas);
        for (UINT& p : source) p |= 0xFF000000;
        Expect(out == source, "BGRA ponto por ponto", Text(canvas));
    }

    // a mesma janela impar do NV12: ponto por ponto, na barra so preto, e nem o lixo da textura nem o quadro anterior, todo branco
    const Size content = { 1751, 767 }, texture = { 1792, 896 };
    open(1080);
    paint(std::vector<UINT>(64 * 36, 0xFFFFFFFF), { 64, 36 }, { 64, 36 });
    const std::vector<UINT> window = image(texture, [&](UINT x, UINT y) { return x < content.w && y < content.h ? noise(x, y) : 0xFF00FF00; });
    const Placement at = Place(content, canvas);
    Expect(paint(window, texture, content) == image(canvas, [&](UINT x, UINT y) {
        if (x < at.x || y < at.y || x >= at.x + RoundUp(at.w, 2) || y >= at.y + RoundUp(at.h, 2)) return 0xFF000000;
        return 0xFF000000 | window[static_cast<size_t>(std::min(y - at.y, at.h - 1)) * texture.w + std::min(x - at.x, at.w - 1)];   // impar: a borda repete
    }), "BGRA, janela impar");

    // reduzindo 1440p para 1080p: o mesmo degrade em cada canal, no mesmo lugar
    const Size from = OutputSize(1440);
    const std::vector<UINT> ramp = paint(image(from, [&](UINT x, UINT y) {
        const UINT r = x * 255 / (from.w - 1), g = y * 255 / (from.h - 1);
        return r << 16 | g << 8 | (255 - r);
    }), from, from);
    double worst = 0;
    for (UINT y = 0; y < canvas.h; y++)
        for (UINT x = 0; x < canvas.w; x++) {
            const UINT p = ramp[static_cast<size_t>(y) * canvas.w + x];
            const double r = ((x + 0.5) * from.w / canvas.w - 0.5) * 255 / (from.w - 1), g = ((y + 0.5) * from.h / canvas.h - 0.5) * 255 / (from.h - 1);
            worst = std::max({ worst, std::abs((p >> 16 & 255) - r), std::abs((p >> 8 & 255) - g), std::abs((p & 255) - (255 - r)) });
        }
    printf("  imagens: pior diferenca, 1440p em 1080p: %.1f\n", worst);
    Expect(worst <= 2, "BGRA, reducao", std::to_string(worst));

    // ampliando 3 vezes uma borda seca: uma rampa, sem degrau (o degrau inteiro e 255) e sem cor
    const Size tiny = { 640, 360 };
    const std::vector<UINT> grown = paint(image(tiny, [&](UINT x, UINT y) { return x >= tiny.w / 2 && y >= tiny.h / 2 ? 0xFFFFFFFF : 0xFF000000; }), tiny, tiny);
    int step = 0;
    bool back = false;
    const auto value = [&](UINT x, UINT y) { return static_cast<int>(grown[static_cast<size_t>(y) * canvas.w + x] & 255); };
    for (UINT y = 1; y < canvas.h; y++)
        for (UINT x = 1; x < canvas.w; x++)
            for (const int d : { value(x, y) - value(x - 1, y), value(x, y) - value(x, y - 1) }) {
                step = std::max(step, d);
                back |= d < 0;
            }
    Expect(step <= 255 / 3 + 1 && !back && gray(grown) && value(0, 0) == 0 && value(canvas.w - 1, canvas.h - 1) == 255, "BGRA, ampliacao suave", std::to_string(step));

    // encolhendo 3 vezes, riscos de um ponto (letra fina): cada um deixa a parte dele, caia onde cair, e sem cor. A cada 16 pontos,
    // eles passam pelas 3 posicoes possiveis dentro de um ponto da saida
    open(720);
    const Size big = { 3840, 2160 };
    const std::vector<UINT> lines = paint(image(big, [](UINT x, UINT y) { return x % 16 && y % 16 ? 0xFF000000 : 0xFFFFFFFF; }), big, big);
    UINT faintest = 255;
    for (UINT i = 0; i < big.w; i += 16) faintest = std::min(faintest, lines[1ull * canvas.w + i / 3] & 255);
    for (UINT i = 0; i < big.h; i += 16) faintest = std::min(faintest, lines[static_cast<size_t>(i / 3) * canvas.w + 1] & 255);
    printf("  imagens: risco de um ponto encolhido 3 vezes: %u de 255 no mais fraco\n", faintest);
    Expect(faintest >= 255 / 4 && gray(lines) && lines[2ull * canvas.w + 2] == 0xFF000000, "BGRA, letra fina", std::to_string(faintest));
}

/** O que `send` escreveu no stdout do programa. */
template <typename Send>
std::string Written(const Send& send) {
    HANDLE read = nullptr, write = nullptr;
    CreatePipe(&read, &write, nullptr, 0);
    const HANDLE before = GetStdHandle(STD_OUTPUT_HANDLE);
    SetStdHandle(STD_OUTPUT_HANDLE, write);
    send();
    SetStdHandle(STD_OUTPUT_HANDLE, before);
    CloseHandle(write);   // antes de ler: sem nada escrito, a leitura esperaria para sempre
    char buf[4096];
    DWORD n = 0;
    ReadFile(read, buf, sizeof(buf), &n, nullptr);
    CloseHandle(read);
    return std::string(buf, n);
}

void TestEvents() {
    const std::string error = Written([] { SendError("command", E_INVALIDARG, "por que"); });
    Expect(error == "{\"ev\":\"error\",\"stage\":\"command\",\"hr\":\"0x80070057\",\"text\":\"por que\"}\n", "aviso de erro", error);

    Stats stats;
    const auto second = [&] { return Written([&] { stats.SendSecond({ 1920, 1080 }, "high"); }); };
    unsigned long long idle = 0, previous = 0;
    std::string text, line;
    Sleep(60);
    Expect(JsonUInt(second(), "idleMs", previous) && previous >= 50, "parado desde o comeco", std::to_string(previous));
    stats.Captured(1);
    line = second();
    Expect(JsonUInt(line, "idleMs", idle) && idle < previous && JsonText(line, "gpuClass", text) && text == "high", "imagem nova zera o tempo parado", line);
    Sleep(60);
    Expect(JsonUInt(second(), "idleMs", idle) && idle >= 50, "parado de novo", std::to_string(idle));

    Expect(line.find("\"loss\"") == std::string::npos && line.find("\"viewers\"") == std::string::npos, "sem servidor, sem numeros da rede", line);
    const NetStats net = { 2.5, 31, 4, 3, 13636 };
    line = Written([&] { stats.SendSecond({ 1920, 1080 }, "high", &net); });
    Expect(line.find("\"h\":1080,\"loss\":2.5,\"rtt\":31,\"resent\":4,\"viewers\":3,\"cap\":13636,\"idleMs\":") != std::string::npos, "numeros da rede", line);

    // sem --images, a linha e a de sempre, campo por campo
    const auto keys = [](const std::string& text) {
        std::string out;
        for (size_t at = text.find('"'); at != std::string::npos; at = text.find('"', at + 1)) {
            const size_t end = text.find('"', at + 1);
            if (text[end + 1] == ':') out += text.substr(at + 1, end - at - 1) + " ";
            at = end;
        }
        return out;
    };
    const std::string plain = "ev t captured encoded skipped msAvg msP95 arriveMsAvg encodeMsAvg gapMsMax kbps keys w h ";
    Expect(keys(second()) == plain + "idleMs gpuClass ", "numeros sem --images", keys(second()));
    Expect(keys(line) == plain + "loss rtt resent viewers cap idleMs gpuClass ", "numeros com --server e sem --images", keys(line));
    const ImageStats images = { 58, 2, 1, 4 };
    line = Written([&] { stats.SendSecond({ 1920, 1080 }, "high", nullptr, &images); });
    Expect(line.find("\"h\":1080,\"img\":58,\"imgDrop\":2,\"imgOut\":4,\"imgBad\":1,\"idleMs\":") != std::string::npos, "numeros das imagens", line);

    // tela parada: uma imagem nova e 50 repetidas em mais de 0,1 s. Contando as repetidas, daria centenas por segundo
    Stats still;
    still.Captured(1);
    still.Encoded(Now(), Now(), Now(), Now(), 1000, true, false);
    for (int i = 0; i < 50; i++) still.Encoded(Now(), Now(), Now(), Now(), 100, false, true);
    Sleep(110);
    line = Written([&] { still.SendTotal("stop"); });
    unsigned long long encoded = 0, repeated = 0, fps = 0;
    Expect(JsonUInt(line, "encoded", encoded) && encoded == 51 && JsonUInt(line, "repeated", repeated) && repeated == 50, "total com repetidas", line);
    Expect(line.find("\"fps\":") != std::string::npos && sscanf_s(line.c_str() + line.find("\"fps\":"), "\"fps\":%llu", &fps) == 1 && fps < 10, "fps sem as repetidas", line);
}

/** A placa reiniciando no meio, numa placa por software que se deixa derrubar: o D3D11 por cima do D3D12. */
void TestGpuLost() {
    winrt::com_ptr<IDXGIFactory4> factory;
    winrt::com_ptr<IDXGIAdapter> warp;
    winrt::com_ptr<ID3D12Device5> below;
    winrt::com_ptr<ID3D12CommandQueue> queue;
    Check(CreateDXGIFactory1(IID_PPV_ARGS(factory.put())), "teste-placa");
    Check(factory->EnumWarpAdapter(IID_PPV_ARGS(warp.put())), "teste-placa");
    Check(D3D12CreateDevice(warp.get(), D3D_FEATURE_LEVEL_11_0, IID_PPV_ARGS(below.put())), "teste-placa");
    const D3D12_COMMAND_QUEUE_DESC desc = {};
    Check(below->CreateCommandQueue(&desc, IID_PPV_ARGS(queue.put())), "teste-placa");
    IUnknown* const queues[] = { queue.get() };
    Gpu gpu;
    Check(D3D11On12CreateDevice(below.get(), 0, nullptr, 0, queues, 1, 0, gpu.device.put(), gpu.context.put(), nullptr), "teste-placa");

    const auto stage = [&](bool fails) -> std::string {
        try {
            return gpu.Watch([&] { return fails ? throw StageError{ "convert-view", E_FAIL } : "nada"; });
        } catch (const StageError& e) {
            return e.stage;
        }
    };
    Expect(stage(false) == "nada" && stage(true) == "convert-view", "erro com a placa boa", stage(true));
    below->RemoveDevice();
    Expect(stage(true) == "gpu-lost", "erro com a placa reiniciada", stage(true));
}

/** O outro lado das imagens: outra placa (o Discord), que so tem os handles que o aviso disse. */
struct Receiver {
    Gpu gpu;
    Size canvas;
    std::vector<HANDLE> handles;
    std::vector<winrt::handle> copies;   // o numero de um handle fechado pode voltar em outro: a copia diz se ele ainda e o mesmo

    void Textures(const std::string& line) {
        std::string list;
        JsonText(line, "handles", list);
        handles.clear();
        copies.clear();
        for (size_t at = 0; at < list.size(); at = list.find(',', at) == std::string::npos ? list.size() : list.find(',', at) + 1) {
            handles.push_back(reinterpret_cast<HANDLE>(static_cast<intptr_t>(std::stoll(list.substr(at)))));
            DuplicateHandle(GetCurrentProcess(), handles.back(), GetCurrentProcess(), copies.emplace_back().put(), 0, FALSE, DUPLICATE_SAME_ACCESS);
        }
    }
    /** Os pontos da textura `i`; vazio = ela nao e BGRA. */
    std::vector<UINT> Pixels(size_t i) const {
        winrt::com_ptr<ID3D11Texture2D> texture;
        Check(gpu.device.as<ID3D11Device1>()->OpenSharedResource1(handles[i], IID_PPV_ARGS(texture.put())), "teste-handle");
        D3D11_TEXTURE2D_DESC desc = {};
        texture->GetDesc(&desc);
        return desc.Format == DXGI_FORMAT_B8G8R8A8_UNORM ? ReadBgra(gpu, texture.get(), canvas) : std::vector<UINT>{};
    }
    /** O cinza da textura `i`, que tem de ser o mesmo nela toda; -1 = nao e. */
    int Gray(size_t i) const {
        const std::vector<UINT> p = Pixels(i);
        return !p.empty() && std::count(p.begin(), p.end(), 0xFF000000 | (p[0] & 255) * 0x010101) == static_cast<ptrdiff_t>(p.size()) ? p[0] & 255 : -1;
    }
    std::string Grays() const {
        std::string out;
        for (size_t i = 0; i < handles.size(); i++) out += std::to_string(Gray(i)) + " ";
        return out;
    }
    /** Quantos dos handles ainda estao abertos. */
    size_t Open() const {
        size_t n = 0;
        for (size_t i = 0; i < handles.size(); i++) n += copies[i] && CompareObjectHandles(handles[i], copies[i].get());
        return n;
    }
};

void TestImages() {
    Gpu gpu;
    Receiver discord;
    OpenWarp(discord.gpu);
    if (!OpenWarp(gpu)) {
        printf("  imagens: PULADO, o WARP deste Windows nao desenha em NV12, e o codificador roda junto\n");
        return;
    }
    gpu.vendorId = 4318;
    gpu.deviceId = 9348;
    gpu.twins = 1;
    const Size canvas = discord.canvas = { 256, 144 };
    Images images;
    images.Open(gpu, canvas, 60, kHnsPerSecond / 240, GetCurrentProcessId());
    const Event released;
    Converter converter(gpu, canvas, released.get());

    /** Uma imagem nova, no passo de 60 por segundo. */
    const auto take = [&](CapturedFrame frame, Hns composed = 0) {
        Sleep(17);
        frame.arrived = Now();
        frame.composed = composed ? composed : frame.arrived;
        images.Take(frame);
        return frame;
    };
    /** Idem, toda do mesmo cinza. */
    const auto shot = [&](UINT gray, Hns composed = 0) { return take(Frame(gpu, std::vector<UINT>(256 * 144, 0xFF000000 | gray * 0x010101), canvas, canvas), composed); };
    /** O que sai no stdout ate a placa terminar (`ms`: quanto esperar por ela). */
    const auto pump = [&](DWORD ms = 1000) {
        return Written([&] {
            images.Pump();
            WaitForSingleObject(images.drawn.get(), ms);
            images.Pump();
        });
    };
    const auto number = [](const std::string& line, const char* key) {
        unsigned long long n = 0;
        return JsonUInt(line, key, n) ? static_cast<long long>(n) : -1;
    };
    const auto isImage = [&](const std::string& line, long long set, long long i) {
        return line.starts_with("{\"ev\":\"image\"") && line.find('\n') == line.size() - 1 && number(line, "set") == set && (i < 0 || number(line, "i") == i);
    };
    /** Quantos seguram a imagem da captura, contando quem pergunta. */
    const auto holders = [](const CapturedFrame& frame) {
        frame.texture->AddRef();
        return frame.texture->Release();
    };
    // a placa para no `hold` e so anda no `go`: ela espera por uma cerca que e a outra placa que abre
    winrt::com_ptr<ID3D11Fence> opener, gate;
    winrt::handle shared;
    Check(discord.gpu.device.as<ID3D11Device5>()->CreateFence(0, D3D11_FENCE_FLAG_SHARED, IID_PPV_ARGS(opener.put())), "teste-cerca");
    Check(opener->CreateSharedHandle(nullptr, GENERIC_ALL, nullptr, shared.put()), "teste-cerca");
    Check(gpu.device.as<ID3D11Device5>()->OpenSharedFence(shared.get(), IID_PPV_ARGS(gate.put())), "teste-cerca");
    UINT64 turn = 0;
    const auto hold = [&] { Check(gpu.context.as<ID3D11DeviceContext4>()->Wait(gate.get(), ++turn), "teste-cerca"); };
    const auto go = [&] {
        Check(discord.gpu.context.as<ID3D11DeviceContext4>()->Signal(opener.get(), turn), "teste-cerca");
        discord.gpu.context->Flush();
    };
    size_t stale = 0;   // do conjunto de antes, abertos depois da troca
    const auto turnOn = [&] {
        const std::string line = Written([&] { images.Switch(true); });
        stale = discord.Open();
        discord.Textures(line);
        return line;
    };

    // desligadas: nada sai e nada conta
    shot(10);
    shot(20);
    Expect(pump(20).empty() && !images.On(), "comecam desligadas");

    // ligadas com a tela parada: a ultima imagem sai na hora
    const Hns on = Now();
    std::string line = turnOn();
    Expect(line.starts_with("{\"ev\":\"textures\",\"set\":1,\"handles\":\"") && line.ends_with("\",\"w\":256,\"h\":144,\"vendor\":4318,\"device\":9348,\"twins\":1}\n") &&
        discord.handles.size() == 6 && discord.Open() == 6, "aviso das texturas", line);
    // e so quando a placa termina, por mais ocupada que ela esteja
    hold();
    line = pump(50);
    Expect(line.empty(), "avisou antes de a placa terminar", line);
    go();
    line = pump();
    Expect(isImage(line, 1, 0) && number(line, "n") == 0 && number(line, "at") >= on / 10 && discord.Gray(0) == 20, "a tela parada aparece ao ligar", line);

    // todas fora: nenhuma e tocada, as novas sao descartadas e contadas, e o codificador recebe todas sem esperar
    for (UINT i = 1; i < 6; i++) {
        shot(20 + 10 * i);
        line = pump();
        Expect(isImage(line, 1, i), "uma textura por imagem", line);
    }
    const std::string before = discord.Grays();
    Expect(before == "20 30 40 50 60 70 ", "o que ha em cada textura", before);
    images.TakeStats();
    Hns worst = 0;
    for (int i = 0; i < 10; i++) {
        const CapturedFrame frame = shot(255);
        Expect(converter.Draw(frame), "o codificador segue sem as imagens");
        const std::string said = Written([&] {
            const Hns start = Now();
            images.Pump();
            worst = std::max(worst, Now() - start);
        });
        Expect(said.empty(), "saiu imagem sem textura livre", said);
        converter.Sample(0, 0);
        WaitForSingleObject(released.get(), 1000);
    }
    Expect(WaitForSingleObject(images.drawn.get(), 50) == WAIT_TIMEOUT && discord.Grays() == before, "textura fora foi reescrita", discord.Grays());
    ImageStats stats = images.TakeStats();
    Expect(stats.sent == 0 && stats.dropped == 9 && stats.out == 6, "nove descartadas: a mais nova ainda espera", std::to_string(stats.dropped));
    Expect(Ms(worst) < 50, "sem textura, o Pump nao espera", std::to_string(Ms(worst)) + " ms");

    // "free" que nao vale: conta, e nada e solto
    images.Free(1, 6);
    images.Free(1, 999999999999);
    images.Free(0, 0);
    images.Free(2, 0);
    Expect(pump(20).empty() && images.Out() == 6, "free invalido soltou uma textura");
    images.Free(1, 2);
    images.Free(1, 2);   // repetido
    line = Written([&] { images.Pump(); });
    images.Free(1, 2);   // de novo, com a placa ja desenhando nela
    line += pump();
    Expect(isImage(line, 1, 2) && discord.Grays() == "20 30 255 50 60 70 ", "so a que voltou e reescrita", line + discord.Grays());
    shot(0);
    Expect(pump(50).empty() && discord.Gray(2) == 255, "free de antes de mandar soltou a textura");
    Expect(images.TakeStats().refused == 6, "free recusados");

    // tela parada: a ultima de novo, 100 ms depois, so quando a textura dela volta
    for (UINT i = 0; i < 6; i++) images.Free(1, i);
    line = pump();
    const long long still = number(line, "i"), n = number(line, "n");
    long long at = number(line, "at");
    const auto wakes = [&](DWORD ms) { return WaitForSingleObject(images.pace.get(), ms) == WAIT_OBJECT_0; };   // com a tela parada, so ele chama o Pump
    Expect(isImage(line, 1, 0) && wakes(1000) && pump(0).empty(), "repetiu com a textura fora", line);
    images.Free(1, still);
    line = pump(0);
    Expect(isImage(line, 1, still) && number(line, "n") == n + 1 && number(line, "at") > at + 90'000 && discord.Gray(still) == 0, "a ultima de novo", line);
    images.Free(1, still);
    Expect(pump(120).empty() && !wakes(300) && wakes(2000), "a seguinte e 1 s depois");
    line = pump(0);
    Expect(isImage(line, 1, still) && number(line, "n") == n + 2, "a ultima, mais uma vez", line);
    images.Free(1, still);
    // a tela volta com uma imagem montada um pouco antes dessa repeticao
    at = number(line, "at");
    shot(30, at * 10 - kHnsPerMs);
    line = pump();
    Expect(isImage(line, 1, -1) && number(line, "at") > at, "a hora voltou", line + std::to_string(at));
    images.Free(1, number(line, "i"));

    // placa atrasada: so duas esperam por ela, segurando a imagem da captura ate ela ler; das outras, vale a mais nova
    images.TakeStats();
    hold();
    const CapturedFrame first = shot(40);
    for (const UINT gray : { 50, 60, 70 }) {
        images.Pump();
        shot(gray);
    }
    images.Pump();
    Expect(holders(first) == 2, "a imagem voltou para a captura antes de a placa ler");
    go();
    line.clear();
    for (int i = 0; i < 4; i++) line += pump(100);
    stats = images.TakeStats();
    Expect(stats.sent == 3 && stats.dropped == 1 && discord.Grays().starts_with("40 50 70 ") && holders(first) == 1, "placa atrasada", line + discord.Grays());

    // ligar de novo no meio: conjunto novo, o de antes some do outro lado e o "free" dele nao vale
    hold();
    shot(20);
    images.Pump();   // uma ainda na placa
    line = turnOn();
    Expect(number(line, "set") == 2 && !stale && discord.Open() == 6, "conjunto velho ficou aberto", line + std::to_string(stale));
    images.Pump();
    Expect(wakes(1000) && pump(0).empty(), "repetiu do conjunto novo uma textura ainda sem imagem");
    go();
    WaitForSingleObject(images.drawn.get(), 1000);   // o aviso da que se perdeu na troca
    line = pump();
    Expect(isImage(line, 2, -1) && discord.Gray(number(line, "i")) == 20, "o conjunto novo comeca pela ultima imagem", line);
    images.TakeStats();
    images.Free(1, number(line, "i"));
    stats = images.TakeStats();
    Expect(stats.refused == 1 && stats.out == 1, "free do conjunto velho");

    // desligar, com uma esperando textura, fecha tudo no outro processo, e dali em diante nada sai nem conta
    for (int i = 0; i < 5; i++) {
        shot(30);
        pump();
    }
    shot(30);
    images.Pump();
    images.TakeStats();
    line = Written([&] { images.Switch(false); });
    Expect(line.empty() && discord.Open() == 0 && !images.On(), "desligar fecha tudo", line + std::to_string(discord.Open()));
    images.Free(2, 0);
    shot(30);
    const CapturedFrame latest = shot(40);
    Expect(pump(20).empty(), "imagem depois de desligar");
    stats = images.TakeStats();
    Expect(stats.sent == 0 && stats.dropped == 0 && stats.out == 0 && stats.refused == 1, "contas depois de desligar");

    // o fim do programa fecha no outro processo (CloseRemote) e depois a placa (Close): la, o numero fechado ja pode ser de outra coisa
    turnOn();
    images.CloseRemote();
    std::vector<winrt::handle> others(64);
    for (winrt::handle& other : others) other.attach(CreateEventW(nullptr, TRUE, FALSE, nullptr));
    images.Close();
    DWORD flags = 0;
    const auto alive = std::count_if(others.begin(), others.end(), [&](const winrt::handle& other) { return GetHandleInformation(other.get(), &flags); });
    Expect(alive == 64, "fechou duas vezes o que pos no outro processo", std::to_string(64 - alive));
    Expect(holders(latest) == 1, "fechada, ainda segura a imagem da captura");

    // ritmo, a 2 por segundo para dar tempo de ver: depois da que recupera um passo, a proxima espera a vez, e quem sai e a mais nova
    images.Open(gpu, canvas, 2, kHnsPerSecond / 240, GetCurrentProcessId());
    turnOn();
    for (const UINT gray : { 50, 60 }) {
        shot(gray);
        line = pump();
        Expect(isImage(line, 4, -1), "recupera um passo", line);
    }
    for (const UINT gray : { 70, 80 }) {
        shot(gray);
        line = pump(50);
        Expect(line.empty(), "saiu antes da vez", line);
    }
    Expect(wakes(1000), "ninguem chama a que esperava");
    Sleep(2);   // o temporizador pode acordar um tico antes da hora
    line = pump();
    Expect(isImage(line, 4, 2) && discord.Gray(2) == 80 && !images.TakeStats().dropped, "chegada a vez, sai a mais nova", line);
    images.Close();

    // a mesma captura para os dois, um desenho logo atras do outro: o NV12 do servidor e, byte por byte, o que ele seria sem as imagens, e a
    // imagem e a que sairia sem o servidor. Encolhida e com barra, para cada um passar por tudo o que o outro tambem usa
    const Size window = { 400, 150 };
    std::mt19937 random(7);
    std::vector<UINT> noise(static_cast<size_t>(window.w) * window.h);
    for (UINT& p : noise) p = 0xFF000000 | random();
    Converter apart(discord.gpu, canvas, released.get());   // na outra placa, que ainda nao desenhou nada
    const Picture server = Convert(apart, discord.gpu, released, noise, window, window);
    Painter painter(discord.gpu, canvas, DXGI_FORMAT_B8G8R8A8_UNORM);
    const Painting alone = painter.Create();
    painter.Draw(Frame(discord.gpu, noise, window, window), alone);
    const std::vector<UINT> friends = ReadBgra(discord.gpu, alone.texture.get(), canvas);
    images.Open(gpu, canvas, 60, kHnsPerSecond / 240, GetCurrentProcessId());
    turnOn();
    for (UINT i = 1; i < 4; i++) {
        take(Frame(gpu, noise, window, window));
        line = Written([&] { images.Pump(); });
        const Picture both = Convert(converter, gpu, released, noise, window, window);
        line += pump();
        Expect(both.y == server.y && both.uv == server.uv, "o NV12 do servidor mudou com as imagens", line);
        Expect(isImage(line, 5, -1) && discord.Pixels(number(line, "i")) == friends, "a imagem mudou com o servidor", line);
    }
    images.Close();
}

/** Uma porta UDP em 127.0.0.1, para fazer de conta que e um servidor. */
class LocalPort {
public:
    LocalPort() : socket_(socket(AF_INET, SOCK_DGRAM, IPPROTO_UDP)) {
        self_.sin_family = AF_INET;
        self_.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
        int size = sizeof(self_);
        bind(socket_, reinterpret_cast<const sockaddr*>(&self_), size);
        getsockname(socket_, reinterpret_cast<sockaddr*>(&self_), &size);
    }
    ~LocalPort() { closesocket(socket_); }
    LocalPort(const LocalPort&) = delete;
    LocalPort& operator=(const LocalPort&) = delete;
    const sockaddr_in& Address() const { return self_; }
    std::wstring At(const wchar_t* name = L"127.0.0.1") const { return name + (L":" + std::to_wstring(ntohs(self_.sin_port))); }
    void Send(const Bytes& data, const sockaddr_in& to) const {
        sendto(socket_, reinterpret_cast<const char*>(data.data()), static_cast<int>(data.size()), 0, reinterpret_cast<const sockaddr*>(&to), sizeof(to));
    }
    /** O que chegar em ate `ms`; vazio = nada. */
    Bytes Receive(DWORD ms, sockaddr_in& from) const {
        Bytes data(1500);
        int size = sizeof(from);
        setsockopt(socket_, SOL_SOCKET, SO_RCVTIMEO, reinterpret_cast<const char*>(&ms), sizeof(ms));
        const int n = recvfrom(socket_, reinterpret_cast<char*>(data.data()), static_cast<int>(data.size()), 0, reinterpret_cast<sockaddr*>(&from), &size);
        data.resize(n > 0 ? n : 0);
        return data;
    }

private:
    SOCKET socket_;
    sockaddr_in self_ = {};
};

const std::string kPublic = "203.0.113.7:41234";

/** A resposta certa a `question`, com o endereco `ip`:`port`. */
Bytes StunAnswer(const Bytes& question, const char* ip = "203.0.113.7", UINT port = 41234) {
    in_addr a = {};
    inet_pton(AF_INET, ip, &a);
    const UINT host = ntohl(a.s_addr) ^ 0x2112A442, mixed = port ^ 0x2112;
    // antes do endereco, um campo que nao interessa e ocupa 3 bytes: o enchimento ate 4 tambem tem de ser pulado
    Bytes m = Join({ { 1, 1, 0, 20, 0x21, 0x12, 0xA4, 0x42 }, { question.begin() + 8, question.end() }, { 0x80, 0x22, 0, 3, 'a', 'b', 'c', 0 }, { 0, 0x20, 0, 8, 0, 1 } });
    for (const UINT b : { mixed >> 8, mixed, host >> 24, host >> 16, host >> 8, host }) m.push_back(static_cast<BYTE>(b));
    return m;
}

bool IsStunQuestion(const Bytes& m) { return m.size() == 20 && std::equal(m.begin(), m.begin() + 8, Bytes{ 0, 1, 0, 0, 0x21, 0x12, 0xA4, 0x42 }.begin()); }

void TestPublicRoute() {
    const std::vector<std::string> six = { "10.0.0.1:1", "10.0.0.2:1", "10.0.0.3:1", "10.0.0.4:1", "10.0.0.5:1", "10.0.0.6:1" };
    const std::string five = "10.0.0.1:1,10.0.0.2:1,10.0.0.3:1,10.0.0.4:1,10.0.0.5:1,";
    Expect(JoinRoutes(six, "") == five + "10.0.0.6:1" && JoinRoutes(six, kPublic) == five + kPublic && JoinRoutes({}, kPublic) == kPublic, "nunca mais de 6 rotas");
    Expect(JoinRoutes(six, "10.0.0.6:1") == five + "10.0.0.6:1" && JoinRoutes(six, "10.0.0.6:2") == five + "10.0.0.6:2", "rota repetida: so com a mesma porta");

    WSADATA data;
    WSAStartup(MAKEWORD(2, 2), &data);
    Event signal;
    const LocalPort stun, stranger;
    struct Result { std::string local, all; double ms; };
    /** Pergunta a `server`, que responde a pergunta `n` (de 1 em diante) com `answer`. */
    const auto ask = [&](const std::wstring& server, const std::function<void(int n, const Bytes& question, const sockaddr_in& from)>& answer,
        Transport::Lookup lookup = GetAddrInfoW) {
        const std::jthread fake([&](const std::stop_token& stop) {
            for (int n = 0; !stop.stop_requested();) {
                sockaddr_in from = {};
                if (const Bytes question = stun.Receive(20, from); IsStunQuestion(question)) answer(++n, question, from);
            }
        });
        Transport transport(signal.get());
        transport.Open();
        Result r = { transport.Routes({}), {}, 0 };
        const Hns start = Now();
        r.all = transport.Routes(server, lookup);
        r.ms = Ms(Now() - start);
        return r;
    };
    const auto found = [](const Result& r) { return r.all == r.local + (r.local.empty() ? "" : ",") + kPublic; };
    const auto text = [](const Result& r) { return r.all + " em " + std::to_string(r.ms) + " ms; locais " + r.local; };
    const auto good = [&](int, const Bytes& question, const sockaddr_in& from) {
        for (int i = 0; i < 3; i++) stun.Send(StunAnswer(question), from);
    };

    for (const wchar_t* name : { L"127.0.0.1", L"localhost" }) {
        const Result r = ask(stun.At(name), good);
        Expect(found(r) && r.ms < 400, "resposta boa, tres vezes", text(r));
    }

    // cada resposta torta traz um endereco so dela: aceita, apareceria na lista no lugar do que vem por ultimo
    Result r = ask(stun.At(), [&](int, const Bytes& question, const sockaddr_in& from) {
        UINT port = 1;
        stranger.Send(StunAnswer(question, "198.51.100.1", port++), from);
        const auto bent = [&](const std::function<void(Bytes& m)>& bend, UINT at = 0) {
            Bytes m = StunAnswer(question, "198.51.100.1", at ? at : port++);
            bend(m);
            stun.Send(m, from);
        };
        bent([](Bytes& m) { m[19] ^= 1; });                                     // de outra pergunta
        bent([](Bytes& m) { m[4] ^= 1; });                                      // sem o numero fixo do STUN
        bent([](Bytes& m) { m[1] = 0x11; });                                    // erro
        bent([](Bytes& m) { m[0] = 0; });                                       // pergunta
        bent([](Bytes& m) { m.push_back(0); });                                 // maior do que diz
        bent([](Bytes& m) { m.pop_back(); });                                   // menor do que diz
        bent([](Bytes& m) { m.resize(28); m[3] = 8; m[23] = 200; });            // campo que passa do fim
        bent([](Bytes& m) { m.resize(28); m[3] = 8; });                         // sem endereco
        bent([](Bytes& m) { m[33] = 2; });                                      // IPv6
        bent([](Bytes& m) { m.resize(38); m[3] = 18; m[31] = 6; });             // endereco pela metade
        bent([](Bytes&) { }, 65536);                                            // porta 0
        bent([](Bytes& m) { m.resize(20); m[3] = 0; });
        bent([](Bytes& m) { m.resize(3); });
        bent([](Bytes& m) { m.clear(); });
        bent([](Bytes& m) { m.resize(2000); });
        stun.Send(StunAnswer(question), from);
    });
    Expect(found(r) && r.ms < 400, "resposta torta, de outra pergunta ou de outro endereco e ignorada", text(r));

    r = ask(stun.At(), [&](int n, const Bytes& question, const sockaddr_in& from) { if (n == 2) good(n, question, from); });
    Expect(found(r) && r.ms > 400, "a primeira pergunta se perdeu: pergunta de novo no meio do prazo", text(r));

    if (const std::string mine = r.local.substr(0, r.local.find(':')); !mine.empty()) {   // vazio: PC sem rede nenhuma
        r = ask(stun.At(), [&](int, const Bytes& question, const sockaddr_in& from) { stun.Send(StunAnswer(question, mine.c_str(), ntohs(from.sin_port)), from); });
        Expect(r.all == r.local && r.ms < 400, "PC direto na internet: a rota publica ja esta na lista", text(r));
    }

    // o nome: nao existe; demora mais que o prazo; demora e sobra pouco para a resposta, que nao vem
    r = ask(L"stun.invalid:3478", good, [](PCWSTR, PCWSTR, const ADDRINFOW*, PADDRINFOW*) -> INT { return WSAHOST_NOT_FOUND; });
    Expect(r.all == r.local && r.ms < 400, "nome que nao existe", text(r));
    r = ask(stun.At(), good, [](PCWSTR, PCWSTR, const ADDRINFOW*, PADDRINFOW*) -> INT { Sleep(2500); return WSAHOST_NOT_FOUND; });
    Expect(r.all == r.local && r.ms > 900 && r.ms < 1500, "nome que o Windows nao acha nunca nao segura a live", text(r));
    r = ask(stun.At(), [](int, const Bytes&, const sockaddr_in&) { }, [](PCWSTR name, PCWSTR port, const ADDRINFOW* hints, PADDRINFOW* list) -> INT {
        Sleep(600);
        return GetAddrInfoW(name, port, hints, list);
    });
    Expect(r.all == r.local && r.ms > 900 && r.ms < 1500, "nome lento e sem resposta: um prazo so para os dois", text(r));

    const std::jthread fake([&] {
        sockaddr_in from = {};
        if (const Bytes question = stun.Receive(1000, from); IsStunQuestion(question)) good(1, question, from);
    });
    const std::string line = Written([&] { Link(signal.get(), 12000).Open(stun.At()); });
    Expect(line.starts_with("{\"ev\":\"routes\",\"list\":\"") && line.ends_with(kPublic + "\"}\n"), "aviso das rotas", line);
}

/** O STUN nao responde a tempo, e as respostas dele chegam com a live ja procurando, e depois ligada a, um servidor no mesmo endereco. */
void TestLateAnswer() {
    WSADATA data;
    WSAStartup(MAKEWORD(2, 2), &data);
    Event signal;
    const LocalPort server;
    Transport transport(signal.get());
    transport.Open();
    const std::string local = transport.Routes({});
    const Hns asked = Now();
    const std::string all = transport.Routes(server.At());
    const double ms = Ms(Now() - asked);
    Expect(all == local && ms > 900 && ms < 1500, "sem resposta, so as locais", all + " em " + std::to_string(ms) + " ms");
    sockaddr_in pc = {};
    const Bytes question = server.Receive(50, pc), again = server.Receive(50, pc), third = server.Receive(50, pc);
    Expect(IsStunQuestion(question) && question == again && third.empty(), "duas perguntas iguais");
    if (!IsStunQuestion(question)) return;

    Session session;
    session.id = 0x123456;
    session.upKey.fill(1);
    session.downKey.fill(2);
    session.routes = { server.Address() };
    Cipher up(session.upKey, session.upSalt), down(session.downKey, session.downSalt);
    const Bytes late = StunAnswer(question);
    server.Send(late, pc);   // esta ja espera na porta quando o connect chega
    const Hns start = Now();
    transport.Connect(session);
    std::string events;
    double connected = 0, silent = 0;
    for (double at = 0; at < 5000 && !silent; at = Ms(Now() - start)) {
        Bytes probe = server.Receive(20, pc);
        server.Send(late, pc);
        if (at > 400 && !connected && probe.size() == kPacketHeader + 10 + kPacketTag && up.Open(probe.data(), 10)) {
            Bytes echo = { 0xE2, 0x12, 0x34, 0x56, 0, 0, 0, 0, 0, 0, 0, 1 };   // a unica palavra do servidor em todo o teste
            Bytes said = { 0x81, 0, 0, 0 };
            said.insert(said.end(), probe.begin() + kPacketHeader + 4, probe.begin() + kPacketHeader + 8);
            echo.resize(kPacketHeader + said.size() + kPacketTag);
            down.Seal(said, echo.data());
            server.Send(echo, pc);
        }
        for (const NetEvent event : transport.TakeNews().events) {
            events += std::to_string(static_cast<int>(event)) + " ";
            (event == NetEvent::connected ? connected : silent) = Ms(Now() - start);
        }
    }
    const std::string got = events + "ligou em " + std::to_string(connected) + " ms, silencio em " + std::to_string(silent) + " ms";
    Expect(events == "0 1 " && connected > 400 && silent - connected > 2900 && silent - connected < 3500, "resposta atrasada do STUN nao e o servidor", got);
}

void TestJson() {
    std::string text = "antes";
    unsigned long long n = 0;
    for (const char* line : { R"({"x":{"cmd":"stop"}})", R"({"x":["cmd",{"cmd":"stop"}]})", R"({"x":"\"cmd\":\"stop\""})", R"({"x":"cmd","y":"stop"})", R"({"x":{"y":{}},"z":{"cmd":"stop"}})",
             R"("cmd":"stop")", R"({"cmd)", R"({"cmd")", R"({"cmd":)", R"({"cmd":"stop)", R"({"x":"\)", "" })
        Expect(!JsonText(line, "cmd", text), "campo que nao e do primeiro nivel", line);
    for (const char* line : { R"({"cmd":"stop"})", R"({ "x" : {"cmd":"dance"}, "cmd" : "stop" })", R"({"x":[1,[2]],"cmd":"stop"})", R"({"x":"}","cmd":"stop"})", R"({"y":"a\\","cmd":"stop"})" })
        Expect(JsonText(line, "cmd", text) && text == "stop", "campo do primeiro nivel", line);
    for (const char* line : { R"({"n":8000.5})", R"({"n":8e3})", R"({"n":80x})", R"({"n":-1})", R"({"n":"8"})", R"({"n":})", R"({"x":{"n":8}})", R"({"n":1234567890123})" })
        Expect(!JsonUInt(line, "n", n), "numero torto", line);
    for (const char* line : { R"({"n":8000})", R"({"n":8000 , "x":1})", R"({"n": 8000,"x":{"n":1}})" })
        Expect(JsonUInt(line, "n", n) && n == 8000, "numero", line);
}

/** A classe deste processo no agendador da placa: pedir e ler nao usa a placa. */
void TestGpuPriority() {
    Expect(RaisesToHigh(0) && RaisesToHigh(2) && RaisesToHigh(3), "sobe quem esta abaixo");
    Expect(Draws(0x231b) && !Draws(0x342), "monitor virtual nao conta como placa");   // lidos num PC com os dois (02/01/2027)
    Expect(!RaisesToHigh(4) && !RaisesToHigh(5) && !RaisesToHigh(-1), "nunca baixa quem ja esta em HIGH ou REALTIME");
    const std::string before = GpuPriority();
    RaiseGpuPriority();
    const std::string after = GpuPriority();
    printf("  prioridade na placa: %s, pedida %s\n", before.c_str(), after.c_str());
    Expect(after == "high", "prioridade pedida e relida", after);
}

void TestRate() {
    struct Case { const char* what; UINT current, wanted, cap, rate; };
    for (const Case& c : { Case{ "sem teto", 12000, 12000, 0, 12000 }, { "teto acima do pedido", 12000, 12000, 20000, 12000 },
             { "3 amigos nao mudam 12 Mbps", 12000, 12000, 13636, 12000 }, { "4 amigos", 12000, 12000, 10227, 10227 },
             { "menos de 5% nao mexe", 12000, 12000, 11401, 12000 }, { "5% mexe", 12000, 12000, 11400, 11400 },
             { "o teto subiu", 10227, 12000, 20000, 12000 }, { "subiu menos de 5%", 11500, 12000, 20000, 11500 },
             { "de volta dos 5%", 11400, 12000, 20000, 12000 } }) {
        const UINT rate = NextRate(c.current, c.wanted, c.cap);
        Expect(rate == c.rate, c.what, std::to_string(rate));
    }
}

/** So no fim: fechado o stdin, a leitura derruba este processo em 3 s. */
void TestControl() {
    HANDLE read = nullptr, write = nullptr;
    CreatePipe(&read, &write, nullptr, 0);
    SetStdHandle(STD_INPUT_HANDLE, read);
    static Control control;
    control.Start();
    const auto send = [&](const std::string& text) {
        DWORD n = 0;
        WriteFile(write, text.data(), static_cast<DWORD>(text.size()), &n, nullptr);
    };
    // recusado com motivo, uma vez por linha, e o programa segue; "stop" dentro da linha grande demais nao vale
    std::string huge = R"({"cmd":"stop","x":")";
    huge.resize(64 * 1024 + 1, 'x');
    for (const std::string& bad : std::vector<std::string>{ "lixo", R"({"cmd":"dance"})", R"({"kbps":8000})", R"({"cmd":"bitrate"})",
             R"({"cmd":"bitrate","kbps":1})", R"({"cmd":"bitrate","kbps":"8000"})", R"({"x":{"cmd":"stop"}})", R"({"x":{"cmd":"bitrate","kbps":8000}})", huge }) {
        send(bad + "\n");
        const bool told = WaitForSingleObject(control.changed.get(), 300) == WAIT_OBJECT_0;
        Expect(told && control.TakeRefused().size() == 1 && !control.kbps, "linha recusada", bad.substr(0, 40));
    }
    for (const char* blank : { "\n", "\r\n", "\n\r\n\n" }) send(blank);
    Expect(WaitForSingleObject(control.changed.get(), 100) == WAIT_TIMEOUT && control.TakeRefused().empty(), "linha vazia e ignorada");
    Expect(WaitForSingleObject(control.stop.get(), 50) == WAIT_TIMEOUT, "linha recusada parou o programa");
    std::string full = R"({"cmd":"keyframe")";
    full.resize(64 * 1024 - 1, ' ');
    send(full + "}\n");
    Expect(WaitForSingleObject(control.changed.get(), 300) == WAIT_OBJECT_0 && control.keyframe.exchange(false), "linha de 64 KB vale");

    // connect: cada campo torto e recusado pelo nome, sem repetir o que veio, e o certo ainda vale depois
    const std::string key = "00112233445566778899aabbCCDDEEFF", salt = "0a0b0c0d", good = "192.168.0.50:8788,200.1.2.3:41234";
    struct Fields { const char* wrong; std::string sid, up, down, upsalt, downsalt, routes; };
    const auto connect = [](const Fields& f) {
        return R"({"cmd":"connect","sid":)" + f.sid + R"(,"up":")" + f.up + R"(","down":")" + f.down + R"(","upsalt":")" + f.upsalt + R"(","downsalt":")" +
            f.downsalt + R"(","routes":")" + f.routes + "\"}\n";
    };
    for (const Fields& f : { Fields{ "sid", "16777216", key, key, salt, salt, good }, { "sid", "\"7\"", key, key, salt, salt, good },
             { "up", "7", key.substr(2), key, salt, salt, good }, { "up", "7", "zz" + key.substr(2), key, salt, salt, good }, { "down", "7", key, key + "00", salt, salt, good },
             { "upsalt", "7", key, key, "", salt, good }, { "downsalt", "7", key, key, salt, "0a0b0c0-", good }, { "routes", "7", key, key, salt, salt, "" },
             { "routes", "7", key, key, salt, salt, "192.168.0.50" }, { "routes", "7", key, key, salt, salt, "192.168.0.50:" },
             { "routes", "7", key, key, salt, salt, "192.168.0.50:0" }, { "routes", "7", key, key, salt, salt, "192.168.0.50:65536" },
             { "routes", "7", key, key, salt, salt, "192.168.0.50:87x8" }, { "routes", "7", key, key, salt, salt, "192.168.0:8788" },
             { "routes", "7", key, key, salt, salt, "telinha.com:8788" }, { "routes", "7", key, key, salt, salt, good + "," },
             { "routes", "7", key, key, salt, salt, good + "," + good + "," + good + ",1.2.3.4:5" } }) {
        send(connect(f));
        const bool told = WaitForSingleObject(control.changed.get(), 300) == WAIT_OBJECT_0;
        const auto why = control.TakeRefused();
        Expect(told && why.size() == 1 && why[0] == std::string("connect invalido: ") + f.wrong && !control.TakeConnect(), "connect torto", std::string(f.wrong) + " " + f.routes);
    }
    send(connect({ "", "16777215", key, key.substr(2) + "00", salt, "ffffffff", good }));
    Expect(WaitForSingleObject(control.changed.get(), 300) == WAIT_OBJECT_0 && control.TakeRefused().empty(), "connect certo");
    const auto session = control.TakeConnect();
    Expect(session && session->id == 0xFFFFFF && session->upKey[1] == 0x11 && session->upKey[15] == 0xFF && session->downKey[0] == 0x11 && session->downKey[15] == 0 &&
            session->upSalt[3] == 0x0D && session->downSalt[0] == 0xFF && session->routes.size() == 2 && ntohs(session->routes[0].sin_port) == 8788 &&
            ntohl(session->routes[1].sin_addr.s_addr) == 0xC8010203, "campos do connect");
    send(connect({ "", "1", key, key, salt, salt, good }));
    Expect(WaitForSingleObject(control.changed.get(), 300) == WAIT_OBJECT_0 && control.TakeRefused().size() == 1 && !control.TakeConnect(), "segundo connect recusado");

    // imagens: "on" so 0 ou 1; o "free" nunca vira aviso de erro
    for (const char* bad : { R"({"cmd":"images"})", R"({"cmd":"images","on":2})", R"({"cmd":"images","on":"1"})", R"({"cmd":"images","on":true})" }) {
        send(std::string(bad) + "\n");
        Expect(WaitForSingleObject(control.changed.get(), 300) == WAIT_OBJECT_0 && control.TakeRefused().size() == 1 && control.images == -1, "images torto", bad);
    }
    for (const int on : { 1, 0 }) {
        send("{\"cmd\":\"images\",\"on\":" + std::to_string(on) + "}\n");
        Expect(WaitForSingleObject(control.changed.get(), 300) == WAIT_OBJECT_0 && control.images.exchange(-1) == on, "images");
    }
    const auto drain = [&](size_t count) {
        std::vector<Freed> all;
        while (all.size() < count && WaitForSingleObject(control.changed.get(), 1000) == WAIT_OBJECT_0)
            for (const Freed& f : control.TakeFreed()) all.push_back(f);
        return all;
    };
    send("{\"cmd\":\"free\",\"set\":3,\"i\":5}\n{\"cmd\":\"free\",\"set\":3}\n{\"cmd\":\"free\",\"set\":3,\"i\":-1}\n{\"cmd\":\"free\",\"set\":4,\"i\":0}\n");
    const auto freed = drain(4);
    Expect(freed.size() == 4 && freed[0].set == 3 && freed[0].i == 5 && !freed[1].set && !freed[2].set && freed[3].set == 4 && control.TakeRefused().empty(), "free");
    // sao 60 por segundo: um minuto deles, de 10 em 10 segundos
    std::string burst;
    for (int i = 0; i < 600; i++) burst += "{\"cmd\":\"free\",\"set\":1,\"i\":" + std::to_string(i % 6) + "}\n";
    size_t got = 0;
    const Hns start = Now();
    for (int i = 0; i < 6; i++) {
        send(burst);
        got += drain(600).size();
    }
    printf("  imagens: 3600 \"free\" lidos em %.1f ms\n", Ms(Now() - start));
    Expect(got == 3600 && Ms(Now() - start) < 1000, "um minuto de free", std::to_string(got));
    WaitForSingleObject(control.changed.get(), 50);   // o aviso do ultimo pode ter sobrado

    send("{\"cmd\":\"bitrate\", \"kbps\" : 8000}\n{\"cmd\":\"key");
    Expect(WaitForSingleObject(control.changed.get(), 1000) == WAIT_OBJECT_0 && control.kbps == 8000 && !control.keyframe, "comando de taxa");
    send("frame\"}\n");
    Expect(WaitForSingleObject(control.changed.get(), 1000) == WAIT_OBJECT_0 && control.keyframe, "comando cortado no meio");
    Expect(WaitForSingleObject(control.stop.get(), 50) == WAIT_TIMEOUT, "parou sem mandarem");
    CloseHandle(write);
    Expect(WaitForSingleObject(control.stop.get(), 1000) == WAIT_OBJECT_0, "stdin fechado");
}

}  // namespace

int wmain(int argc, wchar_t** argv) {
    SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);   // como o programa: pontos reais da tela
    setvbuf(stdout, nullptr, _IONBF, 0);
    if (argc == 2 && !wcscmp(argv[1], L"--stuck")) {
        static Control control;
        control.Start();
        Sleep(INFINITE);
    }
    try {
        TestLayout();
        TestPacer();
        TestRepeater();
        TestHevc();
        TestOptions();
        TestJson();
        TestConverter();
        TestBgra();
        TestGpuLost();
        TestImages();
        TestEvents();
        TestPublicRoute();
        TestLateAnswer();
        TestGpuPriority();
        TestRate();
        TestControl();
    } catch (const StageError& e) {
        printf("FALHOU: erro em %s (0x%08lX)\n", e.stage, static_cast<unsigned long>(e.hr));
        failures++;
    }
    printf(failures ? "[test-unit] %d falha(s)\n" : "[test-unit] tudo certo\n", failures);
    return failures ? 1 : 0;
}
