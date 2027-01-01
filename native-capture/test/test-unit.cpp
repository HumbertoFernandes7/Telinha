// SPDX-License-Identifier: GPL-3.0-or-later
// Testes do telinha-live que so usam o processador: contas de tamanho, ritmo, leitura do H.265, comandos do stdin e a conversao
// de cor (os mesmos shaders, no desenhista por software do Windows, o WARP). Nao captura, nao codifica e nao toca na placa.
//
//     test-unit.exe           roda tudo; codigo 0 = passou
//     test-unit.exe --stuck   a thread principal trava de proposito: fechado o stdin, o processo tem de morrer sozinho em 3 s

#include <cmath>
#include <cstdio>
#include <random>
#include <string>
#include <vector>

#include "control.h"
#include "converter.h"
#include "hevc.h"
#include "json.h"
#include "layout.h"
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

void TestLayout() {
    Expect(OutputSize({ 2560, 1440 }, 1080) == Size{ 1920, 1080 }, "tela 1440p em 1080p");
    Expect(OutputSize({ 1920, 1080 }, 1440) == Size{ 1920, 1080 }, "nunca amplia");
    Expect(OutputSize({ 1080, 1920 }, 1080) == Size{ 608, 1080 }, "monitor em pe");
    Expect(OutputSize({ 3440, 1440 }, 1440) == Size{ 2560, 1072 }, "ultrawide");
    for (const UINT maxHeight : { 720u, 1080u, 1440u })
        for (UINT w = 1; w < 4200; w += w < 300 ? 1 : 13)
            for (UINT h = 1; h < 2400; h += h < 200 ? 1 : 11) {
                const Size source = { w, h }, canvas = OutputSize(source, maxHeight);
                const Placement p = Place(source, canvas);
                const bool fits = w <= maxHeight * 16 / 9 && h <= maxHeight;
                const bool ok = canvas.w % 8 == 0 && canvas.h % 8 == 0 && canvas.w >= kMinOutW && canvas.h >= kMinOutH &&
                    canvas.w <= maxHeight * 16 / 9 && canvas.h <= maxHeight && p.x % 2 == 0 && p.y % 2 == 0 && p.w && p.h &&
                    p.x + RoundUp(p.w, 2) <= canvas.w && p.y + RoundUp(p.h, 2) <= canvas.h && p.scaled == !fits;
                if (!ok) return Expect(false, "tamanho", Text(source) + " -> " + Text(canvas));
            }
}

/** Passa `seconds` de imagens do monitor pelo ritmo. Devolve os intervalos entre as que saem, em ms. */
std::vector<double> Pace(double sourceHz, double monitorHz, UINT fps, double seconds, double jitterMs) {
    Pacer pacer(fps, static_cast<Hns>(kHnsPerSecond / monitorHz));
    std::mt19937 random(1);
    std::uniform_real_distribution<double> jitter(-jitterMs, jitterMs);
    std::vector<double> gaps;
    Hns last = 0;
    for (int i = 0; i < sourceHz * seconds; i++) {
        const Hns t = kHnsPerSecond + static_cast<Hns>((i / sourceHz + jitter(random) / 1000) * kHnsPerSecond);
        if (pacer.Hold(t)) continue;
        pacer.Took(t);
        if (last) gaps.push_back(Ms(t - last));
        last = t;
    }
    return gaps;
}

