import { loadState, saveState, newStationId } from './storage.js';
import { Player, MAX_DELAY_S } from './player.js';
import { createStationUI } from './stations.js';

const $ = (id) => document.getElementById(id);

const playBtn = $('play-btn');
const iconPlay = playBtn.querySelector('.icon-play');
const iconPause = playBtn.querySelector('.icon-pause');
const nowPlayingName = $('now-playing-name');
const statusLine = $('status-line');
const statusText = $('status-text');
const retryBtn = $('retry-btn');
const delayDisplay = $('delay-display');
const delaySlider = $('delay-slider');
const delayNote = $('delay-note');
const goLiveBtn = $('go-live');
const delayMinusBtn = $('delay-minus');
const delayPlusBtn = $('delay-plus');
const presetBtns = document.querySelectorAll('.btn-delay[data-delay]');
const volumeSlider = $('volume-slider');

const state = loadState();

function currentStation() {
  return (
    state.stations.find((s) => s.id === state.lastStationId) || state.stations[0]
  );
}

// ----- player -----

let sliderDragging = false;

const player = new Player({
  onStatus: updateStatus,
  onTick: updateDelayUI,
  onModeChange: updateModeUI,
});
window.__player = player; // debugging hook
player.setVolume(state.volume);

function updateStatus(playerState, detail) {
  const labels = {
    idle: 'Ready',
    connecting: 'Connecting…',
    playing: 'Playing',
    paused: 'Paused',
    buffering: 'Buffering…',
    error: detail || 'Error',
  };
  statusText.textContent = labels[playerState] || playerState;
  statusLine.classList.toggle('error', playerState === 'error');
  retryBtn.classList.toggle('hidden', playerState !== 'error');

  const playing = playerState === 'playing' || playerState === 'buffering' || playerState === 'connecting';
  document.body.classList.toggle('is-playing', playerState === 'playing');
  iconPlay.classList.toggle('hidden', playing);
  iconPause.classList.toggle('hidden', !playing);
  playBtn.setAttribute('aria-label', playing ? 'Pause' : 'Play');

  if ('mediaSession' in navigator) {
    navigator.mediaSession.playbackState =
      playerState === 'playing' || playerState === 'buffering' ? 'playing'
      : playerState === 'paused' ? 'paused'
      : 'none';
  }
}

function formatDelay(seconds) {
  const s = Math.round(seconds * 2) / 2;
  const m = Math.floor(s / 60);
  const r = s % 60;
  const whole = Math.floor(r);
  const frac = r % 1 ? '.5' : '';
  return `−${m}:${String(whole).padStart(2, '0')}${frac}`;
}

function updateDelayUI() {
  const active = player.isActive && player.mode === 'timeshift';
  const delay = player.delay;

  if (player.isLive || !active) {
    delayDisplay.innerHTML = '<span class="live-dot"></span> LIVE';
    delayDisplay.classList.add('is-live');
  } else {
    delayDisplay.textContent = formatDelay(delay);
    delayDisplay.classList.remove('is-live');
  }

  if (!sliderDragging) {
    // Slider is inverted: right edge (MAX_DELAY_S) is live, left edge is max delay.
    delaySlider.value = String(MAX_DELAY_S - delay);
  }

  const controlsEnabled = active;
  const maxDelay = Math.min(MAX_DELAY_S, player.maxAvailableDelay);
  delaySlider.disabled = !controlsEnabled;
  // Gate the step buttons on the stored target, not the measured delay — the
  // measurement wobbles with segment arrival and would flicker the buttons.
  // GO LIVE stays enabled while drifted so it doubles as a manual resync.
  goLiveBtn.disabled = !controlsEnabled || (player.targetDelay === 0 && player.isLive);
  delayMinusBtn.disabled = !controlsEnabled || player.targetDelay > maxDelay - 0.5;
  delayPlusBtn.disabled = !controlsEnabled || player.targetDelay <= 0;
  for (const btn of presetBtns) {
    btn.disabled = !controlsEnabled || Number(btn.dataset.delay) > maxDelay;
  }
}

