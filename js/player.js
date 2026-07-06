// Timeshift radio player.
//
// Primary mode ("timeshift"): stream data is fetched manually and fed into a
// MediaSource SourceBuffer, which gives us a seekable timeline of the last
// ~11 minutes. Delay = distance between the playhead and the live position.
// Pausing keeps the fetch running, so resume naturally becomes timeshift.
//
// Two ingest pipelines feed the SourceBuffer:
//   - HLS (.m3u8): poll the media playlist and append each ADTS AAC / MP3
//     segment. Required for StreamTheWorld stations (La Red, Mitre) — their
//     raw streams hang up on browser user agents after a 32 KB burst.
//   - Raw: one continuous fetch of an Icecast/Shoutcast-style stream.
//
// Fallback mode ("live"): if MSE can't handle the stream or the fetch is
// blocked (no CORS on a user-added station), the URL is played directly
// through the <audio> element. No delay available in this mode.

const MAX_DELAY_S = 600;      // user-facing maximum delay (10 min)
const MAX_BUFFER_S = 660;     // keep a bit more than the max delay buffered
const LIVE_THRESHOLD_S = 0.4; // below this delay the readout shows "LIVE"
const RAW_LIVE_OFFSET_S = 3;  // "live" position for continuous streams

// Live-sync loop: converge playback to the stored target delay. Small errors
// are corrected by nudging playbackRate (inaudible with preservesPitch);
// large ones by a hard seek, but only into buffered data.
const SYNC_INTERVAL_MS = 500;   // sync/UI tick period
const SYNC_DEADBAND_S = 0.15;   // |error| below this → playbackRate 1.0
const SYNC_HARD_SEEK_S = 2.5;   // |error| above this → hard seek to target
const SYNC_RATE_UP = 1.05;      // catch-up rate when behind target
const SYNC_RATE_DOWN = 0.95;    // fall-back rate when ahead of target
const MIN_FORWARD_BUFFER_S = 2; // never speed up with less than this ahead
// (must stay below RAW_LIVE_OFFSET_S or catch-up can never engage at the
// live edge of raw streams, whose forward buffer hovers at the offset)

