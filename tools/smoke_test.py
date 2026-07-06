"""End-to-end smoke test for the Muke Radio timeshift player.

Drives headless Chrome over the DevTools Protocol: loads the app, presses
play, lets the live stream buffer, steps the delay back, and returns to live.

Usage: start `python -m http.server 8765` in the repo root, then
       python tools/smoke_test.py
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
PORT = 9333
APP = "http://localhost:8765/"
PROFILE = r"C:\Users\cesar\AppData\Local\Temp\muke-cdp-profile"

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
    time.sleep(2.5)

    results = []

    def check(name, ok, detail=""):
        results.append(ok)
        suffix = f" ({detail})" if detail else ""
        print(f"{'PASS' if ok else 'FAIL'}: {name}{suffix}")

    # 1. App booted, stations seeded in the dropdown, nothing auto-playing
    n_stations = js("document.querySelectorAll('#station-select option').length")
    check("two seeded stations in dropdown", n_stations == 2, f"got {n_stations}")
    status = js("document.getElementById('status-text').textContent")
    check("no autoplay (status is Ready)", status == "Ready", f"got '{status}'")

    # 1b. Dropdown selection switches the station (while idle)
    js("{ const s = document.getElementById('station-select');"
       "s.selectedIndex = 1; s.dispatchEvent(new Event('change')); }")
    name = js("document.getElementById('now-playing-name').textContent")
    second = js("document.querySelectorAll('#station-select option')[1].textContent")
    check("dropdown switch updates now-playing", name == second, f"name='{name}'")
    stored_id = js("JSON.parse(localStorage.getItem('muke-radio:v1')).lastStationId")
    sel_id = js("document.getElementById('station-select').value")
    check("dropdown switch persisted", stored_id == sel_id, f"stored={stored_id}")
    # Switch back to the first station for the playback tests.
    js("{ const s = document.getElementById('station-select');"
       "s.selectedIndex = 0; s.dispatchEvent(new Event('change')); }")

    # 2. Press play, wait for live audio
    js("document.getElementById('play-btn').click()")
    playing = False
    for _ in range(30):
        time.sleep(1)
        status = js("document.getElementById('status-text').textContent")
        if status == "Playing":
            playing = True
            break
    check("stream playing after play tap", playing, f"status '{status}'")

    # 3. Let it buffer ~20s so there is room to step the delay back
    time.sleep(20)
    delay_text = js("document.getElementById('delay-display').textContent")
    check("delay readout shows LIVE while at edge", "LIVE" in delay_text, delay_text)

    # 4. Step back 30s and confirm the readout shows a delay
    js("document.querySelector('.btn-delay[data-delay=\"30\"]').click()")
    time.sleep(2)
    delay_text = js("document.getElementById('delay-display').textContent")
    check("delay readout after 30s chip", delay_text.strip().startswith("−0:2") or delay_text.strip().startswith("−0:3"), delay_text)
    # Slider is inverted: right edge (600) is live, so 30s delay sits near 570.
    slider_val = js("Number(document.getElementById('delay-slider').value)")
    check("slider tracks delay", 565 <= slider_val <= 585, f"slider={slider_val}")

    status = js("document.getElementById('status-text').textContent")
    check("still playing while delayed", status == "Playing", status)

    # 5. Go live
    js("document.getElementById('go-live').click()")
    time.sleep(2)
    delay_text = js("document.getElementById('delay-display').textContent")
    check("go live returns to LIVE", "LIVE" in delay_text, delay_text)

    # 5b. ±0.5s precision: each tap must step the target by exactly 0.5,
    # including the first tap from LIVE (previously dead near the edge).
    for _ in range(3):
        js("document.getElementById('delay-minus').click()")
    target = js("window.__player.targetDelay")
    check("three −0.5s taps → target 1.5", target == 1.5, f"target={target}")
    time.sleep(2)
    delay = js("window.__player.delay")
    check("measured delay converges on 1.5", 1.0 <= delay <= 2.0, f"delay={delay:.2f}")
    for _ in range(3):
        js("document.getElementById('delay-plus').click()")
    target = js("window.__player.targetDelay")
    check("three +0.5s taps → back to target 0", target == 0, f"target={target}")
    time.sleep(1)
    plus_disabled = js("document.getElementById('delay-plus').disabled")
    check("+0.5s disabled at target 0", plus_disabled is True, str(plus_disabled))

    # 5c. Drift resync: yank the playhead 6s back (simulates a stall) and
    # confirm the sync loop pulls playback back to the live target.
    js("window.__player.audio.currentTime -= 6")
    time.sleep(4)
    delay = js("window.__player.delay")
    check("sync loop recovers 6s drift", delay < 1.0, f"delay={delay:.2f}")
    rate = js("window.__player.audio.playbackRate")
    check("playbackRate settles at 1.0", rate == 1, f"rate={rate}")

    # 6. Pause keeps state, resume works (pause = timeshift). Pause must exceed
    # the LIVE display threshold (0.4s) for the delayed readout to register.
    js("document.getElementById('play-btn').click()")
    time.sleep(15)
    status = js("document.getElementById('status-text').textContent")
    check("paused state", status == "Paused", status)
    js("document.getElementById('play-btn').click()")
    time.sleep(3)
    status = js("document.getElementById('status-text').textContent")
    delay_text = js("document.getElementById('delay-display').textContent")
    check("resume after pause is delayed (timeshift)", status == "Playing" and "LIVE" not in delay_text,
          f"status={status} delay={delay_text}")

    # 7. localStorage persistence
    js("document.getElementById('volume-slider').value = '0.5';"
       "document.getElementById('volume-slider').dispatchEvent(new Event('input'))")
    stored = js("JSON.parse(localStorage.getItem('muke-radio:v1')).volume")
    check("volume persisted to localStorage", abs(stored - 0.5) < 0.01, f"stored={stored}")

    # 8. Service worker registered
    sw = js("navigator.serviceWorker.getRegistration().then(r => !!r)")
    check("service worker registered", sw is True, str(sw))

    ws.close()
    print()
    print(f"{sum(results)}/{len(results)} checks passed")
    sys.exit(0 if all(results) else 1)
finally:
    proc.terminate()
