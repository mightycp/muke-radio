---
name: verify
description: Verify Muke Radio changes end-to-end by driving the PWA in headless Chrome against a controlled local live stream.
---

# Verifying Muke Radio

Vanilla-JS PWA, no build step. Surface = the browser UI; audio pipeline = hand-rolled MSE timeshift in `js/player.js` (debug hook: `window.__player`).

## Launch

```
python -m http.server 8765          # repo root — serves the app
python tools/live_server.py         # fake icecast live stream on :8899 (needs tools/test-tone.mp3; ffmpeg one-liner in its docstring)
```

## Drive

- `python tools/sync_test.py` — deterministic, network-independent. Seeds a station pointing at the local paced stream, then checks: live hold (no drift), ±0.5s step precision via `__player.targetDelay`, hard-seek + rate-nudge drift recovery, pause-becomes-timeshift, GO LIVE. **Run this for any player.js change.**
- `python tools/smoke_test.py` — full app flow against the real seeded stations. Only meaningful when StreamTheWorld resolves from this network (see gotchas).
- Screenshots / custom probes: both scripts show the CDP pattern (headless Chrome + `Runtime.evaluate` + `Page.captureScreenshot`); Chrome at `C:\Program Files\Google\Chrome\Application\chrome.exe`.

## Gotchas (learned the hard way)

- **Service worker serves the shell cache-first.** A reused `--user-data-dir` keeps testing STALE JS forever — results won't change no matter what you edit. Both test scripts now `rmtree` their profile dir on start; do the same in any new script.
- **StreamTheWorld geo-flaps.** `livestream-redirect` sometimes 302s to a static "CORTE_INTERNACIONAL" MP3 (no CORS → app falls back → "Stream error") and sometimes to the real HLS playlist — on consecutive requests. Playback failures against real stations are environment noise; trust `sync_test.py` for pipeline verdicts.
- To simulate drift/stalls: `__player.audio.currentTime -= N` (N > 2.5 exercises the hard-seek branch, smaller N the 1.05× rate nudge).
- Delay readout shows LIVE below 0.4s (`LIVE_THRESHOLD_S`); steady-state holds ~0.13s behind target.
