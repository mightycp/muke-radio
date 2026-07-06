"""Timeshift sync-loop verification against a controlled local live stream.

Deterministic, network-independent (unlike smoke_test.py, which needs the
real StreamTheWorld endpoints to resolve). Exercises: live hold (no drift),
±0.5s step precision, hard-seek + rate-nudge drift recovery, pause-timeshift.

Prereqs: `python -m http.server 8765` in the repo root and
         `python tools/live_server.py` both running.
"""

import json
import shutil
import subprocess
import sys
import time
import urllib.request

import websocket

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

CHROME = r"C:\Program Files\Google\Chrome\Application\chrome.exe"
PORT = 9334
APP = "http://localhost:8765/"
PROFILE = r"C:\Users\cesar\AppData\Local\Temp\muke-cdp-profile-v11"

# The app shell is served cache-first by its service worker; a reused profile
# would keep testing stale JS forever. Always start clean.
shutil.rmtree(PROFILE, ignore_errors=True)

proc = subprocess.Popen(
    [
        CHROME,
        "--headless=new",
        "--disable-gpu",
        "--mute-audio",
        "--autoplay-policy=no-user-gesture-required",
        f"--remote-debugging-port={PORT}",
        "--remote-allow-origins=*",
        "--user-data-dir=" + PROFILE,
        "about:blank",
    ],
    stdout=subprocess.DEVNULL,
    stderr=subprocess.DEVNULL,
)

try:
    ws_url = None
    for _ in range(40):
        try:
            tabs = json.load(urllib.request.urlopen(f"http://localhost:{PORT}/json"))
            pages = [t for t in tabs if t.get("type") == "page"]
            if pages:
                ws_url = pages[0]["webSocketDebuggerUrl"]
                break
        except Exception:
            pass
        time.sleep(0.25)
    if not ws_url:
        print("FAIL: could not connect to Chrome CDP")
        sys.exit(1)

    ws = websocket.create_connection(ws_url, timeout=30)
    msg_id = 0

    def send(method, params=None):
        global msg_id
        msg_id += 1
        ws.send(json.dumps({"id": msg_id, "method": method, "params": params or {}}))
        while True:
            resp = json.loads(ws.recv())
            if resp.get("id") == msg_id:
                return resp.get("result", {})

    def js(expr):
        r = send(
            "Runtime.evaluate",
            {"expression": expr, "returnByValue": True, "awaitPromise": True},
        )
        if "exceptionDetails" in r:
            raise RuntimeError(r["exceptionDetails"].get("text", "js error"))
        return r.get("result", {}).get("value")

    send("Page.enable")
    send("Runtime.enable")
    send("Page.navigate", {"url": APP})
    time.sleep(2)

    # Seed a station pointing at the local paced live stream, then reload.
    js(
        "localStorage.setItem('muke-radio:v1', JSON.stringify({"
        "stations: [{id: 'local-live', name: 'Local Test', url: 'http://localhost:8899/live.mp3'}],"
        "lastStationId: 'local-live', volume: 1}))"
    )
    send("Page.navigate", {"url": APP})
    time.sleep(2)

    results = []

    def check(name, ok, detail=""):
        results.append(ok)
        suffix = f" ({detail})" if detail else ""
        print(f"{'PASS' if ok else 'FAIL'}: {name}{suffix}")

    # 1. Play the local stream
    js("document.getElementById('play-btn').click()")
    playing = False
    for _ in range(20):
        time.sleep(1)
        if js("document.getElementById('status-text').textContent") == "Playing":
            playing = True
            break
    check("local stream playing", playing)
    mode = js("window.__player.mode")
    check("timeshift mode (MSE path)", mode == "timeshift", f"mode={mode}")

    # 2. Live hold: after 20s the sync loop must be holding delay near 0
    time.sleep(20)
    delay = js("window.__player.delay")
    check("holds LIVE after 20s (no drift)", delay < 1.0, f"delay={delay:.2f}")
    readout = js("document.getElementById('delay-display').textContent")
    check("readout shows LIVE", "LIVE" in readout, readout)

    # 3. ±0.5s precision from LIVE
    for _ in range(3):
        js("document.getElementById('delay-minus').click()")
    target = js("window.__player.targetDelay")
    check("3 × −0.5s → target exactly 1.5", target == 1.5, f"target={target}")
    time.sleep(3)
    delay = js("window.__player.delay")
    check("measured delay ≈ 1.5", 1.1 <= delay <= 1.9, f"delay={delay:.2f}")
    readout = js("document.getElementById('delay-display').textContent")
    check("readout −0:01.5", readout.strip() == "−0:01.5", readout)

    for _ in range(7):
        js("document.getElementById('delay-minus').click()")
    target = js("window.__player.targetDelay")
    check("7 more taps → target exactly 5.0", target == 5.0, f"target={target}")

    for _ in range(10):
        js("document.getElementById('delay-plus').click()")
    target = js("window.__player.targetDelay")
    check("10 × +0.5s → target back to 0", target == 0, f"target={target}")
    time.sleep(3)
    delay = js("window.__player.delay")
    check("back at LIVE", delay < 1.0, f"delay={delay:.2f}")
    plus_disabled = js("document.getElementById('delay-plus').disabled")
    check("+0.5s disabled at target 0", plus_disabled is True, str(plus_disabled))

    # 4. Hard-seek recovery: yank playhead 6s back (simulated stall drift)
    js("window.__player.audio.currentTime -= 6")
    time.sleep(3)
    delay = js("window.__player.delay")
    check("6s drift hard-seeked back to LIVE", delay < 1.0, f"delay={delay:.2f}")

    # 5. Rate-nudge recovery: small 1.5s drift must engage 1.05× catch-up
    js("window.__player.audio.currentTime -= 1.5")
    time.sleep(1.5)
    rate = js("window.__player.audio.playbackRate")
    check("small drift engages 1.05× catch-up", rate == 1.05, f"rate={rate}")
    js("document.getElementById('go-live').click()")
    time.sleep(1)
    rate = js("window.__player.audio.playbackRate")
    check("GO LIVE resets rate to 1.0", rate == 1, f"rate={rate}")

    # 6. Pause-becomes-timeshift: resume adopts the delay, no forced catch-up
    js("document.getElementById('play-btn').click()")
    time.sleep(8)
    status = js("document.getElementById('status-text').textContent")
    check("paused", status == "Paused", status)
    js("document.getElementById('play-btn').click()")
    time.sleep(3)
    target = js("window.__player.targetDelay")
    check("resume adopts ~8s delay as target", 6.5 <= target <= 11, f"target={target:.2f}")
    delay = js("window.__player.delay")
    check("playback stays at adopted delay", abs(delay - target) < 1.0, f"delay={delay:.2f}")
    rate = js("window.__player.audio.playbackRate")
    check("no catch-up after resume", rate == 1, f"rate={rate}")

    # 7. GO LIVE returns from the timeshift
    js("document.getElementById('go-live').click()")
    time.sleep(2)
    delay = js("window.__player.delay")
    check("GO LIVE returns to live edge", delay < 1.0, f"delay={delay:.2f}")

    ws.close()
    print()
    print(f"{sum(results)}/{len(results)} checks passed")
    sys.exit(0 if all(results) else 1)
finally:
    proc.terminate()
