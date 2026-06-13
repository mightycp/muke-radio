# Muke Radio

A dark, synthwave-styled PWA for listening to Argentine online radio with timeshift.
Plain static site — no framework, no build step.

## Features

- **Stations**: seeded with La Red AM 910 and Radio Mitre AM 790; add/edit/delete your own (name + stream URL).
- **Manual play/pause** — never autoplays.
- **Timeshift**: delay the live stream up to 10 minutes with +10s/+30s/+1m buttons or the slider; **GO LIVE** jumps back to the edge. Pausing acts as timeshift too — resume picks up where you left off.
- **localStorage** persistence (stations, last station, volume). No accounts, no cloud.
- Installable on Android (Chrome → menu → *Add to Home screen / Install app*).

## Run locally

```sh
python -m http.server 8765
# open http://localhost:8765
```

## Deploy (GitHub Pages)

All paths are relative, so it works from a subpath as-is:

```sh
git init && git add . && git commit -m "Muke Radio"
gh repo create muke-radio --public --source . --push
# then enable Pages: repo Settings → Pages → deploy from branch main / root
```

HTTPS (which Pages provides) is required for the install prompt on Android.

## How timeshift works

The stream is fetched manually and appended to a Media Source Extensions
`SourceBuffer`, building a seekable timeline of the last ~11 minutes
(~5–10 MB of AAC). The delay controls just move `currentTime` within it.

Two ingest paths:

- **HLS (`.m3u8`)** — the media playlist is polled and each ADTS AAC/MP3
  segment is appended (leading ID3 tags stripped). This is required for
  StreamTheWorld stations (La Red, Mitre): their raw `.aac` endpoints hang up
  on browser user-agents after a 32 KB burst, but their HLS variant of the
  same mount streams fine. Pasted StreamTheWorld `.aac`/`.mp3` URLs are
  rewritten to `.m3u8` automatically.
- **Raw** — one continuous fetch for Icecast/Shoutcast-style MP3/AAC streams.

If a station's stream can't go through MSE (no CORS, unsupported container
such as HLS with `.ts` segments), the app falls back to playing the URL
directly in an `<audio>` element — live only, with a notice that delay is
unavailable for that station.

## Adding stations

Any direct MP3/AAC stream URL or audio-only HLS playlist works. Good sources
for URLs: [radio-browser.info](https://www.radio-browser.info). For the delay
feature the stream host must allow CORS; otherwise the station still plays,
just live-only.

## Dev tools

- `tools/make_icons.py` — regenerates the PWA icons (requires Pillow).
- `tools/smoke_test.py` — end-to-end test that drives headless Chrome over
  the DevTools Protocol against the live La Red stream (requires
  `websocket-client`; start the local server first).
- `tools/probe.py` — dumps the MSE timeline while playing/seeking, for
  debugging the timeshift engine.

When changing any app-shell file, bump `CACHE` in `sw.js` so installed
clients pick up the update.