void TestPacer() {
    struct Case { double source, monitor; UINT fps; double jitter, minFps, maxFps, maxGapMs; };
    for (const Case& c : { Case{ 240, 240, 60, 0, 59.9, 60.1, 16.8 }, { 60, 240, 60, 0.3, 59.5, 60.1, 18 }, { 60, 60, 60, 1, 59.5, 60.1, 19 },
             { 144, 144, 60, 0, 59, 60.5, 21 }, { 75, 75, 60, 0, 59, 60.5, 27 }, { 59.94, 60, 60, 0.5, 59.5, 60.1, 19 },
             { 30, 60, 60, 0, 29.9, 30.1, 34 }, { 165, 165, 30, 0, 29.5, 30.3, 37 } }) {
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
    p = {};
    Expect(p.Inspect(alone.data(), alone.size(), key).empty(), "tamanho novo esquece o cabecalho antigo");
    for (const Bytes& broken : { Bytes{}, Bytes{ 0 }, Bytes{ 0, 0, 1 }, Bytes{ 0, 0, 0, 1 }, Bytes(64, 0), Nal(32, 0) }) {
        p.Inspect(broken.data(), broken.size(), key);
        Expect(!key, "quadro torto");
    }
}

void TestOptions() {
    const auto parse = [](std::vector<std::wstring> args) {
        args.insert(args.begin(), L"exe");
        std::vector<wchar_t*> raw;
        for (auto& a : args) raw.push_back(a.data());
        Options o;
        std::string why;
        return ParseOptions(static_cast<int>(raw.size()), raw.data(), o, why);
    };
    Expect(parse({ L"--source", L"screen:0" }), "tela 0");
    for (const auto& bad : std::vector<std::vector<std::wstring>>{ {}, { L"--source" }, { L"--source", L"screen:63" }, { L"--source", L"screen:-1" },
             { L"--source", L"screen:0x10000000000000000" }, { L"--source", L"window:1" }, { L"--source", L"screen:0", L"--max-height", L"1081" },
             { L"--source", L"screen:0", L"--fps", L"60x" }, { L"--source", L"screen:0", L"--nada", L"1" } })
        Expect(!parse(bad), "argumento errado aceito", bad.empty() ? "" : Utf8(bad.back().c_str()));
}

struct Picture {
    std::vector<BYTE> y, uv;   // sem folga entre as linhas
};

/** Converte uma imagem BGRA (`texture` pode ser maior que `content`) e traz o NV12 de volta. */
Picture Convert(Converter& converter, const Gpu& gpu, const std::vector<UINT>& bgra, Size texture, Size content, Size canvas) {
    CapturedFrame frame;
    const CD3D11_TEXTURE2D_DESC desc(DXGI_FORMAT_B8G8R8A8_UNORM, texture.w, texture.h, 1, 1, D3D11_BIND_SHADER_RESOURCE);
    const D3D11_SUBRESOURCE_DATA data = { bgra.data(), texture.w * 4, 0 };
    Check(gpu.device->CreateTexture2D(&desc, &data, frame.texture.put()), "teste-textura");
    frame.content = content;
    converter.Resize(canvas);
    if (!converter.Draw(frame)) throw StageError{ "teste-desenho", E_FAIL };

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
    Gpu gpu;
    Check(D3D11CreateDevice(nullptr, D3D_DRIVER_TYPE_WARP, nullptr, D3D11_CREATE_DEVICE_BGRA_SUPPORT, nullptr, 0, D3D11_SDK_VERSION,
              gpu.device.put(), nullptr, gpu.context.put()), "teste-warp");
    UINT support = 0;
    if (FAILED(gpu.device->CheckFormatSupport(DXGI_FORMAT_NV12, &support)) || !(support & D3D11_FORMAT_SUPPORT_RENDER_TARGET)) {
        printf("  cor: PULADO, o WARP deste Windows nao desenha em NV12\n");
        return;
    }
    const Event released;
    Converter converter(gpu, released.get());

    // cores chapadas: os valores do BT.709 em faixa limitada
    struct Solid { UINT bgra; int y, u, v; };
    for (const Solid& s : { Solid{ 0xFF000000, 16, 128, 128 }, { 0xFFFFFFFF, 235, 128, 128 }, { 0xFFFF0000, 63, 102, 240 },
             { 0xFF00FF00, 173, 42, 26 }, { 0xFF0000FF, 32, 240, 118 }, { 0xFF808080, 126, 128, 128 } }) {
        const Picture p = Convert(converter, gpu, std::vector<UINT>(256 * 144, s.bgra), { 256, 144 }, { 256, 144 }, { 256, 144 });
        int worst = 0;
        for (const BYTE y : p.y) worst = std::max(worst, std::abs(y - s.y));
        for (size_t i = 0; i < p.uv.size(); i++) worst = std::max(worst, std::abs(p.uv[i] - (i % 2 ? s.v : s.u)));
        char line[96];
        snprintf(line, sizeof(line), "%08X: pior diferenca %d", s.bgra, worst);
        Expect(worst <= 1, "cor chapada", line);
    }

    // janela impar dentro de uma textura maior (o resto e lixo verde): sai ponto por ponto, centralizada, com barra preta, sem lixo
    std::mt19937 random(7);
    const Size content = { 1365, 767 }, texture = { 1408, 896 }, canvas = OutputSize(content, 1080);
    std::vector<UINT> noise(static_cast<size_t>(texture.w) * texture.h, 0xFF00FF00);
    for (UINT y = 0; y < content.h; y++)
        for (UINT x = 0; x < content.w; x++) {
            const UINT gray = random() & 127;
            noise[static_cast<size_t>(y) * texture.w + x] = 0xFF000000 | gray * 0x010101;
        }
    const Picture odd = Convert(converter, gpu, noise, texture, content, canvas);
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
    const Picture scaled = Convert(converter, gpu, ramp, from, from, to);
    worst = 0;
    for (UINT y = 0; y < to.h; y++)
        for (UINT x = 0; x < to.w; x++) {
            const double r = ((x + 0.5) * from.w / to.w - 0.5) * 255 / (from.w - 1), g = ((y + 0.5) * from.h / to.h - 0.5) * 255 / (from.h - 1);
            worst = std::max(worst, std::abs(scaled.y[static_cast<size_t>(y) * to.w + x] - (16 + (0.2126 * r + 0.7152 * g) * 219 / 255)));
        }
    printf("  cor: pior diferenca, 1440p em 1080p: %.1f\n", worst);
    Expect(worst <= 2, "reducao");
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
    send("lixo\n{\"cmd\":\"bitrate\",\"kbps\":1}\n{\"cmd\":\"bitrate\", \"kbps\" : 8000}\n{\"cmd\":\"key");
    Expect(WaitForSingleObject(control.changed.get(), 1000) == WAIT_OBJECT_0 && control.kbps == 8000 && !control.keyframe, "comando de taxa");
    send("frame\"}\n");
    Expect(WaitForSingleObject(control.changed.get(), 1000) == WAIT_OBJECT_0 && control.keyframe, "comando cortado no meio");
    Expect(WaitForSingleObject(control.stop.get(), 50) == WAIT_TIMEOUT, "parou sem mandarem");
    CloseHandle(write);
    Expect(WaitForSingleObject(control.stop.get(), 1000) == WAIT_OBJECT_0, "stdin fechado");
}

}  // namespace

int wmain(int argc, wchar_t** argv) {
    setvbuf(stdout, nullptr, _IONBF, 0);
    if (argc == 2 && !wcscmp(argv[1], L"--stuck")) {
        static Control control;
        control.Start();
        Sleep(INFINITE);
    }
    try {
        TestLayout();
        TestPacer();
        TestHevc();
        TestOptions();
        TestConverter();
        TestControl();
    } catch (const StageError& e) {
        printf("FALHOU: erro em %s (0x%08lX)\n", e.stage, static_cast<unsigned long>(e.hr));
        failures++;
    }
    printf(failures ? "[test-unit] %d falha(s)\n" : "[test-unit] tudo certo\n", failures);
    return failures ? 1 : 0;
}