function updateModeUI(mode) {
  delayNote.classList.toggle('hidden', mode !== 'live');
}

// ----- station list -----

const stationUI = createStationUI({
  selectEl: $('station-select'),
  editBtn: $('edit-station-btn'),
  deleteBtn: $('delete-station-btn'),
  dialogEl: $('station-dialog'),
  addBtn: $('add-station-btn'),
  getState: () => state,
  onSelect: selectStation,
  onChange: applyStationChange,
});

function selectStation(station) {
  const wasPlaying = player.state === 'playing' || player.state === 'buffering' || player.state === 'connecting';
  const changed = state.lastStationId !== station.id;
  state.lastStationId = station.id;
  saveState(state);
  stationUI.render();
  nowPlayingName.textContent = station.name;
  if (changed && player.isActive) {
    if (wasPlaying) {
      startPlayback(station); // deliberate user tap — keep listening on the new station
    } else {
      player.stop();
      updateStatus('idle');
      updateDelayUI();
    }
  }
}

function applyStationChange(change) {
  if (change.type === 'add') {
    state.stations.push({ id: newStationId(), name: change.name, url: change.url });
  } else if (change.type === 'edit') {
    const st = state.stations.find((s) => s.id === change.id);
    if (st) {
      const urlChanged = st.url !== change.url;
      st.name = change.name;
      st.url = change.url;
      if (st.id === state.lastStationId) {
        nowPlayingName.textContent = st.name;
        if (urlChanged && player.isActive) {
          player.stop();
          updateStatus('idle');
          updateDelayUI();
        }
      }
    }
  } else if (change.type === 'delete') {
    state.stations = state.stations.filter((s) => s.id !== change.id);
    if (state.lastStationId === change.id) {
      if (player.isActive) {
        player.stop();
        updateStatus('idle');
        updateDelayUI();
      }
      state.lastStationId = state.stations[0].id;
      nowPlayingName.textContent = currentStation().name;
    }
  }
  saveState(state);
}

// ----- playback + media session -----

function startPlayback(station) {
  player.play(station);
  if ('mediaSession' in navigator) {
    navigator.mediaSession.metadata = new MediaMetadata({
      title: station.name,
      artist: 'Muke Radio',
      artwork: [
        { src: './icons/icon-192.png', sizes: '192x192', type: 'image/png' },
        { src: './icons/icon-512.png', sizes: '512x512', type: 'image/png' },
      ],
    });
  }
}

playBtn.addEventListener('click', () => {
  const station = currentStation();
  if (!station) return;
  if (player.state === 'playing' || player.state === 'buffering' || player.state === 'connecting') {
    player.pause();
  } else {
    startPlayback(station);
  }
});

retryBtn.addEventListener('click', () => player.retry());

if ('mediaSession' in navigator) {
  navigator.mediaSession.setActionHandler('play', () => {
    const station = currentStation();
    if (station) startPlayback(station);
  });
  navigator.mediaSession.setActionHandler('pause', () => player.pause());
}

// ----- delay controls -----

for (const btn of presetBtns) {
  btn.addEventListener('click', () => player.setDelay(Number(btn.dataset.delay)));
}
delayMinusBtn.addEventListener('click', () => player.addDelay(0.5));
delayPlusBtn.addEventListener('click', () => player.addDelay(-0.5));
goLiveBtn.addEventListener('click', () => player.goLive());

delaySlider.addEventListener('pointerdown', () => { sliderDragging = true; });
delaySlider.addEventListener('pointerup', () => { sliderDragging = false; });
delaySlider.addEventListener('pointercancel', () => { sliderDragging = false; });
delaySlider.addEventListener('input', () => {
  player.setDelay(MAX_DELAY_S - Number(delaySlider.value));
});

// ----- volume -----

volumeSlider.value = String(state.volume);
volumeSlider.addEventListener('input', () => {
  const v = Number(volumeSlider.value);
  player.setVolume(v);
  state.volume = v;
  saveState(state);
});

// ----- init -----

stationUI.render();
nowPlayingName.textContent = currentStation().name;
playBtn.disabled = false;
updateStatus('idle');
updateDelayUI();

if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  });
}