// StreamTheWorld raw endpoints are browser-hostile; their HLS variant of the
// same mount works, so rewrite pasted .aac/.mp3 URLs transparently.
const STW_RAW =
  /^(https?:\/\/playerservices\.streamtheworld\.com\/api\/livestream-redirect\/)([^?#]+)\.(aac|mp3)([?#].*)?$/i;

function normalizeStreamUrl(url) {
  const m = url.match(STW_RAW);
  return m ? `${m[1]}${m[2]}.m3u8` : url;
}

function mimeForStream(contentType, url) {
  const ct = (contentType || '').toLowerCase();
  if (ct.includes('aac')) return 'audio/aac';
  if (ct.includes('mpeg') || ct.includes('mp3')) return 'audio/mpeg';
  const path = url.split(/[?#]/)[0].toLowerCase();
  if (path.endsWith('.aac')) return 'audio/aac';
  if (path.endsWith('.mp3')) return 'audio/mpeg';
  return null;
}

function isHlsResponse(contentType, url) {
  const ct = (contentType || '').toLowerCase();
  if (ct.includes('mpegurl')) return true;
  return url.split(/[?#]/)[0].toLowerCase().endsWith('.m3u8');
}

/** Strip leading ID3v2 tags (HLS audio segments carry one with a timestamp). */
function stripId3(data) {
  let off = 0;
  while (
    data.length - off >= 10 &&
    data[off] === 0x49 && data[off + 1] === 0x44 && data[off + 2] === 0x33
  ) {
    const size =
      ((data[off + 6] & 0x7f) << 21) |
      ((data[off + 7] & 0x7f) << 14) |
      ((data[off + 8] & 0x7f) << 7) |
      (data[off + 9] & 0x7f);
    const footer = data[off + 5] & 0x10 ? 10 : 0;
    off += 10 + size + footer;
  }
  return off ? data.subarray(off) : data;
}

/**
 * Minimal M3U8 parser. Returns either {variant} (master playlist) or
 * {segments: [{seq, url, duration}], targetDuration}.
 */
function parsePlaylist(text, baseUrl) {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  let mediaSequence = 0;
  let targetDuration = 10;
  let isVariantNext = false;
  let segIndex = 0;
  const segments = [];

  for (const line of lines) {
    if (line.startsWith('#EXT-X-STREAM-INF')) {
      isVariantNext = true;
    } else if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
      mediaSequence = parseInt(line.slice(22), 10) || 0;
    } else if (line.startsWith('#EXT-X-TARGETDURATION:')) {
      targetDuration = parseInt(line.slice(22), 10) || 10;
    } else if (!line.startsWith('#')) {
      const url = new URL(line, baseUrl).href;
      if (isVariantNext) return { variant: url };
      segments.push({ seq: mediaSequence + segIndex, url });
      segIndex += 1;
    }
  }
  return { segments, targetDuration };
}

function sleep(ms, signal) {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    signal.addEventListener(
      'abort',
      () => { clearTimeout(t); resolve(); },
      { once: true }
    );
  });
}

function abortError() {
  return new DOMException('aborted', 'AbortError');
}

export class Player {
  /**
   * @param {{onStatus: (state: string, detail?: string) => void,
   *          onTick: () => void,
   *          onModeChange: (mode: 'timeshift'|'live') => void}} callbacks
   */
  constructor({ onStatus, onTick, onModeChange }) {
    this.onStatus = onStatus;
    this.onTick = onTick;
    this.onModeChange = onModeChange;

    this.audio = new Audio();
    this.audio.preload = 'none';
    this.audio.preservesPitch = true; // rate nudges must not shift pitch

    this.station = null;
    this.mode = 'timeshift';
    this.state = 'idle'; // idle | connecting | playing | paused | buffering | error
    this.liveOffsetS = RAW_LIVE_OFFSET_S;
    this.targetDelayS = 0; // delay the sync loop converges playback toward
    this.pendingLiveSnap = false;
    this.lastError = null;

    this.abortController = null;
    this.mediaSource = null;
    this.sourceBuffer = null;
    this.objectUrl = null;
    this.bytesAppended = 0;
    this.tickTimer = null;
    this.edgeAnchor = null; // {end, t} — newest buffered end + when it arrived

    this.audio.addEventListener('playing', () => {
      if (this.pendingLiveSnap && this.mode === 'timeshift') {
        // First real playback of a session: snap to the live edge so decoder
        // warm-up time doesn't become baked-in delay.
        this.pendingLiveSnap = false;
        this.goLive();
      } else if (this.state === 'paused' && this.mode === 'timeshift') {
        // Resuming from a deliberate pause adopts the accumulated delay as the
        // new target (pause-becomes-timeshift). Stall recovery ('buffering' →
        // 'playing') does not, so the sync loop can claw the drift back.
        this.targetDelayS = Math.min(this.delay, this.maxAvailableDelay);
      }
      this.setState('playing');
    });
    this.audio.addEventListener('pause', () => {
      if (this.state === 'playing' || this.state === 'buffering') this.setState('paused');
    });
    this.audio.addEventListener('waiting', () => {
      if (this.state === 'playing') this.setState('buffering');
    });
    this.audio.addEventListener('timeupdate', () => this.onTick());
    this.audio.addEventListener('error', () => {
      // Direct <audio src> failures land here (MSE failures surface in the pump).
      if (this.mode === 'live' && this.state !== 'idle') {
        this.setState('error', 'Stream error');
      }
    });
  }

  setState(state, detail) {
    this.state = state;
    this.onStatus(state, detail);
    this.onTick();
  }

  get isActive() {
    return this.state !== 'idle' && this.state !== 'error';
  }

  // ----- timeline helpers (timeshift mode) -----

  get buffered() {
    try {
      const b = this.audio.buffered;
      if (b.length === 0) return null;
      return { start: b.start(0), end: b.end(b.length - 1) };
    } catch {
      return null;
    }
  }

  /**
   * Estimated live edge. HLS data arrives in ~10s segment bursts, so the raw
   * buffered end is a sawtooth; extrapolating from the last append keeps the
   * delay readout steady between segments.
   */
  get liveEdge() {
    const b = this.buffered;
    if (!b) return 0;
    if (!this.edgeAnchor) return b.end;
    const elapsed = (performance.now() - this.edgeAnchor.t) / 1000;
    return Math.max(b.end, Math.min(this.edgeAnchor.end + elapsed, b.end + 30));
  }

  /** Seconds behind live, as shown to the user (0 = at the live position). */
  get delay() {
    if (this.mode !== 'timeshift') return 0;
    if (!this.buffered) return 0;
    return Math.max(0, this.liveEdge - this.liveOffsetS - this.audio.currentTime);
  }

  get isLive() {
    return this.mode === 'live' || this.delay < LIVE_THRESHOLD_S;
  }

  /** Largest delay currently reachable (limited by how much is buffered). */
  get maxAvailableDelay() {
    const b = this.buffered;
    if (!b || this.mode !== 'timeshift') return 0;
    return Math.min(MAX_DELAY_S, Math.max(0, this.liveEdge - this.liveOffsetS - b.start));
  }

  /** Seconds behind live the sync loop is holding playback at. */
  get targetDelay() {
    return this.mode === 'timeshift' ? this.targetDelayS : 0;
  }

  setDelay(seconds) {
    if (this.mode !== 'timeshift') return;
    const b = this.buffered;
    if (!b) return;
    this.targetDelayS = Math.min(Math.max(0, seconds), this.maxAvailableDelay);
    // Immediate best-effort seek so the tap feels instant; the sync loop
    // converges whatever the clamp couldn't reach (e.g. near the live edge).
    const target = this.liveEdge - this.liveOffsetS - this.targetDelayS;
    // Never seek outside the actually-buffered range.
    this.audio.currentTime = Math.min(Math.max(b.start + 0.3, target), b.end - 0.1);
    this.audio.playbackRate = 1;
    this.onTick();
  }

  addDelay(seconds) {
    // Step from the stored target, not the moving measured delay — otherwise
    // read-then-set drift makes ±0.5s taps land off-grid or not at all.
    this.setDelay(this.targetDelayS + seconds);
  }

  goLive() {
    this.setDelay(0);
  }

  /** Periodic live-sync: converge playback to targetDelayS. */
  syncTick() {
    if (this.mode !== 'timeshift' || this.state !== 'playing' || this.audio.seeking) return;
    const b = this.buffered;
    if (!b || !this.sourceBuffer) return;

    // Keep the target reachable if trimming shrank the window.
    this.targetDelayS = Math.min(this.targetDelayS, this.maxAvailableDelay);
    const err = this.delay - this.targetDelayS; // >0: too far behind live

    if (err > SYNC_HARD_SEEK_S) {
      const pos = this.liveEdge - this.liveOffsetS - this.targetDelayS;
      if (pos <= b.end - 1) { // only jump if the destination actually has data
        this.audio.playbackRate = 1;
        this.audio.currentTime = Math.max(b.start + 0.3, pos);
        return;
      }
      // Destination not buffered yet (outage recovery) — fall through to nudge.
    }
    if (err > SYNC_DEADBAND_S && b.end - this.audio.currentTime > MIN_FORWARD_BUFFER_S) {
      this.audio.playbackRate = SYNC_RATE_UP;
    } else if (err < -SYNC_DEADBAND_S) {
      this.audio.playbackRate = SYNC_RATE_DOWN;
    } else {
      this.audio.playbackRate = 1;
    }
  }

  // ----- playback control -----

  /** Must be called from a user gesture (no autoplay by design). */
  async play(station) {
    if (this.station && this.station.id === station.id && this.isActive) {
      // Same station: resume from wherever the playhead is (timeshift on resume).
      try {
        await this.audio.play();
      } catch {
        this.setState('error', 'Playback blocked');
      }
      return;
    }
    this.stop();
    this.station = station;
    this.lastError = null;
    this.pendingLiveSnap = true;
    this.setState('connecting');
    this.startTicker();
    try {
      await this.startTimeshift(station);
    } catch (err) {
      this.lastError = err ? `${err.name}: ${err.message}` : 'unknown';
      if (err && err.name === 'AbortError') return;
      if (this.bytesAppended === 0) {
        // Never got data through fetch/MSE — likely CORS or unsupported codec.
        this.startLiveFallback(station);
      } else {
        this.setState('error', 'Connection lost');
      }
    }
  }

  pause() {
    // Audio stops; in timeshift mode the fetch keeps buffering behind the scenes.
    this.audio.pause();
  }

  stop() {
    if (this.abortController) {
      this.abortController.abort();
      this.abortController = null;
    }
    this.stopTicker();
    this.audio.pause();
    if (this.objectUrl) {
      URL.revokeObjectURL(this.objectUrl);
      this.objectUrl = null;
    }
    this.audio.removeAttribute('src');
    this.audio.load();
    this.mediaSource = null;
    this.sourceBuffer = null;
    this.bytesAppended = 0;
    this.edgeAnchor = null;
    this.mode = 'timeshift';
    this.liveOffsetS = RAW_LIVE_OFFSET_S;
    this.targetDelayS = 0;
    this.pendingLiveSnap = false;
    this.audio.playbackRate = 1;
    this.state = 'idle';
  }

  retry() {
    if (!this.station) return;
    const station = this.station;
    this.stop();
    this.play(station);
  }

  setVolume(v) {
    this.audio.volume = v;
  }

  // ----- timeshift pipeline -----

  async startTimeshift(station) {
    if (!('MediaSource' in window)) throw new Error('no-mse');

    this.abortController = new AbortController();
    const { signal } = this.abortController;

    this.mediaSource = new MediaSource();
    this.objectUrl = URL.createObjectURL(this.mediaSource);
    this.audio.src = this.objectUrl;

    // Start playback immediately while still inside the user gesture; the
    // element simply waits until the first chunks are appended.
    this.audio.play().catch(() => {});

    await new Promise((resolve, reject) => {
      this.mediaSource.addEventListener('sourceopen', resolve, { once: true });
      signal.addEventListener('abort', () => reject(abortError()), { once: true });
    });

    const url = normalizeStreamUrl(station.url);
    const resp = await fetch(url, { signal, cache: 'no-store' });
    if (!resp.ok) throw new Error(`http-${resp.status}`);

    const respUrl = resp.url || url;
    if (isHlsResponse(resp.headers.get('content-type'), respUrl)) {
      await this.pumpHls(resp, respUrl, signal);
    } else {
      await this.pumpRaw(resp, respUrl, signal);
    }
  }

  openSourceBuffer(mime) {
    if (!mime || !MediaSource.isTypeSupported(mime)) throw new Error('unsupported-type');
    this.sourceBuffer = this.mediaSource.addSourceBuffer(mime);
    this.sourceBuffer.mode = 'sequence';
    this.mode = 'timeshift';
    this.onModeChange('timeshift');
  }

  /** Continuous Icecast/Shoutcast-style stream. */
  async pumpRaw(resp, url, signal) {
    if (!resp.body) throw new Error('no-body');
    this.openSourceBuffer(mimeForStream(resp.headers.get('content-type'), url));
    this.liveOffsetS = RAW_LIVE_OFFSET_S;

    const reader = resp.body.getReader();
    let firstChunk = true;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) throw new Error('stream-ended');
      if (signal.aborted) throw abortError();
      await this.appendChunk(value, signal);
      if (firstChunk && this.buffered) {
        // Servers burst a few seconds on connect; start at the live position
        // instead of the start of the burst (same as the HLS first batch).
        this.goLive();
        firstChunk = false;
      }
    }
  }

  /** HLS: poll the media playlist, append new segments as they appear. */
  async pumpHls(masterResp, masterUrl, signal) {
    let playlist = await this.resolveMediaPlaylist(masterResp, masterUrl, signal);
    let lastSeq = -1;
    let firstBatch = true;

    for (;;) {
      if (signal.aborted) throw abortError();

      const fresh = playlist.segments.filter((s) => s.seq > lastSeq);
      for (const seg of fresh) {
        const segResp = await fetch(seg.url, { signal, cache: 'no-store' });
        if (!segResp.ok) throw new Error(`segment-http-${segResp.status}`);
        const data = stripId3(new Uint8Array(await segResp.arrayBuffer()));
        if (!this.sourceBuffer) {
          this.openSourceBuffer(
            mimeForStream(segResp.headers.get('content-type'), seg.url)
          );
          // Live position sits ~1.5 target durations behind the newest segment
          // so playback doesn't stall while waiting for the next one.
          this.liveOffsetS = Math.max(RAW_LIVE_OFFSET_S, playlist.targetDuration * 1.5);
        }
        await this.appendChunk(data, signal);
        lastSeq = seg.seq;
      }

      if (firstBatch && lastSeq >= 0) {
        // The first playlist usually carries a backlog of segments; jump the
        // playhead to the live position instead of playing from the oldest.
        this.goLive();
        firstBatch = false;
      }

      await sleep((playlist.targetDuration * 1000) / 2, signal);
      if (signal.aborted) throw abortError();

      try {
        const resp = await fetch(playlist.url, { signal, cache: 'no-store' });
        if (!resp.ok) throw new Error(`playlist-http-${resp.status}`);
        const parsed = parsePlaylist(await resp.text(), resp.url || playlist.url);
        if (parsed.segments) {
          playlist = { ...parsed, url: playlist.url };
          continue;
        }
        throw new Error('playlist-changed');
      } catch (err) {
        if (signal.aborted || (err && err.name === 'AbortError')) throw abortError();
        // Session playlists expire — re-resolve from the master URL and skip
        // the backlog so we only append segments newer than what we have.
        playlist = await this.resolveMediaPlaylist(null, masterUrl, signal);
        if (playlist.segments.length > 1) {
          playlist.segments = playlist.segments.slice(-1);
        }
        lastSeq = -1;
      }
    }
  }

  async resolveMediaPlaylist(initialResp, url, signal) {
    let resp = initialResp;
    let currentUrl = url;
    for (let depth = 0; depth < 4; depth++) {
      if (!resp) {
        resp = await fetch(currentUrl, { signal, cache: 'no-store' });
        if (!resp.ok) throw new Error(`playlist-http-${resp.status}`);
      }
      currentUrl = resp.url || currentUrl;
      const parsed = parsePlaylist(await resp.text(), currentUrl);
      if (parsed.variant) {
        currentUrl = parsed.variant;
        resp = null;
        continue;
      }
      if (!parsed.segments || parsed.segments.length === 0) {
        throw new Error('empty-playlist');
      }
      return { ...parsed, url: currentUrl };
    }
    throw new Error('playlist-too-deep');
  }

  // ----- SourceBuffer plumbing -----

  awaitSourceBufferIdle(signal) {
    if (!this.sourceBuffer || !this.sourceBuffer.updating) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const sb = this.sourceBuffer;
      const cleanup = () => {
        sb.removeEventListener('updateend', onDone);
        sb.removeEventListener('error', onErr);
        signal.removeEventListener('abort', onDone);
      };
      const onDone = () => { cleanup(); resolve(); };
      const onErr = () => { cleanup(); reject(new Error('sourcebuffer-error')); };
      sb.addEventListener('updateend', onDone);
      sb.addEventListener('error', onErr);
      signal.addEventListener('abort', onDone);
    });
  }

  async appendChunk(chunk, signal) {
    await this.awaitSourceBufferIdle(signal);
    if (signal.aborted || !this.sourceBuffer) return;
    try {
      this.sourceBuffer.appendBuffer(chunk);
    } catch (err) {
      if (err.name === 'QuotaExceededError') {
        await this.trimBuffer(signal, /*aggressive*/ true);
        await this.awaitSourceBufferIdle(signal);
        if (signal.aborted || !this.sourceBuffer) return;
        this.sourceBuffer.appendBuffer(chunk);
      } else {
        throw err;
      }
    }
    this.bytesAppended += chunk.byteLength;
    await this.awaitSourceBufferIdle(signal);
    const b = this.buffered;
    if (b) {
      // Only ratchet the anchor forward when the buffer end overtakes the
      // wall-clock extrapolation. Re-anchoring on every append would make the
      // edge (and the delay readout) inherit segment-arrival jitter of ±half
      // a segment, which is very visible at 0.5s delay granularity.
      // Exception: if the extrapolation ran more than liveOffsetS ahead of the
      // real data (network outage; sequence mode compresses the gap), snap the
      // anchor back down — otherwise liveEdge stays inflated forever.
      const now = performance.now();
      const extrapolated = this.edgeAnchor
        ? this.edgeAnchor.end + (now - this.edgeAnchor.t) / 1000
        : 0;
      if (b.end > extrapolated || extrapolated - b.end > this.liveOffsetS) {
        this.edgeAnchor = { end: b.end, t: now };
      }
    }
    await this.trimBuffer(signal, false);
  }

  /** Drop buffered audio older than the rolling window. */
  async trimBuffer(signal, aggressive) {
    const sb = this.sourceBuffer;
    const b = this.buffered;
    if (!sb || !b) return;
    const windowS = aggressive ? MAX_BUFFER_S / 2 : MAX_BUFFER_S;
    const trimTo = b.end - windowS;
    if (trimTo <= b.start + 5) return; // trim in >5s steps, not every chunk
    await this.awaitSourceBufferIdle(signal);
    if (signal.aborted || !this.sourceBuffer) return;
    // If a long pause pushed the playhead behind the window, drag it forward
    // first so we never remove the region being played.
    if (this.audio.currentTime < trimTo) {
      this.audio.currentTime = trimTo + 0.5;
    }
    sb.remove(b.start, trimTo);
    await this.awaitSourceBufferIdle(signal);
  }

  // ----- live-only fallback -----

  startLiveFallback(station) {
    if (this.abortController) {
      this.abortController.abort();
      this.abortController = null;
    }
    if (this.objectUrl) {
      URL.revokeObjectURL(this.objectUrl);
      this.objectUrl = null;
    }
    this.mediaSource = null;
    this.sourceBuffer = null;
    this.audio.playbackRate = 1;
    this.mode = 'live';
    this.onModeChange('live');
    this.setState('connecting');
    this.audio.src = station.url;
    this.audio.play().catch(() => {
      this.setState('error', 'Stream error');
    });
  }

  // ----- sync loop + UI tick (also runs while paused: edge keeps growing) -----

  startTicker() {
    this.stopTicker();
    this.tickTimer = setInterval(() => {
      this.syncTick();
      this.onTick();
    }, SYNC_INTERVAL_MS);
  }

  stopTicker() {
    if (this.tickTimer) {
      clearInterval(this.tickTimer);
      this.tickTimer = null;
    }
  }
}

export { MAX_DELAY_S, LIVE_THRESHOLD_S };
