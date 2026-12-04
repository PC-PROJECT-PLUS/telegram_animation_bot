import crypto from 'node:crypto';
import fs from 'node:fs';
import express from 'express';
import {
  POPULAR_COUNTRIES,
  formatCountryCodes,
  formatCountryList,
  resolveCountry,
} from './src/countries.js';
import {
  addDaysIso,
  buildDetailCaption,
  buildNotificationCaption,
  buildSlideCaption,
  escapeHtml,
  formatNotificationTime,
  getDisplayTitle,
  getTodayIso,
  getZonedDateTimeParts,
  parseNotificationTime,
} from './src/format.js';
import { createStateStore } from './src/state.js';
import {
  createTmdbClient,
  extractDirectors,
  extractRegionalReleaseDate,
  extractReleaseInfo,
  extractReleasedCountries,
  extractStudios,
  extractTrailerUrl,
  getBestImageUrl,
  translateStatus,
} from './src/tmdb.js';

if (!process.env.TMDB_API_KEY && fs.existsSync('.env')) {
  process.loadEnvFile?.('.env');
}

const PORT = process.env.PORT || 3000;
const TMDB_API_KEY = process.env.TMDB_API_KEY;
const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const MY_CHAT_ID = String(process.env.TELEGRAM_CHAT_ID || '');
const PUBLIC_URL = process.env.PUBLIC_URL;
const NOTIFY_WINDOW_DAYS = Number(process.env.NOTIFY_WINDOW_DAYS || 60);
const BOT_TIMEZONE = process.env.BOT_TIMEZONE || 'Europe/Rome';

const app = express();
app.use(express.json());

const stateStore = createStateStore();
const tmdb = createTmdbClient(TMDB_API_KEY);

let isCheckingBackground = false;

// --- HELPER TELEGRAM ---

