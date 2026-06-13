// localStorage persistence for Muke Radio. No auth, no cloud — one JSON blob.

const KEY = 'muke-radio:v1';

const DEFAULT_STATIONS = [
  {
    id: 'la-red',
    name: 'La Red AM 910',
    url: 'https://playerservices.streamtheworld.com/api/livestream-redirect/LA_RED_AM910AAC.m3u8',
  },
  {
    id: 'radio-mitre',
    name: 'Radio Mitre AM 790',
    url: 'https://playerservices.streamtheworld.com/api/livestream-redirect/AM790_56AAC.m3u8',
  },
];

function defaults() {
  return {
    stations: DEFAULT_STATIONS.map((s) => ({ ...s })),
    lastStationId: DEFAULT_STATIONS[0].id,
    volume: 1,
  };
}

export function loadState() {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return defaults();
    const state = JSON.parse(raw);
    if (!Array.isArray(state.stations) || state.stations.length === 0) {
      state.stations = defaults().stations;
    }
    if (typeof state.volume !== 'number' || state.volume < 0 || state.volume > 1) {
      state.volume = 1;
    }
    return state;
  } catch {
    return defaults();
  }
}

export function saveState(state) {
  try {
    localStorage.setItem(KEY, JSON.stringify(state));
  } catch {
    // Storage full or unavailable (private mode) — the app still works, just won't persist.
  }
}

export function newStationId() {
  return `st-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}
