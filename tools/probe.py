"""Diagnostic probe: dump the MSE timeline while playing and seeking."""

import json
import subprocess
import sys
import time
import urllib.request

import websocket

CHROME = r"C:\Program Files\Google\Chrome\Application\chrome.exe"
PORT = 9334
APP = "http://localhost:8765/"

proc = subprocess.Popen(
    [CHROME, "--headless=new", "--disable-gpu", "--mute-audio",
     "--autoplay-policy=no-user-gesture-required",
     f"--remote-debugging-port={PORT}", "--remote-allow-origins=*",
     "--user-data-dir=" + r"C:\Users\cesar\AppData\Local\Temp\muke-cdp-probe",
     "about:blank"],
    stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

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

    ws = websocket.create_connection(ws_url, timeout=30)
    mid = 0

    def send(method, params=None):
        global mid
        mid += 1
        ws.send(json.dumps({"id": mid, "method": method, "params": params or {}}))
        while True:
            r = json.loads(ws.recv())
            if r.get("id") == mid:
                return r.get("result", {})

    def js(expr):
        r = send("Runtime.evaluate",
                 {"expression": expr, "returnByValue": True, "awaitPromise": True})
        if "exceptionDetails" in r:
            return f"JS-ERROR: {r['exceptionDetails']}"
        return r.get("result", {}).get("value")

    DUMP = (
        "(() => { const p = window.__player, a = p.audio;"
        "const ranges = [];"
        "for (let i = 0; i < a.buffered.length; i++)"
        "  ranges.push([a.buffered.start(i).toFixed(2), a.buffered.end(i).toFixed(2)]);"
        "return {state: p.state, mode: p.mode, err: p.lastError, cur: a.currentTime.toFixed(2),"
        "ranges, delay: p.delay.toFixed(2), maxAvail: p.maxAvailableDelay.toFixed(2),"
        "readyState: a.readyState, paused: a.paused}; })()"
    )

    send("Page.enable")
    send("Page.navigate", {"url": APP})
    time.sleep(2.5)
    js("document.getElementById('play-btn').click()")
    for i in range(6):
        time.sleep(5)
        print(f"t+{(i+1)*5}s:", js(DUMP))

    print("-- addDelay(30) --")
    js("window.__player.addDelay(30)")
    for i in range(4):
        time.sleep(2)
        print(f"after +{(i+1)*2}s:", js(DUMP))

    print("-- goLive() --")
    js("window.__player.goLive()")
    time.sleep(2)
    print("after goLive:", js(DUMP))
    ws.close()
finally:
    proc.terminate()
