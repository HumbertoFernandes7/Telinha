// SPDX-License-Identifier: GPL-3.0-or-later
#include "stats.h"

#include <algorithm>

#include "json.h"
#include "transport.h"

void Histogram::Add(Hns t) {
    buckets_[std::min<size_t>(static_cast<size_t>(std::max<Hns>(t, 0) / 1000), kBuckets)]++;
    count_++;
    sum_ += t;
    max_ = std::max(max_, t);
}

double Histogram::PercentileMs(double p) const {
    if (!count_) return 0;
    const auto wanted = static_cast<uint64_t>(p * static_cast<double>(count_ - 1));
    uint64_t seen = 0;
    for (size_t i = 0; i < kBuckets; i++) {
        seen += buckets_[i];
        if (seen > wanted) return static_cast<double>(i) / 10 + 0.05;
    }
    return MaxMs();
}

void Stats::Encoded(Hns composed, Hns arrived, Hns submitted, Hns done, size_t bytes, bool key, bool repeated) {
    for (Counters* c : { &now_, &all_ }) {
        c->encoded++;
        c->bytes += bytes;
        if (key) c->keys++;
        c->encode.Add(done - submitted);
        if (repeated) {
            c->repeated++;   // refeito a pedido: o quadro e velho, nao conta na demora nem no ritmo
        } else {
            c->total.Add(done - arrived);
            if (last_) c->gap.Add(composed - last_);
        }
    }
    if (!repeated) last_ = composed;
}

void Stats::Roll() {
    all_.captured += now_.captured;
    all_.skipped += now_.skipped;
    now_ = Counters();
}

bool Stats::SendSecond(Size out, const char* gpuClass, const NetStats* net, const ImageStats* images) {
    const Hns t = Now();
    const double seconds = static_cast<double>(t - second_) / kHnsPerSecond;
    second_ = t;
    JsonLine line("stats");
    line.Num("t", static_cast<double>(t - start_) / kHnsPerSecond, 1)
        .Int("captured", now_.captured).Int("encoded", now_.encoded).Int("skipped", now_.skipped)
        .Num("msAvg", now_.total.MeanMs()).Num("msP95", now_.total.PercentileMs(0.95))
        .Num("arriveMsAvg", now_.total.MeanMs())   // igual ao msAvg, que tambem ja conta do aviso da captura
        .Num("encodeMsAvg", now_.encode.MeanMs())
        .Num("gapMsMax", now_.gap.MaxMs(), 1)
        .Num("kbps", static_cast<double>(now_.bytes) * 8 / 1000 / seconds, 0)
        .Int("keys", now_.keys).Int("w", out.w).Int("h", out.h);
    if (net) line.Num("loss", net->loss, 1).Int("rtt", net->rttMs).Int("resent", net->resent).Int("viewers", net->viewers).Int("cap", net->capKbps);
    if (images) line.Int("img", images->sent).Int("imgDrop", images->dropped).Int("imgOut", images->out).Int("imgBad", images->refused);
    line.Int("idleMs", (t - newest_) / kHnsPerMs).Str("gpuClass", gpuClass);
    Roll();
    return line.Send();
}

bool Stats::SendTotal(const char* reason) {
    Roll();
    const double seconds = first_ ? std::max(static_cast<double>(Now() - first_) / kHnsPerSecond, 0.001) : 1;
    return JsonLine("end").Str("reason", reason).Num("seconds", seconds, 1)
        .Int("captured", all_.captured).Int("encoded", all_.encoded).Int("skipped", all_.skipped)
        .Int("repeated", all_.repeated).Int("keys", all_.keys)
        .Num("fps", (all_.encoded - all_.repeated) / seconds)   // imagem repetida e tela parada, nao ritmo
        .Num("msAvg", all_.total.MeanMs()).Num("msP50", all_.total.PercentileMs(0.5))
        .Num("msP95", all_.total.PercentileMs(0.95)).Num("msP99", all_.total.PercentileMs(0.99)).Num("msMax", all_.total.MaxMs())
        .Num("encodeMsAvg", all_.encode.MeanMs()).Num("encodeMsP95", all_.encode.PercentileMs(0.95))
        .Num("gapMsP50", all_.gap.PercentileMs(0.5)).Num("gapMsP95", all_.gap.PercentileMs(0.95))
        .Num("gapMsP99", all_.gap.PercentileMs(0.99)).Num("gapMsMax", all_.gap.MaxMs())
        .Num("kbps", static_cast<double>(all_.bytes) * 8 / 1000 / seconds, 0)
        .Send();
}
