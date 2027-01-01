// SPDX-License-Identifier: GPL-3.0-or-later
#include "link.h"

#include <algorithm>

#include "json.h"

UINT NextRate(UINT current, UINT wanted, UINT cap) {
    const UINT target = cap ? std::min(wanted, cap) : wanted;
    const UINT change = target > current ? target - current : current - target;
    return change * 20 >= current ? target : current;
}

void Link::Open(const std::wstring& stun) {
    transport_.Open();
    JsonLine("routes").Str("list", transport_.Routes(stun)).Send();
}

Link::News Link::Update() {
    const Transport::News got = transport_.TakeNews();
    News news;
    news.key = got.key;
    for (const NetEvent event : got.events) {
        static constexpr const char* kNames[] = { "connected", "silent", "back", "lost", "bye" };
        JsonLine("net").Str("state", kNames[static_cast<size_t>(event)]).Send();
        sending_ = event == NetEvent::connected || event == NetEvent::back;
        KeepAwake(sending_);
        if (sending_) news.started = news.key = true;
        if (event == NetEvent::lost) news.end = "server-gone";
        if (event == NetEvent::bye) news.end = "server-bye";
    }
    cap_ = got.capKbps;
    if (const UINT rate = NextRate(rate_, wanted_, cap_); rate != rate_) {
        SetRate(rate);
        news.kbps = rate;
    }
    return news;
}

UINT Link::Want(UINT kbps) {
    wanted_ = kbps;
    SetRate(cap_ ? std::min(kbps, cap_) : kbps);
    return rate_;
}

void Link::SetRate(UINT kbps) {
    rate_ = kbps;
    transport_.SetRate(kbps);
}
