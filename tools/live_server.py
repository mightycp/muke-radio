"""Fake icecast-style live MP3 stream for testing Muke Radio's timeshift.

Loops tools/test-tone.mp3 forever, paced at the real bitrate (128 kbps =
16000 B/s) with a ~4s burst on connect, CORS-enabled.
Endpoint: http://localhost:8899/live.mp3

Generate the tone once (raw CBR MP3, no Xing/ID3 so frames loop cleanly):
  ffmpeg -y -f lavfi -i "sine=frequency=440:sample_rate=44100" -t 120 \
    -b:a 128k -codec:a libmp3lame -write_xing 0 -id3v2_version 0 tools/test-tone.mp3
"""

import http.server
import os
import time

HERE = os.path.dirname(os.path.abspath(__file__))
DATA = open(os.path.join(HERE, "test-tone.mp3"), "rb").read()
BYTES_PER_SEC = 16000
BURST = BYTES_PER_SEC * 4
CHUNK = 4000  # 0.25s of audio


class Handler(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *args):
        pass

    def do_GET(self):
        if self.path != "/live.mp3":
            self.send_response(404)
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        self.send_response(200)
        self.send_header("Content-Type", "audio/mpeg")
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        pos = 0

        def read(n):
            nonlocal pos
            out = b""
            while n > 0:
                take = min(n, len(DATA) - pos)
                out += DATA[pos : pos + take]
                pos = (pos + take) % len(DATA)
                n -= take
            return out

        try:
            self.wfile.write(read(BURST))
            self.wfile.flush()
            next_at = time.monotonic()
            while True:
                next_at += CHUNK / BYTES_PER_SEC
                delay = next_at - time.monotonic()
                if delay > 0:
                    time.sleep(delay)
                self.wfile.write(read(CHUNK))
                self.wfile.flush()
        except (ConnectionError, BrokenPipeError, OSError):
            pass


if __name__ == "__main__":
    server = http.server.ThreadingHTTPServer(("127.0.0.1", 8899), Handler)
    print("live stream on http://localhost:8899/live.mp3")
    server.serve_forever()
