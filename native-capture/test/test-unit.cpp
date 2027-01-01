// SPDX-License-Identifier: GPL-3.0-or-later
// Testes do telinha-live que so usam o processador: contas de tamanho, ritmo, leitura do H.265, comandos do stdin e a conversao
// de cor (os mesmos shaders, no desenhista por software do Windows, o WARP). Nao captura, nao codifica e nao toca na placa.
//
//     test-unit.exe           roda tudo; codigo 0 = passou
//     test-unit.exe --stuck   a thread principal trava de proposito: fechado o stdin, o processo tem de morrer sozinho em 3 s

#include <winsock2.h>

#include <mfapi.h>

#include <cmath>
#include <cstdio>
#include <random>
#include <string>
#include <vector>

#include "control.h"
#include "converter.h"
#include "gpu.h"
#include "hevc.h"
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
}

struct Picture {
    std::vector<BYTE> y, uv;   // sem folga entre as linhas
};

/** Converte uma imagem BGRA (`texture` pode ser maior que `content`) e traz o NV12 de volta. */
Picture Convert(Converter& converter, const Gpu& gpu, const Event& released, const std::vector<UINT>& bgra, Size texture, Size content) {
    const Size canvas = converter.Canvas();
    CapturedFrame frame;
    const CD3D11_TEXTURE2D_DESC desc(DXGI_FORMAT_B8G8R8A8_UNORM, texture.w, texture.h, 1, 1, D3D11_BIND_SHADER_RESOURCE);
    const D3D11_SUBRESOURCE_DATA data = { bgra.data(), texture.w * 4, 0 };
    Check(gpu.device->CreateTexture2D(&desc, &data, frame.texture.put()), "teste-textura");
    frame.content = content;
    while (!converter.Draw(frame))   // as texturas voltam por um aviso do Media Foundation, que vem de outra thread
        if (WaitForSingleObject(released.get(), 1000) != WAIT_OBJECT_0) throw StageError{ "teste-desenho", E_FAIL };

    winrt::com_ptr<IMFMediaBuffer> buffer;
    Check(converter.Sample(0, 0)->GetBufferByIndex(0, buffer.put()), "teste-amostra");
    winrt::com_ptr<ID3D11Texture2D> output, copy;
    Check(buffer.as<IMFDXGIBuffer>()->GetResource(IID_PPV_ARGS(output.put())), "teste-amostra");
    CD3D11_TEXTURE2D_DESC staging(DXGI_FORMAT_NV12, canvas.w, canvas.h, 1, 1, 0, D3D11_USAGE_STAGING, D3D11_CPU_ACCESS_READ);
    Check(gpu.device->CreateTexture2D(&staging, nullptr, copy.put()), "teste-leitura");
    gpu.context->CopyResource(copy.get(), output.get());
    D3D11_MAPPED_SUBRESOURCE map = {};
    Check(gpu.context->Map(copy.get(), 0, D3D11_MAP_READ, 0, &map), "teste-leitura");
    Picture out;
    const auto* bytes = static_cast<const BYTE*>(map.pData);
    for (UINT i = 0; i < canvas.h; i++) out.y.insert(out.y.end(), bytes + i * map.RowPitch, bytes + i * map.RowPitch + canvas.w);
    for (UINT i = canvas.h; i < canvas.h * 3 / 2; i++) out.uv.insert(out.uv.end(), bytes + i * map.RowPitch, bytes + i * map.RowPitch + canvas.w);
    gpu.context->Unmap(copy.get(), 0);
    return out;
}

double LumaOf(UINT bgra) {
    const double r = bgra >> 16 & 255, g = bgra >> 8 & 255, b = bgra & 255;
    return 16 + (0.2126 * r + 0.7152 * g + 0.0722 * b) * 219 / 255;
}

void TestConverter() {
    Check(MFStartup(MF_VERSION, MFSTARTUP_LITE), "teste-media-foundation");
    Gpu gpu;
    Check(D3D11CreateDevice(nullptr, D3D_DRIVER_TYPE_WARP, nullptr, D3D11_CREATE_DEVICE_BGRA_SUPPORT, nullptr, 0, D3D11_SDK_VERSION,
              gpu.device.put(), nullptr, gpu.context.put()), "teste-warp");
    UINT support = 0;
    if (FAILED(gpu.device->CheckFormatSupport(DXGI_FORMAT_NV12, &support)) || !(support & D3D11_FORMAT_SUPPORT_RENDER_TARGET)) {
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

/** O que `send` escreveu no stdout do programa. */
template <typename Send>
std::string Written(const Send& send) {
    HANDLE read = nullptr, write = nullptr;
    CreatePipe(&read, &write, nullptr, 0);
    const HANDLE before = GetStdHandle(STD_OUTPUT_HANDLE);
    SetStdHandle(STD_OUTPUT_HANDLE, write);
    send();
    SetStdHandle(STD_OUTPUT_HANDLE, before);
    char buf[4096];
    DWORD n = 0;
    ReadFile(read, buf, sizeof(buf), &n, nullptr);
    CloseHandle(read);
    CloseHandle(write);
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
    const std::string key = "00112233445566778899aabbCCDDEEFF", salt = "0a0b0c0d", good = "192.168.0.110:8788,200.1.2.3:41234";
    struct Fields { const char* wrong; std::string sid, up, down, upsalt, downsalt, routes; };
    const auto connect = [](const Fields& f) {
        return R"({"cmd":"connect","sid":)" + f.sid + R"(,"up":")" + f.up + R"(","down":")" + f.down + R"(","upsalt":")" + f.upsalt + R"(","downsalt":")" +
            f.downsalt + R"(","routes":")" + f.routes + "\"}\n";
    };
    for (const Fields& f : { Fields{ "sid", "16777216", key, key, salt, salt, good }, { "sid", "\"7\"", key, key, salt, salt, good },
             { "up", "7", key.substr(2), key, salt, salt, good }, { "up", "7", "zz" + key.substr(2), key, salt, salt, good }, { "down", "7", key, key + "00", salt, salt, good },
             { "upsalt", "7", key, key, "", salt, good }, { "downsalt", "7", key, key, salt, "0a0b0c0-", good }, { "routes", "7", key, key, salt, salt, "" },
             { "routes", "7", key, key, salt, salt, "192.168.0.110" }, { "routes", "7", key, key, salt, salt, "192.168.0.110:" },
             { "routes", "7", key, key, salt, salt, "192.168.0.110:0" }, { "routes", "7", key, key, salt, salt, "192.168.0.110:65536" },
             { "routes", "7", key, key, salt, salt, "192.168.0.110:87x8" }, { "routes", "7", key, key, salt, salt, "192.168.0:8788" },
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
        TestEvents();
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