async function tgApi(method, body, { trackResult = true, silentError = false } = {}) {
  const res = await fetch(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const json = await res.json();

  if (!silentError && !json.ok && !String(json.description || '').includes('message is not modified')) {
    console.error(`Telegram API ${method} errore:`, json.description || json);
  }

  if (trackResult && json.ok && json.result?.message_id && json.result?.chat?.id) {
    stateStore.trackMessage(json.result.chat.id, json.result.message_id);
  }

  return json;
}

function buildInfoCallbackData(movieId, region, releaseDate) {
  const safeRegion = region || 'GLOBAL';
  const safeDate = releaseDate || '';
  return `info_${movieId}_${safeRegion}_${safeDate}`;
}

function buildCollectionButtonLabel(movieId, isCollectionSlider = false) {
  if (isCollectionSlider) return '🗑 Rimuovi dalla collezione';
  return stateStore.isInCollection(movieId)
    ? '✅ Nella collezione'
    : '⭐ Salva in collezione';
}

function buildSliderKeyboard(session, index, movie, releaseDate) {
  const total = session.movies.length;
  const rows = [];

  if (total > 1) {
    const prevIndex = (index - 1 + total) % total;
    const nextIndex = (index + 1) % total;
    rows.push([
      { text: '⬅️ Prec.', callback_data: `slide_${session.id}_${prevIndex}` },
      { text: `🎞 ${index + 1} / ${total}`, callback_data: 'noop' },
      { text: 'Succ. ➡️', callback_data: `slide_${session.id}_${nextIndex}` },
    ]);
  }

  rows.push([
    {
      text: '📋 Scheda completa e Trailer',
      callback_data: buildInfoCallbackData(movie.id, session.region, releaseDate),
    },
  ]);

  rows.push([
    {
      text: buildCollectionButtonLabel(movie.id, session.isCollection),
      callback_data: `scol_${session.id}_${index}`,
    },
  ]);

  return { inline_keyboard: rows };
}

function buildDetailKeyboard(movieId, region, releaseDate, trailerUrl) {
  const actionRow = [];
  if (trailerUrl) {
    actionRow.push({ text: '▶️ Guarda il Trailer', url: trailerUrl });
  }
  actionRow.push({
    text: '🌐 Apri su TMDb',
    url: `https://www.themoviedb.org/movie/${movieId}`,
  });

  const safeRegion = region || 'GLOBAL';
  const safeDate = releaseDate || '';

  return {
    inline_keyboard: [
      actionRow,
      [
        {
          text: buildCollectionButtonLabel(movieId, false),
          callback_data: `mcol_${movieId}_${safeRegion}_${safeDate}`,
        },
        { text: '✖️ Chiudi scheda', callback_data: 'close_msg' },
      ],
    ],
  };
}

function buildNotificationKeyboard(movieId, region, releaseDate, trailerUrl) {
  const safeRegion = region || 'GLOBAL';
  const safeDate = releaseDate || '';
  const rows = [
    [
      {
        text: '📋 Scheda completa e Trailer',
        callback_data: buildInfoCallbackData(movieId, safeRegion, safeDate),
      },
    ],
    [
      {
        text: buildCollectionButtonLabel(movieId, false),
        callback_data: `mcol_${movieId}_${safeRegion}_${safeDate}`,
      },
    ],
  ];

  if (trailerUrl) {
    rows[1].unshift({ text: '▶️ Trailer', url: trailerUrl });
  }

  return { inline_keyboard: rows };
}

function prefetchAdjacentSlides(movies, currentIndex) {
  const indices = [currentIndex + 1, currentIndex + 2, currentIndex - 1]
    .filter(i => i >= 0 && i < movies.length);
  for (const idx of indices) {
    tmdb.fetchMovieDetails(movies[idx].id).catch(() => {});
  }
}

async function prepareSlidePayload(session, index) {
  const movie = session.movies[index];
  let details = null;
  try {
    details = await tmdb.fetchMovieDetails(movie.id);
  } catch (err) {
    console.error(`Dettagli slide falliti per movie ${movie.id}:`, err.message);
  }

  const effectiveRegion = movie.region || session.region;
  const releaseDate = extractRegionalReleaseDate(
    details,
    effectiveRegion,
    movie.releaseDate || movie.release_date,
  );
  const { modeLabel, streamingText } = details
    ? extractReleaseInfo(details, effectiveRegion)
    : { modeLabel: '', streamingText: '' };

  const caption = buildSlideCaption({
    badge: session.badge,
    title: getDisplayTitle(details || movie),
    originalTitle: details?.original_title || movie.original_title,
    releaseDate,
    studios: extractStudios(details),
    countriesText: details ? formatCountryList(details.production_countries) : '',
    modeLabel,
    streamingText,
    regionLabel: movie.region || session.regionLabel,
  });

  const imageUrl = getBestImageUrl(details || movie, 'w780');
  const replyMarkup = buildSliderKeyboard(session, index, movie, releaseDate);

  return { caption, imageUrl, replyMarkup };
}

async function renderSlideUpdate(chatId, messageId, wasPhoto, { caption, imageUrl, replyMarkup }) {
  if (wasPhoto && imageUrl) {
    await tgApi('editMessageMedia', {
      chat_id: chatId,
      message_id: messageId,
      media: {
        type: 'photo',
        media: imageUrl,
        caption,
        parse_mode: 'HTML',
      },
      reply_markup: replyMarkup,
    });
  } else if (!wasPhoto && !imageUrl) {
    await tgApi('editMessageText', {
      chat_id: chatId,
      message_id: messageId,
      text: caption,
      parse_mode: 'HTML',
      reply_markup: replyMarkup,
    });
  } else {
    await tgApi('deleteMessage', { chat_id: chatId, message_id: messageId });
    if (imageUrl) {
      await tgApi('sendPhoto', {
        chat_id: chatId,
        photo: imageUrl,
        caption,
        parse_mode: 'HTML',
        reply_markup: replyMarkup,
      });
    } else {
      await tgApi('sendMessage', {
        chat_id: chatId,
        text: caption,
        parse_mode: 'HTML',
        reply_markup: replyMarkup,
      });
    }
  }
}

// --- SLIDER INTERATTIVO ---

async function sendMovieSlider({
  chatId,
  movies,
  badge,
  region = null,
  regionLabel = null,
  isCollection = false,
  emptyMessage,
}) {
  if (!movies.length) {
    await tgApi('sendMessage', {
      chat_id: chatId,
      text: emptyMessage || "ℹ️ Nessun film d'animazione trovato per questa selezione.",
      parse_mode: 'HTML',
    });
    return;
  }

  const sessionId = crypto.randomBytes(4).toString('hex');
  const compactMovies = movies.map(m => ({
    id: m.id,
    title: m.title,
    original_title: m.original_title,
    release_date: m.releaseDate || m.release_date,
    region: m.region || null,
    poster_path: m.poster_path,
    backdrop_path: m.backdrop_path,
  }));

  const session = {
    id: sessionId,
    badge,
    region,
    regionLabel,
    isCollection,
    movies: compactMovies,
  };
  stateStore.saveSliderSession(sessionId, session);

  const { caption, imageUrl, replyMarkup } = await prepareSlidePayload(session, 0);
  prefetchAdjacentSlides(compactMovies, 0);

  if (imageUrl) {
    await tgApi('sendPhoto', {
      chat_id: chatId,
      photo: imageUrl,
      caption,
      parse_mode: 'HTML',
      reply_markup: replyMarkup,
    });
  } else {
    await tgApi('sendMessage', {
      chat_id: chatId,
      text: caption,
      parse_mode: 'HTML',
      reply_markup: replyMarkup,
    });
  }
}

async function handleSlideNavigation(cb, sessionId, targetIndex) {
  const chatId = String(cb.message.chat.id);
  const messageId = cb.message.message_id;
  const session = stateStore.getSliderSession(sessionId);

  if (!session || !session.movies?.length) {
    await tgApi('answerCallbackQuery', {
      callback_query_id: cb.id,
      text: 'Questa sessione è scaduta: rilancia il comando per aggiornare lo slider.',
      show_alert: true,
    });
    return;
  }

  await tgApi('answerCallbackQuery', { callback_query_id: cb.id });

  const safeIndex = ((targetIndex % session.movies.length) + session.movies.length) % session.movies.length;
  const payload = await prepareSlidePayload(session, safeIndex);
  prefetchAdjacentSlides(session.movies, safeIndex);

  await renderSlideUpdate(chatId, messageId, Boolean(cb.message.photo?.length), payload);
}

// --- GESTIONE COLLEZIONE DA PULSANTI ---

async function saveMovieToCollection(movieId, region, fallbackDate) {
  let details = null;
  try {
    details = await tmdb.fetchMovieDetails(movieId);
  } catch (err) {
    console.error(`Dettagli collezione falliti per ${movieId}:`, err.message);
  }

  const normalizedRegion = region && region !== 'GLOBAL' ? region : null;
  const releaseDate = extractRegionalReleaseDate(details, normalizedRegion, fallbackDate) || '';
  const today = getTodayIso();

  return stateStore.addToCollection({
    id: Number(movieId),
    title: getDisplayTitle(details) || `Film #${movieId}`,
    original_title: details?.original_title || '',
    releaseDate,
    region: normalizedRegion,
    poster_path: details?.poster_path || null,
    backdrop_path: details?.backdrop_path || null,
    releaseNotified: Boolean(releaseDate && releaseDate <= today),
  });
}

async function handleSliderCollectionToggle(cb, sessionId, index) {
  const chatId = String(cb.message.chat.id);
  const messageId = cb.message.message_id;
  const session = stateStore.getSliderSession(sessionId);

  if (!session || !session.movies?.[index]) {
    await tgApi('answerCallbackQuery', {
      callback_query_id: cb.id,
      text: 'Questa sessione è scaduta: rilancia il comando.',
      show_alert: true,
    });
    return;
  }

  const movie = session.movies[index];
  const effectiveRegion = movie.region || session.region;
  const alreadySaved = stateStore.isInCollection(movie.id);

  if (alreadySaved) {
    stateStore.removeFromCollection(movie.id);
  } else {
    await saveMovieToCollection(movie.id, effectiveRegion, movie.release_date);
  }

  await tgApi('answerCallbackQuery', {
    callback_query_id: cb.id,
    text: alreadySaved ? '🗑 Rimosso dalla collezione' : '⭐ Salvato nella collezione!',
  });

  if (session.isCollection && alreadySaved) {
    session.movies.splice(index, 1);
    stateStore.saveSliderSession(sessionId, session);

    if (!session.movies.length) {
      await tgApi('deleteMessage', { chat_id: chatId, message_id: messageId });
      await tgApi('sendMessage', {
        chat_id: chatId,
        text: '⭐ La tua collezione è ora vuota.\nPuoi salvare nuovi film premendo <b>⭐ Salva in collezione</b> sotto qualsiasi scheda o slider.',
        parse_mode: 'HTML',
      });
      return;
    }

    const nextIndex = index >= session.movies.length ? 0 : index;
    const payload = await prepareSlidePayload(session, nextIndex);
    await renderSlideUpdate(chatId, messageId, Boolean(cb.message.photo?.length), payload);
    return;
  }

  const replyMarkup = buildSliderKeyboard(session, index, movie, movie.release_date);
  await tgApi('editMessageReplyMarkup', {
    chat_id: chatId,
    message_id: messageId,
    reply_markup: replyMarkup,
  });
}

async function handleCardCollectionToggle(cb, movieId, region, fallbackDate) {
  const chatId = String(cb.message.chat.id);
  const messageId = cb.message.message_id;
  const alreadySaved = stateStore.isInCollection(movieId);

  if (alreadySaved) {
    stateStore.removeFromCollection(movieId);
  } else {
    await saveMovieToCollection(movieId, region, fallbackDate);
  }

  await tgApi('answerCallbackQuery', {
    callback_query_id: cb.id,
    text: alreadySaved ? '🗑 Rimosso dalla collezione' : '⭐ Salvato nella collezione!',
  });

  // Ricostruisce i pulsanti mantenendo eventuale pulsante trailer esistente
  const existingRows = cb.message.reply_markup?.inline_keyboard || [];
  const isDetailCard = existingRows.some(row => row.some(btn => btn.callback_data === 'close_msg'));
  const trailerButton = existingRows.flat().find(btn => btn.url && String(btn.url).includes('youtube.com'));
  const trailerUrl = trailerButton?.url || null;

  const updatedMarkup = isDetailCard
    ? buildDetailKeyboard(movieId, region, fallbackDate, trailerUrl)
    : buildNotificationKeyboard(movieId, region, fallbackDate, trailerUrl);

  await tgApi('editMessageReplyMarkup', {
    chat_id: chatId,
    message_id: messageId,
    reply_markup: updatedMarkup,
  });
}

// --- SCHEDA DETTAGLIATA ---

async function sendMovieFullDetails(chatId, movieId, region = 'GLOBAL', fallbackDate = '') {
  const details = await tmdb.fetchMovieDetails(movieId);
  const trailerUrl = extractTrailerUrl(details);
  const normalizedRegion = region && region !== 'GLOBAL' ? region : null;
  const resolvedCountry = normalizedRegion ? resolveCountry(normalizedRegion) : null;
  const releaseDate = extractRegionalReleaseDate(details, normalizedRegion, fallbackDate);
  const { modeLabel, streamingText } = extractReleaseInfo(details, normalizedRegion);

  const caption = buildDetailCaption({
    title: getDisplayTitle(details),
    originalTitle: details.original_title,
    releaseDate,
    regionLabel: resolvedCountry?.code || null,
    statusLabel: translateStatus(details.status),
    runtime: details.runtime,
    voteAverage: details.vote_average || 0,
    voteCount: details.vote_count || 0,
    directors: extractDirectors(details),
    studios: extractStudios(details),
    countriesText: formatCountryList(details.production_countries),
    modeLabel,
    streamingText,
    overview: details.overview,
    hasTrailer: Boolean(trailerUrl),
  });

  const replyMarkup = buildDetailKeyboard(details.id, region, releaseDate, trailerUrl);
  const imageUrl = getBestImageUrl(details, 'w780');

  if (imageUrl) {
    await tgApi('sendPhoto', {
      chat_id: chatId,
      photo: imageUrl,
      caption,
      parse_mode: 'HTML',
      reply_markup: replyMarkup,
    });
  } else {
    await tgApi('sendMessage', {
      chat_id: chatId,
      text: caption,
      parse_mode: 'HTML',
      reply_markup: replyMarkup,
      disable_web_page_preview: true,
    });
  }
}

// --- COMANDI ---

function buildCountryButtonsKeyboard(callbackPrefix) {
  const buttons = POPULAR_COUNTRIES.map(c => ({
    text: `${c.flag} ${c.name}`,
    callback_data: `${callbackPrefix}_${c.code}`,
  }));
  const keyboard = [];
  for (let i = 0; i < buttons.length; i += 2) {
    keyboard.push(buttons.slice(i, i + 2));
  }
  return { inline_keyboard: keyboard };
}

async function handleUsciteCommand(chatId) {
  const today = getTodayIso();
  const horizon = addDaysIso(NOTIFY_WINDOW_DAYS);
  const movies = await tmdb.collectCinemaMovies({
    dateGte: today,
    dateLte: horizon,
    sortBy: 'primary_release_date.asc',
    maxResults: 30,
  });

  await sendMovieSlider({
    chatId,
    movies,
    badge: `🌍 <b>USCITE CINEMA & STREAMING</b> · <i>Prossimi ${NOTIFY_WINDOW_DAYS} giorni</i>`,
    emptyMessage:
      `✅ Nessun film d'animazione in uscita al cinema o in streaming nei prossimi ${NOTIFY_WINDOW_DAYS} giorni.`,
  });
}

async function handleCountryReleasesCommand(chatId, country) {
  const today = getTodayIso();
  const movies = await tmdb.collectCinemaMovies({
    dateGte: today,
    region: country.code,
    sortBy: 'release_date.asc',
    maxResults: 35,
  });

  await sendMovieSlider({
    chatId,
    movies,
    badge: `${country.flag} <b>USCITE IN ${escapeHtml(country.name.toUpperCase())}</b> · <i>Cinema & Streaming</i>`,
    region: country.code,
    regionLabel: country.code,
    emptyMessage:
      `${country.flag} Nessun film d'animazione trovato attualmente in uscita (cinema o streaming) in <b>${escapeHtml(country.name)}</b>.`,
  });
}

async function sendTodayReleases(chatId, country = null) {
  const today = getTodayIso();
  const candidates = await tmdb.collectCinemaMovies({
    dateGte: today,
    dateLte: today,
    region: country?.code || undefined,
    sortBy: country ? 'release_date.asc' : 'primary_release_date.asc',
    maxResults: 30,
    maxPages: 3,
  });

  let movies = candidates;
  if (country && candidates.length) {
    const verified = await Promise.all(
      candidates.map(async m => {
        try {
          const details = await tmdb.fetchMovieDetails(m.id);
          const regionalDate = extractRegionalReleaseDate(details, country.code, m.release_date);
          return regionalDate === today ? m : null;
        } catch {
          return m.release_date === today ? m : null;
        }
      }),
    );
    movies = verified.filter(Boolean);
  }

  if (country) {
    await sendMovieSlider({
      chatId,
      movies,
      badge: `${country.flag} <b>IN USCITA OGGI · ${escapeHtml(country.name.toUpperCase())}</b>`,
      region: country.code,
      regionLabel: country.code,
      emptyMessage:
        `${country.flag} Nessun film d'animazione in uscita oggi in <b>${escapeHtml(country.name)}</b> (né al cinema né in streaming).`,
    });
    return;
  }

  await sendMovieSlider({
    chatId,
    movies,
    badge: `📅 <b>IN USCITA OGGI</b> · <i>Cinema & Streaming</i>`,
    emptyMessage:
      `📅 Nessun film d'animazione in uscita oggi nel mondo (né al cinema né in streaming).`,
  });
}

async function handleOggiCommand(chatId, rawArg) {
  const cleaned = String(rawArg || '').trim();
  if (!cleaned) {
    await sendTodayReleases(chatId, null);
    return;
  }

  const lower = cleaned.toLowerCase();
  if (lower === 'ita' || lower === 'italia' || lower === 'it') {
    await sendTodayReleases(chatId, resolveCountry('IT'));
    return;
  }

  if (lower === 'nazione') {
    await tgApi('sendMessage', {
      chat_id: chatId,
      text:
        `📅 <b>Uscite di oggi per nazione</b>\n\n` +
        `Scrivi <code>/oggi</code> seguito dal paese o dal codice ISO (es. <code>/oggi ita</code>, <code>/oggi JP</code>, <code>/oggi Francia</code>), oppure scegli qui sotto:`,
      parse_mode: 'HTML',
      reply_markup: buildCountryButtonsKeyboard('todaycountry'),
    });
    return;
  }

  const countryQuery = lower.startsWith('nazione ') ? cleaned.slice(8).trim() : cleaned;
  const country = resolveCountry(countryQuery);
  if (!country) {
    await tgApi('sendMessage', {
      chat_id: chatId,
      text:
        `⚠️ Nazione non riconosciuta: <code>${escapeHtml(countryQuery)}</code>.\n` +
        `Prova con <code>/oggi ita</code>, <code>/oggi JP</code> o <code>/oggi Francia</code>.`,
      parse_mode: 'HTML',
    });
    return;
  }

  await sendTodayReleases(chatId, country);
}

async function handleNazioneCommand(chatId, arg) {
  if (!arg) {
    await tgApi('sendMessage', {
      chat_id: chatId,
      text:
        `🌍 <b>Uscite per nazione</b>\n\n` +
        `Scrivi il comando seguito dal nome o dal codice ISO del paese:\n` +
        `• <code>/nazione JP</code>\n` +
        `• <code>/nazione Francia</code>\n` +
        `• <code>/nazione Stati Uniti</code>\n\n` +
        `<i>Oppure scegli subito una nazione qui sotto:</i>`,
      parse_mode: 'HTML',
      reply_markup: buildCountryButtonsKeyboard('country'),
    });
    return;
  }

  const country = resolveCountry(arg);
  if (!country) {
    await tgApi('sendMessage', {
      chat_id: chatId,
      text:
        `⚠️ Nazione non riconosciuta: <code>${escapeHtml(arg)}</code>.\n` +
        `Prova con un nome in italiano (es. <code>/nazione Giappone</code>) o un codice ISO a 2 lettere (es. <code>/nazione JP</code>).`,
      parse_mode: 'HTML',
    });
    return;
  }

  await handleCountryReleasesCommand(chatId, country);
}

async function handleQuestAnnoCommand(chatId) {
  const today = getTodayIso();
  const currentYear = new Date().getFullYear();
  const movies = await tmdb.collectCinemaMovies({
    dateGte: today,
    dateLte: `${currentYear}-12-31`,
    sortBy: 'primary_release_date.asc',
    maxResults: 35,
  });

  await sendMovieSlider({
    chatId,
    movies,
    badge: `📅 <b>USCITE RIMANENTI ${currentYear}</b>`,
    emptyMessage: `📅 Nessun altro film d'animazione trovato per la fine del ${currentYear}.`,
  });
}

async function handleFuturoCommand(chatId) {
  const nextYear = new Date().getFullYear() + 1;
  const movies = await tmdb.collectCinemaMovies({
    dateGte: `${nextYear}-01-01`,
    sortBy: 'popularity.desc',
    maxResults: 35,
  });

  await sendMovieSlider({
    chatId,
    movies,
    badge: `🔮 <b>ANNUNCIATI DAL ${nextYear} IN POI</b>`,
    emptyMessage: `🔮 Nessun film d'animazione futuro trovato al momento.`,
  });
}

async function handleCollezioneCommand(chatId) {
  const items = stateStore.getCollection();
  await sendMovieSlider({
    chatId,
    movies: items,
    badge: `⭐ <b>LA TUA COLLEZIONE</b> · <i>${items.length} film salvati</i>`,
    isCollection: true,
    emptyMessage:
      `⭐ <b>La tua collezione è vuota.</b>\n\n` +
      `Premi <b>⭐ Salva in collezione</b> sotto qualsiasi film nello slider o nella scheda dettagliata: riceverai automaticamente una notifica il giorno della sua uscita al cinema!`,
  });
}

async function deleteSingleMessage(chatId, messageId) {
  const res = await tgApi(
    'deleteMessage',
    { chat_id: chatId, message_id: messageId },
    { trackResult: false, silentError: true },
  );
  if (res?.ok) return { deleted: true, olderThan48h: false };
  const desc = String(res?.description || '').toLowerCase();
  return {
    deleted: false,
    olderThan48h: desc.includes("can't be deleted") || desc.includes('too old'),
  };
}

async function handlePulisciCommand(chatId, triggerMessageId) {
  const idSet = new Set(stateStore.getDeletableMessages(chatId));
  if (triggerMessageId) {
    const startId = Number(triggerMessageId);
    const minId = Math.max(1, startId - 499);
    for (let mid = startId; mid >= minId; mid -= 1) {
      idSet.add(mid);
    }
  }

  const allIds = Array.from(idSet).sort((a, b) => b - a);
  const removedIds = [];
  let deletedCount = 0;
  let hit48hLimit = false;
  let consecutiveFailures = 0;

  for (let i = 0; i < allIds.length; i += 100) {
    if (consecutiveFailures >= 50) break;
    const chunk = allIds.slice(i, i + 100);
    const batchRes = await tgApi(
      'deleteMessages',
      { chat_id: chatId, message_ids: chunk },
      { trackResult: false, silentError: true },
    );

    if (batchRes?.ok) {
      deletedCount += chunk.length;
      removedIds.push(...chunk);
      consecutiveFailures = 0;
      continue;
    }

    // Fallback a sotto-blocchi da 20 e poi singoli per gestire eventuali messaggi >48h nel blocco
    for (let j = 0; j < chunk.length; j += 20) {
      if (consecutiveFailures >= 50) break;
      const subChunk = chunk.slice(j, j + 20);
      const subRes = await tgApi(
        'deleteMessages',
        { chat_id: chatId, message_ids: subChunk },
        { trackResult: false, silentError: true },
      );

      if (subRes?.ok) {
        deletedCount += subChunk.length;
        removedIds.push(...subChunk);
        consecutiveFailures = 0;
        continue;
      }

      for (const mid of subChunk) {
        const single = await deleteSingleMessage(chatId, mid);
        if (single.deleted) {
          deletedCount += 1;
          removedIds.push(mid);
          consecutiveFailures = 0;
        } else {
          if (single.olderThan48h) hit48hLimit = true;
          consecutiveFailures += 1;
          if (consecutiveFailures >= 50) break;
        }
      }
    }
  }

  stateStore.clearTrackedMessages(chatId, removedIds);

  let statusText = '🧹 Chat ripulita.';
  if (hit48hLimit) {
    statusText =
      '🧹 Messaggi recenti rimossi.\n<i>Nota: Telegram impedisce ai bot di eliminare messaggi più vecchi di 48 ore (quelli più vecchi vanno rimossi con "Cancella cronologia" su Telegram).</i>';
  } else if (deletedCount === 0) {
    statusText = '🧹 Nessun messaggio recente da rimuovere.';
  }

  const infoRes = await tgApi(
    'sendMessage',
    {
      chat_id: chatId,
      text: statusText,
      parse_mode: 'HTML',
    },
    { trackResult: false },
  );

  if (infoRes?.ok && infoRes.result?.message_id) {
    setTimeout(() => {
      tgApi(
        'deleteMessage',
        { chat_id: chatId, message_id: infoRes.result.message_id },
        { trackResult: false, silentError: true },
      ).catch(() => {});
    }, hit48hLimit ? 7000 : 3500);
  }
}

function buildNotifySettingsPayload() {
  const current = stateStore.getNotifyRegion();
  const label = current === 'IT' ? '🇮🇹 Solo uscite italiane' : '🌍 Tutto il mondo';
  const { hour, minute } = stateStore.getNotifyTime();
  const timeStr = formatNotificationTime(hour, minute);

  return {
    text:
      `🔔 <b>Notifiche automatiche giornaliere</b>\n\n` +
      `• <b>Ambito attivo:</b> ${label}\n` +
      `• <b>Orario invio:</b> ogni giorno alle <b>${timeStr}</b> (max 1 invio al giorno)\n` +
      `• <b>Finestra monitorata:</b> prossimi ${NOTIFY_WINDOW_DAYS} giorni + uscite del giorno\n\n` +
      `<i>Scegli l'ambito delle notifiche (usa /ora per cambiare l'orario):</i>`,
    reply_markup: {
      inline_keyboard: [
        [
          {
            text: `${current === 'GLOBAL' ? '✅ ' : ''}🌍 Tutto il mondo`,
            callback_data: 'notify_GLOBAL',
          },
          {
            text: `${current === 'IT' ? '✅ ' : ''}🇮🇹 Solo Italia`,
            callback_data: 'notify_IT',
          },
        ],
      ],
    },
  };
}

function buildTimeSettingsPayload() {
  const { date: todayLocal, totalMinutes } = getZonedDateTimeParts(new Date(), BOT_TIMEZONE);
  const { hour, minute } = stateStore.getNotifyTime();
  const timeStr = formatNotificationTime(hour, minute);
  const targetMinutes = hour * 60 + minute;
  const alreadyRanToday = stateStore.getLastDailyRunDate() === todayLocal;

  const nextRunText = alreadyRanToday
    ? `domani alle <b>${timeStr}</b> (notifiche di oggi già inviate)`
    : totalMinutes >= targetMinutes
      ? `a breve (orario di oggi già raggiunto)`
      : `oggi alle <b>${timeStr}</b>`;

  const presets = [
    [8, 0],
    [9, 0],
    [12, 0],
    [18, 0],
    [20, 0],
    [21, 0],
  ];

  const buttons = presets.map(([h, m]) => {
    const label = formatNotificationTime(h, m);
    const active = h === hour && m === minute ? '✅ ' : '';
    return { text: `${active}${label}`, callback_data: `time_${h}_${m}` };
  });

  return {
    text:
      `⏰ <b>Orario notifiche automatiche</b>\n\n` +
      `• <b>Orario attuale:</b> <b>${timeStr}</b> (${escapeHtml(BOT_TIMEZONE)})\n` +
      `• <b>Prossimo invio:</b> ${nextRunText}\n\n` +
      `<i>Scegli un orario rapido qui sotto oppure scrivi</i> <code>/ora HH:MM</code> <i>(es.</i> <code>/ora 09:30</code> <i>o</i> <code>/ora 18</code><i>):</i>`,
    reply_markup: {
      inline_keyboard: [buttons.slice(0, 3), buttons.slice(3, 6)],
    },
  };
}

async function handleNotificheCommand(chatId, arg) {
  const normalized = arg.trim().toLowerCase();
  if (normalized === 'italia' || normalized === 'it') {
    stateStore.setNotifyRegion('IT');
  } else if (normalized === 'mondo' || normalized === 'global' || normalized === 'tutto') {
    stateStore.setNotifyRegion('GLOBAL');
  }

  const payload = buildNotifySettingsPayload();
  await tgApi('sendMessage', {
    chat_id: chatId,
    text: payload.text,
    parse_mode: 'HTML',
    reply_markup: payload.reply_markup,
  });
}

async function handleOraCommand(chatId, arg) {
  const trimmed = String(arg || '').trim();
  if (trimmed) {
    const parsed = parseNotificationTime(trimmed);
    if (!parsed) {
      await tgApi('sendMessage', {
        chat_id: chatId,
        text:
          `⚠️ Orario non valido: <code>${escapeHtml(trimmed)}</code>.\n` +
          `Usa il formato <code>/ora 9</code> oppure <code>/ora 09:30</code> (tra 00:00 e 23:59).`,
        parse_mode: 'HTML',
      });
      return;
    }
    stateStore.setNotifyTime(parsed.hour, parsed.minute);
  }

  const payload = buildTimeSettingsPayload();
  await tgApi('sendMessage', {
    chat_id: chatId,
    text: payload.text,
    parse_mode: 'HTML',
    reply_markup: payload.reply_markup,
  });
}

function buildCommandsListHtml(notifyLabel, timeStr) {
  return (
    `<blockquote>` +
    `<b>🔍 Esplorazione catalogo</b>\n` +
    `🎟 <b>/uscite</b> — Uscite (cinema e streaming) nei prossimi ${NOTIFY_WINDOW_DAYS} giorni\n` +
    `🇮🇹 <b>/italia</b> — Tutte le uscite future in Italia\n` +
    `🌍 <b>/nazione</b> <i>&lt;paese&gt;</i> — Uscite per nazione (es. <code>/nazione JP</code>, <code>/nazione Francia</code>)\n` +
    `📆 <b>/questanno</b> — Uscite rimanenti nell'anno corrente\n` +
    `🔮 <b>/futuro</b> — Film annunciati per i prossimi anni\n\n` +
    `<b>📅 Uscite di oggi</b>\n` +
    `📅 <b>/oggi</b> — Film d'animazione in uscita oggi nel mondo\n` +
    `🇮🇹 <b>/oggi ita</b> — Film in uscita oggi in Italia\n` +
    `🌐 <b>/oggi</b> <i>&lt;paese&gt;</i> — Film in uscita oggi in una nazione (es. <code>/oggi JP</code>)\n\n` +
    `<b>⚙️ Collezione &amp; Impostazioni</b>\n` +
    `⭐ <b>/collezione</b> — I tuoi film salvati (con avviso il giorno d'uscita)\n` +
    `🔔 <b>/notifiche</b> — Avvisi automatici Mondo o Solo Italia (attivo: ${notifyLabel})\n` +
    `⏰ <b>/ora</b> — Orario invio notifiche (attivo: <b>${timeStr}</b>)\n` +
    `🧹 <b>/pulisci</b> — Pulisce i messaggi recenti della chat (ultime 48h)\n` +
    `📖 <b>/comandi</b> — Mostra questo elenco\n` +
    `🚀 <b>/start</b> — Messaggio introduttivo completo` +
    `</blockquote>`
  );
}

async function handleStartCommand(chatId) {
  const notifyLabel = stateStore.getNotifyRegion() === 'IT' ? '🇮🇹 Solo Italia' : '🌍 Tutto il mondo';
  const { hour, minute } = stateStore.getNotifyTime();
  const timeStr = formatNotificationTime(hour, minute);

  const text =
    `🎬 <b>Benvenuto in Animation Cinema Bot!</b>\n\n` +
    `Questo bot ti aiuta a seguire <b>esclusivamente i film d'animazione</b> (lungometraggi ≥ 45 min) in arrivo <b>al cinema e sulle piattaforme streaming</b>, filtrando automaticamente i titoli con caratteri non latini illeggibili.\n\n` +
    `<b>✨ Come funziona:</b>\n` +
    `• <b>Monitoraggio automatico giornaliero:</b> ogni giorno alle <b>${timeStr}</b> (max 1 invio al giorno, senza duplicati) controlla i nuovi film entrati nella finestra dei prossimi <b>${NOTIFY_WINDOW_DAYS} giorni</b> e segnala quelli in uscita <b>proprio oggi</b> (indicando paesi di uscita ed eventuali piattaforme come Netflix, Prime Video, Disney+, ecc.).\n` +
    `• <b>Slider interattivo:</b> ogni ricerca apre un unico messaggio sfogliabile con locandina, data leggibile, studio, distribuzione e pulsante per aprire la <b>scheda completa con trama e trailer</b>.\n` +
    `• <b>Collezione personale:</b> salva qualsiasi film con <b>⭐ Salva in collezione</b> per tenerlo d'occhio e ricevere un avviso dedicato il giorno in cui esce.\n\n` +
    `<b>📖 Comandi disponibili:</b>\n` +
    `${buildCommandsListHtml(notifyLabel, timeStr)}\n\n` +
    `👇 <i>Scegli un'azione rapida per iniziare subito:</i>`;

  await tgApi('sendMessage', {
    chat_id: chatId,
    text,
    parse_mode: 'HTML',
    reply_markup: {
      inline_keyboard: [
        [
          { text: '🎟 Prossime uscite', callback_data: 'cmd_uscite' },
          { text: '🇮🇹 Uscite Italia', callback_data: 'cmd_italia' },
        ],
        [
          { text: '📅 Escono oggi', callback_data: 'cmd_oggi' },
          { text: '⭐ Collezione', callback_data: 'cmd_collezione' },
        ],
      ],
    },
  });
}

async function handleComandiCommand(chatId) {
  const notifyLabel = stateStore.getNotifyRegion() === 'IT' ? '🇮🇹 Solo Italia' : '🌍 Tutto il mondo';
  const { hour, minute } = stateStore.getNotifyTime();
  const timeStr = formatNotificationTime(hour, minute);

  await tgApi('sendMessage', {
    chat_id: chatId,
    text:
      `🎬 <b>Animation Cinema Bot — Comandi</b>\n\n` +
      `${buildCommandsListHtml(notifyLabel, timeStr)}\n\n` +
      `✨ <i>Le notifiche automatiche vengono inviate al massimo una volta al giorno alle <b>${timeStr}</b> per nuovi film in arrivo (entro ${NOTIFY_WINDOW_DAYS} giorni) e uscite del giorno (cinema e streaming).</i>`,
    parse_mode: 'HTML',
  });
}

// --- INVIO SINGOLA NOTIFICA ---

async function sendMovieAlert({
  movieId,
  movie,
  regionCode,
  notifyRegionKey,
  scopeLabel,
  isReleaseDay = false,
  isCollection = false,
}) {
  let details = null;
  try {
    details = await tmdb.fetchMovieDetails(movieId);
  } catch (err) {
    console.error(`[Monitor] Dettagli falliti per ${movieId}:`, err.message);
  }

  const releaseDate = extractRegionalReleaseDate(
    details,
    regionCode,
    movie?.releaseDate || movie?.release_date,
  );
  const trailerUrl = extractTrailerUrl(details);
  const releasedCountries =
    isReleaseDay && details ? extractReleasedCountries(details, getTodayIso()) : [];
  const { modeLabel, streamingText } = details
    ? extractReleaseInfo(details, regionCode)
    : { modeLabel: '', streamingText: '' };

  const caption = buildNotificationCaption({
    title: getDisplayTitle(details || movie),
    releaseDate,
    studios: extractStudios(details),
    countriesText: details ? formatCountryList(details.production_countries) : '',
    releasedInText: formatCountryCodes(releasedCountries),
    modeLabel,
    streamingText,
    scopeLabel,
    isReleaseDay,
    isCollection,
  });

  const replyMarkup = buildNotificationKeyboard(
    movieId,
    notifyRegionKey,
    releaseDate,
    trailerUrl,
  );

  const imageUrl = getBestImageUrl(details || movie, 'w780');
  const result = imageUrl
    ? await tgApi('sendPhoto', {
        chat_id: MY_CHAT_ID,
        photo: imageUrl,
        caption,
        parse_mode: 'HTML',
        reply_markup: replyMarkup,
      })
    : await tgApi('sendMessage', {
        chat_id: MY_CHAT_ID,
        text: caption,
        parse_mode: 'HTML',
        reply_markup: replyMarkup,
      });

  return { ok: Boolean(result?.ok), releaseDate };
}

// --- CONTROLLO AUTOMATICO IN BACKGROUND ---

async function runBackgroundReleaseCheck() {
  if (isCheckingBackground || !MY_CHAT_ID || !TMDB_API_KEY || !TELEGRAM_BOT_TOKEN) return false;
  isCheckingBackground = true;

  try {
    const today = getTodayIso(new Date(), BOT_TIMEZONE);
    const horizon = addDaysIso(NOTIFY_WINDOW_DAYS, new Date(), BOT_TIMEZONE);
    const notifyRegion = stateStore.getNotifyRegion();
    const isItalyOnly = notifyRegion === 'IT';
    const regionCode = isItalyOnly ? 'IT' : null;
    const scopeLabel = isItalyOnly ? '🇮🇹 Sale italiane' : '🌍 Cinema nel mondo';

    const alertedThisCycle = new Set();

    // 1. Notifiche di uscita per i film salvati nella Collezione
    for (const item of stateStore.getCollection()) {
      if (!item.releaseNotified && item.releaseDate && item.releaseDate <= today) {
        const itemRegion = item.region || regionCode;
        const itemScope = item.region
          ? `${resolveCountry(item.region)?.flag || '🌍'} Sale ${resolveCountry(item.region)?.name || item.region}`
          : scopeLabel;

        const { ok } = await sendMovieAlert({
          movieId: item.id,
          movie: item,
          regionCode: itemRegion,
          notifyRegionKey: item.region || 'GLOBAL',
          scopeLabel: itemScope,
          isReleaseDay: true,
          isCollection: true,
        });

        if (ok) {
          stateStore.markCollectionItemNotified(item.id);
          stateStore.markReleaseDayNotified(item.id);
          stateStore.markNotified(item.id);
          alertedThisCycle.add(item.id);
        }
        await new Promise(resolve => setTimeout(resolve, 400));
      }
    }

    // 2. Scoperta film in uscita nella finestra 1-2 mesi
    const upcomingMovies = await tmdb.collectCinemaMovies({
      dateGte: today,
      dateLte: horizon,
      region: regionCode || undefined,
      sortBy: isItalyOnly ? 'release_date.asc' : 'primary_release_date.asc',
      maxResults: 40,
      maxPages: 4,
    });

    if (!stateStore.isMonitorInitialized()) {
      stateStore.markMonitorInitialized(upcomingMovies.map(m => m.id));
      console.log(`[Monitor] Baseline inizializzata con ${upcomingMovies.length} film.`);
    } else {
      const newUpcoming = upcomingMovies.filter(
        m => !stateStore.hasNotified(m.id) && !alertedThisCycle.has(m.id),
      );

      for (const movie of newUpcoming) {
        const isToday = movie.release_date === today && !isItalyOnly;
        const { ok, releaseDate } = await sendMovieAlert({
          movieId: movie.id,
          movie,
          regionCode,
          notifyRegionKey: notifyRegion,
          scopeLabel,
          isReleaseDay: isToday,
        });

        if (ok) {
          stateStore.markNotified(movie.id);
          if (releaseDate === today) {
            stateStore.markReleaseDayNotified(movie.id);
          }
          alertedThisCycle.add(movie.id);
        }
        await new Promise(resolve => setTimeout(resolve, 400));
      }
    }

    // 3. Avviso dedicato il giorno stesso dell'uscita (releaseDate === today)
    const todayCandidates = await tmdb.collectCinemaMovies({
      dateGte: today,
      dateLte: today,
      region: regionCode || undefined,
      sortBy: isItalyOnly ? 'release_date.asc' : 'primary_release_date.asc',
      maxResults: 25,
      maxPages: 2,
    });

    for (const movie of todayCandidates) {
      if (stateStore.hasReleaseDayNotified(movie.id) || alertedThisCycle.has(movie.id)) {
        continue;
      }

      let effectiveReleaseDate = movie.release_date;
      if (regionCode) {
        try {
          const details = await tmdb.fetchMovieDetails(movie.id);
          effectiveReleaseDate = extractRegionalReleaseDate(details, regionCode, movie.release_date);
        } catch {
          effectiveReleaseDate = movie.release_date;
        }
      }

      if (effectiveReleaseDate !== today) continue;

      const { ok } = await sendMovieAlert({
        movieId: movie.id,
        movie,
        regionCode,
        notifyRegionKey: notifyRegion,
        scopeLabel,
        isReleaseDay: true,
      });

      if (ok) {
        stateStore.markReleaseDayNotified(movie.id);
        stateStore.markNotified(movie.id);
        alertedThisCycle.add(movie.id);
      }
      await new Promise(resolve => setTimeout(resolve, 400));
    }

    return true;
  } catch (err) {
    console.error('[Monitor] Errore durante il controllo automatico:', err);
    return false;
  } finally {
    isCheckingBackground = false;
  }
}

async function seedMonitorBaselineIfNeeded() {
  if (stateStore.isMonitorInitialized() || !TMDB_API_KEY) return;
  try {
    const today = getTodayIso(new Date(), BOT_TIMEZONE);
    const horizon = addDaysIso(NOTIFY_WINDOW_DAYS, new Date(), BOT_TIMEZONE);
    const notifyRegion = stateStore.getNotifyRegion();
    const isItalyOnly = notifyRegion === 'IT';
    const upcomingMovies = await tmdb.collectCinemaMovies({
      dateGte: today,
      dateLte: horizon,
      region: isItalyOnly ? 'IT' : undefined,
      sortBy: isItalyOnly ? 'release_date.asc' : 'primary_release_date.asc',
      maxResults: 40,
      maxPages: 4,
    });
    stateStore.markMonitorInitialized(upcomingMovies.map(m => m.id));
    console.log(`[Monitor] Baseline iniziale salvata (${upcomingMovies.length} film).`);
  } catch (err) {
    console.error('[Monitor] Errore inizializzazione baseline:', err.message);
  }
}

async function runScheduledDailyTick() {
  if (!stateStore.isMonitorInitialized()) {
    await seedMonitorBaselineIfNeeded();
  }

  const { date: todayLocal, totalMinutes } = getZonedDateTimeParts(new Date(), BOT_TIMEZONE);
  if (stateStore.getLastDailyRunDate() === todayLocal) return;

  const { hour, minute } = stateStore.getNotifyTime();
  const targetMinutes = hour * 60 + minute;
  if (totalMinutes < targetMinutes) return;

  const completed = await runBackgroundReleaseCheck();
  if (completed) {
    stateStore.setLastDailyRunDate(todayLocal);
    console.log(`[Monitor] Invio giornaliero completato per ${todayLocal} (orario impostato ${formatNotificationTime(hour, minute)}).`);
  }
}

// --- WEBHOOK ---

app.post('/webhook', async (req, res) => {
  res.sendStatus(200);

  try {
    if (req.body?.callback_query) {
      const cb = req.body.callback_query;
      const chatId = String(cb.message?.chat?.id || '');
      if (chatId !== MY_CHAT_ID) return;

      const data = cb.data || '';

      if (data === 'noop') {
        await tgApi('answerCallbackQuery', { callback_query_id: cb.id });
        return;
      }

      if (data.startsWith('slide_')) {
        const [, sessionId, idxStr] = data.split('_');
        await handleSlideNavigation(cb, sessionId, parseInt(idxStr, 10));
        return;
      }

      if (data.startsWith('scol_')) {
        const [, sessionId, idxStr] = data.split('_');
        await handleSliderCollectionToggle(cb, sessionId, parseInt(idxStr, 10));
        return;
      }

      if (data.startsWith('mcol_')) {
        const [, movieId, region = 'GLOBAL', fallbackDate = ''] = data.split('_');
        await handleCardCollectionToggle(cb, movieId, region, fallbackDate);
        return;
      }

      await tgApi('answerCallbackQuery', { callback_query_id: cb.id });

      if (data.startsWith('info_')) {
        const [, movieId, region = 'GLOBAL', fallbackDate = ''] = data.split('_');
        await sendMovieFullDetails(chatId, movieId, region, fallbackDate);
      } else if (data.startsWith('country_')) {
        const code = data.replace('country_', '');
        const country = resolveCountry(code);
        if (country) await handleCountryReleasesCommand(chatId, country);
      } else if (data.startsWith('todaycountry_')) {
        const code = data.replace('todaycountry_', '');
        const country = resolveCountry(code);
        if (country) await sendTodayReleases(chatId, country);
      } else if (data.startsWith('notify_')) {
        const mode = data.replace('notify_', '');
        stateStore.setNotifyRegion(mode);
        const payload = buildNotifySettingsPayload();
        await tgApi('editMessageText', {
          chat_id: chatId,
          message_id: cb.message.message_id,
          text: payload.text,
          parse_mode: 'HTML',
          reply_markup: payload.reply_markup,
        });
      } else if (data.startsWith('time_')) {
        const [, hStr, mStr] = data.split('_');
        stateStore.setNotifyTime(Number(hStr), Number(mStr));
        const payload = buildTimeSettingsPayload();
        await tgApi('editMessageText', {
          chat_id: chatId,
          message_id: cb.message.message_id,
          text: payload.text,
          parse_mode: 'HTML',
          reply_markup: payload.reply_markup,
        });
      } else if (data === 'cmd_uscite') {
        await handleUsciteCommand(chatId);
      } else if (data === 'cmd_italia') {
        await handleCountryReleasesCommand(chatId, resolveCountry('IT'));
      } else if (data === 'cmd_oggi') {
        await handleOggiCommand(chatId, '');
      } else if (data === 'cmd_collezione') {
        await handleCollezioneCommand(chatId);
      } else if (data === 'close_msg') {
        await tgApi('deleteMessage', {
          chat_id: chatId,
          message_id: cb.message.message_id,
        });
      }
      return;
    }

    const message = req.body?.message;
    if (!message?.text) return;

    const chatId = String(message.chat.id);
    if (chatId !== MY_CHAT_ID) return;

    stateStore.trackMessage(chatId, message.message_id, (message.date || Date.now() / 1000) * 1000);

    const rawText = message.text.trim();
    const [rawCmd, ...argParts] = rawText.split(/\s+/);
    const cmd = rawCmd.split('@')[0].toLowerCase();
    const arg = argParts.join(' ').trim();

    if (cmd === '/start') {
      await handleStartCommand(chatId);
    } else if (cmd === '/uscite') {
      await handleUsciteCommand(chatId);
    } else if (cmd === '/oggi') {
      await handleOggiCommand(chatId, arg);
    } else if (cmd === '/oggi_ita') {
      await handleOggiCommand(chatId, 'ita');
    } else if (cmd === '/italia') {
      const italy = resolveCountry('IT');
      await handleCountryReleasesCommand(chatId, italy);
    } else if (cmd === '/nazione') {
      await handleNazioneCommand(chatId, arg);
    } else if (cmd === '/questanno') {
      await handleQuestAnnoCommand(chatId);
    } else if (cmd === '/futuro') {
      await handleFuturoCommand(chatId);
    } else if (cmd === '/collezione') {
      await handleCollezioneCommand(chatId);
    } else if (cmd === '/pulisci') {
      await handlePulisciCommand(chatId, message.message_id);
    } else if (cmd === '/notifiche') {
      await handleNotificheCommand(chatId, arg);
    } else if (cmd === '/ora' || cmd === '/orario') {
      await handleOraCommand(chatId, arg);
    } else {
      await handleComandiCommand(chatId);
    }
  } catch (err) {
    console.error('Errore webhook:', err);
  }
});

app.get('/health', (_req, res) => res.status(200).send('OK'));

// --- AVVIO SERVER ---

async function registerBotCommands() {
  if (!TELEGRAM_BOT_TOKEN) return;
  await tgApi('setMyCommands', {
    commands: [
      { command: 'start', description: 'Introduzione e guida completa del bot' },
      { command: 'uscite', description: `Uscite cinema & streaming (prossimi ${NOTIFY_WINDOW_DAYS} giorni)` },
      { command: 'oggi', description: 'Film in uscita oggi (es. /oggi, /oggi ita, /oggi JP)' },
      { command: 'italia', description: 'Tutte le uscite in Italia (cinema e streaming)' },
      { command: 'nazione', description: 'Uscite per nazione (es. /nazione JP)' },
      { command: 'questanno', description: 'Uscite rimanenti quest’anno' },
      { command: 'futuro', description: 'Film annunciati per i prossimi anni' },
      { command: 'collezione', description: 'I tuoi film salvati con avviso all’uscita' },
      { command: 'notifiche', description: 'Notifiche automatiche (Mondo / Italia)' },
      { command: 'ora', description: 'Orario invio notifiche (default 09:00)' },
      { command: 'pulisci', description: 'Pulisce i messaggi recenti della chat' },
      { command: 'comandi', description: 'Mostra la guida completa dei comandi' },
    ],
  });
}

app.listen(PORT, async () => {
  console.log(`Server attivo sulla porta ${PORT}`);

  if (TELEGRAM_BOT_TOKEN) {
    await registerBotCommands();
  }

  if (PUBLIC_URL && TELEGRAM_BOT_TOKEN) {
    const hook = await tgApi('setWebhook', { url: `${PUBLIC_URL}/webhook` });
    console.log('Webhook registrato:', hook);
  }

  setTimeout(() => {
    runScheduledDailyTick();
  }, 5000);
  setInterval(() => {
    runScheduledDailyTick();
  }, 60 * 1000);
});
