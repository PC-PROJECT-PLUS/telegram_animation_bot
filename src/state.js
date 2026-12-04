import fs from 'node:fs';
import path from 'node:path';

const DEFAULT_STATE = {
  monitorInitialized: false,
  notifiedMovieIds: [],
  releaseDayNotifiedIds: [],
  notifyRegion: 'GLOBAL', // 'GLOBAL' | 'IT'
  notifyHour: 9,
  notifyMinute: 0,
  lastDailyRunDate: null,
  collection: [],
  trackedMessages: [],
  sliderSessions: {},
};

const FORTY_EIGHT_HOURS_MS = 48 * 60 * 60 * 1000;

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
        releaseDayNotifiedIds: Array.isArray(parsed.releaseDayNotifiedIds)
          ? parsed.releaseDayNotifiedIds
          : [],
        notifyRegion: parsed.notifyRegion === 'IT' ? 'IT' : 'GLOBAL',
        notifyHour:
          Number.isInteger(parsed.notifyHour) && parsed.notifyHour >= 0 && parsed.notifyHour <= 23
            ? parsed.notifyHour
            : 9,
        notifyMinute:
          Number.isInteger(parsed.notifyMinute) && parsed.notifyMinute >= 0 && parsed.notifyMinute <= 59
            ? parsed.notifyMinute
            : 0,
        lastDailyRunDate:
          typeof parsed.lastDailyRunDate === 'string' ? parsed.lastDailyRunDate : null,
        collection: Array.isArray(parsed.collection) ? parsed.collection : [],
        trackedMessages: Array.isArray(parsed.trackedMessages) ? parsed.trackedMessages : [],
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
    hasReleaseDayNotified(movieId) {
      return state.releaseDayNotifiedIds.includes(Number(movieId));
    },
    markReleaseDayNotified(movieId) {
      const id = Number(movieId);
      if (!state.releaseDayNotifiedIds.includes(id)) {
        state.releaseDayNotifiedIds.push(id);
        if (state.releaseDayNotifiedIds.length > 2000) {
          state.releaseDayNotifiedIds = state.releaseDayNotifiedIds.slice(-1500);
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
    getNotifyTime() {
      return {
        hour: state.notifyHour,
        minute: state.notifyMinute,
      };
    },
    setNotifyTime(hour, minute = 0) {
      state.notifyHour = Math.max(0, Math.min(23, Number(hour)));
      state.notifyMinute = Math.max(0, Math.min(59, Number(minute)));
      save();
      return this.getNotifyTime();
    },
    getLastDailyRunDate() {
      return state.lastDailyRunDate;
    },
    setLastDailyRunDate(dateStr) {
      state.lastDailyRunDate = dateStr || null;
      save();
    },
    // --- COLLEZIONE ---
    getCollection() {
      return state.collection
        .slice()
        .sort((a, b) => (a.releaseDate || '9999-99-99').localeCompare(b.releaseDate || '9999-99-99'));
    },
    isInCollection(movieId) {
      const id = Number(movieId);
      return state.collection.some(item => Number(item.id) === id);
    },
    addToCollection(item) {
      const id = Number(item.id);
      if (state.collection.some(existing => Number(existing.id) === id)) {
        return false;
      }
      state.collection.push({
        id,
        title: item.title || '',
        original_title: item.original_title || '',
        releaseDate: item.releaseDate || '',
        region: item.region || null,
        poster_path: item.poster_path || null,
        backdrop_path: item.backdrop_path || null,
        releaseNotified: Boolean(item.releaseNotified),
        addedAt: Date.now(),
      });
      save();
      return true;
    },
    removeFromCollection(movieId) {
      const id = Number(movieId);
      const before = state.collection.length;
      state.collection = state.collection.filter(item => Number(item.id) !== id);
      if (state.collection.length !== before) {
        save();
        return true;
      }
      return false;
    },
    markCollectionItemNotified(movieId) {
      const id = Number(movieId);
      const found = state.collection.find(item => Number(item.id) === id);
      if (found && !found.releaseNotified) {
        found.releaseNotified = true;
        save();
      }
    },
    // --- TRACCIAMENTO MESSAGGI PER /pulisci ---
    trackMessage(chatId, messageId, ts = Date.now()) {
      if (!chatId || !messageId) return;
      const cid = String(chatId);
      const mid = Number(messageId);
      const cutoff = Date.now() - FORTY_EIGHT_HOURS_MS;
      state.trackedMessages = state.trackedMessages.filter(m => m.ts >= cutoff);
      if (!state.trackedMessages.some(m => m.chatId === cid && m.messageId === mid)) {
        state.trackedMessages.push({ chatId: cid, messageId: mid, ts });
      }
      if (state.trackedMessages.length > 400) {
        state.trackedMessages = state.trackedMessages.slice(-400);
      }
      save();
    },
    getDeletableMessages(chatId) {
      const cid = String(chatId);
      const cutoff = Date.now() - FORTY_EIGHT_HOURS_MS + 60_000;
      return state.trackedMessages
        .filter(m => m.chatId === cid && m.ts >= cutoff)
        .map(m => m.messageId);
    },
    clearTrackedMessages(chatId, deletedIds = null) {
      const cid = String(chatId);
      if (!deletedIds) {
        state.trackedMessages = state.trackedMessages.filter(m => m.chatId !== cid);
      } else {
        const set = new Set(deletedIds);
        state.trackedMessages = state.trackedMessages.filter(
          m => m.chatId !== cid || !set.has(m.messageId),
        );
      }
      save();
    },
    // --- SESSIONI SLIDER ---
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
