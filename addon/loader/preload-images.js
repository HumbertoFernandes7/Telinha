/*
 * Telinha add-on - the page's side of the pictures telinha-live.exe captures for the direct stream. main.js registers it on
 * the default session (registerPreloadScript), next to Vencord's and Discord's own preloads, which it does not touch. The
 * main process opens each texture and sends it here (src/plugins/telinha/core/server/imagesMain.ts); this hands the page a
 * VideoFrame through window.TelinhaImages and reports back. Without it (older loader, Electron without sharedTexture) the
 * page sees no TelinhaImages, or its `problem`, and the plugin keeps Chromium's own capture.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */
"use strict";

const { contextBridge, ipcRenderer, sharedTexture } = require("electron");

/** The plugin's native imageGot, registered by main.js behind assertDiscordSender like all the others. */
const GOT_CHANNEL = "TelinhaAddon_Telinha_imageGot";
/** Electron gives up on a delivery after 1 s; halfway there it is late enough not to be worth showing. */
const LATE_MS = 500;

if (window.top === window && /^https:\/\/(?:[a-z0-9-]+\.)*discord\.com\//i.test(location.href)) {
    let take = null;

    const receive = async ({ importedSharedTexture: texture }, key, sentAt, image) => {
        let fate = Date.now() - sentAt > LATE_MS ? "late" : "unused";
        let frame = null;
        try {
            if (take && fate !== "late") frame = texture.getVideoFrame();
        } catch { }
        // from here on only the frame (and the page's copies of it) holds the picture. After a freeze of more than 1 s the console
        // shows "Shared texture ... not found": Electron's own, for a delivery it had given up on, and nothing stays held
        texture.release();
        if (frame) {
            try {
                take(frame, image); // the page closes it: closing it here would close hers
                fate = "used";
            } catch {
                frame.close();
            }
        }
        // always, even late: the main process keeps its reference until it hears from us, or Electron would import a dead
        // texture when this page catches up, and that kills its H.265 encoder for good
        ipcRenderer.invoke(GOT_CHANNEL, key, fate).catch(() => { });
    };

    let problem = null;
    try {
        sharedTexture.setSharedTextureReceiver(receive);
    } catch (err) {
        problem = String(err?.message ?? err).slice(0, 200);
    }
    contextBridge.exposeInMainWorld("TelinhaImages", {
        problem,
        receive: callback => {
            take = callback;
        }
    });
}
