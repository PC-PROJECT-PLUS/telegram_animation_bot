import fs from 'node:fs';
import path from 'node:path';

const DEFAULT_STATE = {
  monitorInitialized: false,
  notifiedMovieIds: [],
  notifyRegion: 'GLOBAL', // 'GLOBAL' | 'IT'
  sliderSessions: {},
};

export function createStateStore(filePath = path.resolve(process.cwd(), 'data', 'state.json')) {
  let state = structuredClone(DEFAULT_STATE);

  function load() {
    try {
      if (!fs.existsSync(filePath)) return;
      const raw = fs.readFileSync(filePath, 'utf8');
      const parsed = JSON.parse(raw);
      state = {
        monitorInitialized: Boolean(parsed.monitorInitialized),
        notifiedMovieIds: Array.isArray(parsed.notifiedMovieIds) ? parsed.notifiedMovieIds : [],
        notifyRegion: parsed.notifyRegion === 'IT' ? 'IT' : 'GLOBAL',
        sliderSessions:
          parsed.sliderSessions && typeof parsed.sliderSessions === 'object'
            ? parsed.sliderSessions
            : {},
      };
    } catch (err) {
      console.error('Impossibile leggere lo stato salvato, uso stato vuoto:', err.message);
      state = structuredClone(DEFAULT_STATE);
    }
  }

  function save() {
    const dir = path.dirname(filePath);
    fs.mkdirSync(dir, { recursive: true });
    const tmpPath = `${filePath}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(state, null, 2), 'utf8');
    fs.renameSync(tmpPath, filePath);
  }

  load();

  return {
    isMonitorInitialized() {
      return state.monitorInitialized;
    },
    markMonitorInitialized(movieIds = []) {
      state.monitorInitialized = true;
      for (const rawId of movieIds) {
        const id = Number(rawId);
        if (!state.notifiedMovieIds.includes(id)) {
          state.notifiedMovieIds.push(id);
        }
      }
      if (state.notifiedMovieIds.length > 2000) {
        state.notifiedMovieIds = state.notifiedMovieIds.slice(-1500);
      }
      save();
    },
    hasNotified(movieId) {
      return state.notifiedMovieIds.includes(Number(movieId));
    },
    markNotified(movieId) {
      const id = Number(movieId);
      if (!state.notifiedMovieIds.includes(id)) {
        state.notifiedMovieIds.push(id);
        if (state.notifiedMovieIds.length > 2000) {
          state.notifiedMovieIds = state.notifiedMovieIds.slice(-1500);
        }
        save();
      }
    },
    getNotifyRegion() {
      return state.notifyRegion;
    },
    setNotifyRegion(region) {
      state.notifyRegion = region === 'IT' ? 'IT' : 'GLOBAL';
      save();
      return state.notifyRegion;
    },
    saveSliderSession(sessionId, sessionData) {
      state.sliderSessions[sessionId] = {
        ...sessionData,
        createdAt: Date.now(),
      };
      const entries = Object.entries(state.sliderSessions)
        .sort((a, b) => (b[1].createdAt || 0) - (a[1].createdAt || 0))
        .slice(0, 25);
      state.sliderSessions = Object.fromEntries(entries);
      save();
    },
    getSliderSession(sessionId) {
      return state.sliderSessions[sessionId] || null;
    },
  };
}
