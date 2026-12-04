import crypto from 'node:crypto';
import fs from 'node:fs';
import express from 'express';
import { POPULAR_COUNTRIES, formatCountryList, resolveCountry } from './src/countries.js';
import {
  addDaysIso,
  buildDetailCaption,
  buildNotificationCaption,
  buildSlideCaption,
  escapeHtml,
  getDisplayTitle,
  getTodayIso,
} from './src/format.js';
import { createStateStore } from './src/state.js';
import {
  createTmdbClient,
  extractDirectors,
  extractRegionalReleaseDate,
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
const CHECK_INTERVAL_MINUTES = Number(process.env.CHECK_INTERVAL_MINUTES || 240);

const app = express();
app.use(express.json());

const stateStore = createStateStore();
const tmdb = createTmdbClient(TMDB_API_KEY);

let isCheckingBackground = false;

// --- HELPER TELEGRAM ---

async function tgApi(method, body) {
  const res = await fetch(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const json = await res.json();
  if (!json.ok && !String(json.description || '').includes('message is not modified')) {
    console.error(`Telegram API ${method} errore:`, json.description || json);
  }
  return json;
}

function buildInfoCallbackData(movieId, region, releaseDate) {
  const safeRegion = region || 'GLOBAL';
  const safeDate = releaseDate || '';
  return `info_${movieId}_${safeRegion}_${safeDate}`;
}

function buildSliderKeyboard(sessionId, index, total, movie, region, releaseDate) {
  const rows = [];
  if (total > 1) {
    const prevIndex = (index - 1 + total) % total;
    const nextIndex = (index + 1) % total;
    rows.push([
      { text: '⬅️ Prec.', callback_data: `slide_${sessionId}_${prevIndex}` },
      { text: `🎞 ${index + 1} / ${total}`, callback_data: 'noop' },
      { text: 'Succ. ➡️', callback_data: `slide_${sessionId}_${nextIndex}` },
    ]);
  }
  rows.push([
    {
      text: '📋 Scheda completa e Trailer',
      callback_data: buildInfoCallbackData(movie.id, region, releaseDate),
    },
  ]);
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

  const releaseDate = extractRegionalReleaseDate(
    details,
    session.region,
    movie.release_date,
  );
  const caption = buildSlideCaption({
    badge: session.badge,
    title: getDisplayTitle(details || movie),
    originalTitle: details?.original_title || movie.original_title,
    releaseDate,
    studios: extractStudios(details),
    countriesText: details ? formatCountryList(details.production_countries) : '',
    regionLabel: session.regionLabel,
  });

  const imageUrl = getBestImageUrl(details || movie, 'w780');
  const replyMarkup = buildSliderKeyboard(
    session.id,
    index,
    session.movies.length,
    movie,
    session.region,
    releaseDate,
  );

  return { caption, imageUrl, replyMarkup };
}

// --- SLIDER INTERATTIVO ---

async function sendMovieSlider({ chatId, movies, badge, region = null, regionLabel = null, emptyMessage }) {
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
    release_date: m.release_date,
    poster_path: m.poster_path,
    backdrop_path: m.backdrop_path,
  }));

  const session = {
    id: sessionId,
    badge,
    region,
    regionLabel,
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
  const { caption, imageUrl, replyMarkup } = await prepareSlidePayload(session, safeIndex);
  prefetchAdjacentSlides(session.movies, safeIndex);

  const wasPhoto = Boolean(cb.message.photo?.length);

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
    // Cambio tra messaggio con foto e messaggio solo testo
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

// --- SCHEDA DETTAGLIATA ---

async function sendMovieFullDetails(chatId, movieId, region = 'GLOBAL', fallbackDate = '') {
  const details = await tmdb.fetchMovieDetails(movieId);
  const trailerUrl = extractTrailerUrl(details);
  const normalizedRegion = region && region !== 'GLOBAL' ? region : null;
  const resolvedCountry = normalizedRegion ? resolveCountry(normalizedRegion) : null;
  const releaseDate = extractRegionalReleaseDate(details, normalizedRegion, fallbackDate);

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
    overview: details.overview,
    hasTrailer: Boolean(trailerUrl),
  });

  const actionRow = [];
  if (trailerUrl) {
    actionRow.push({ text: '▶️ Guarda il Trailer', url: trailerUrl });
  }
  actionRow.push({
    text: '🌐 Apri su TMDb',
    url: `https://www.themoviedb.org/movie/${details.id}`,
  });

  const replyMarkup = {
    inline_keyboard: [
      actionRow,
      [{ text: '✖️ Chiudi scheda', callback_data: 'close_msg' }],
    ],
  };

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
    badge: `🌍 <b>USCITE AL CINEMA</b> · <i>Prossimi ${NOTIFY_WINDOW_DAYS} giorni</i>`,
    emptyMessage:
      `✅ Nessun film d'animazione in uscita al cinema nei prossimi ${NOTIFY_WINDOW_DAYS} giorni.`,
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
    badge: `${country.flag} <b>SALE DI ${escapeHtml(country.name.toUpperCase())}</b> · <i>Tutte le uscite</i>`,
    region: country.code,
    regionLabel: country.code,
    emptyMessage:
      `${country.flag} Nessun film d'animazione trovato attualmente in uscita nelle sale in <b>${escapeHtml(country.name)}</b>.`,
  });
}

async function handleNazioneCommand(chatId, arg) {
  if (!arg) {
    const buttons = POPULAR_COUNTRIES.map(c => ({
      text: `${c.flag} ${c.name}`,
      callback_data: `country_${c.code}`,
    }));
    const keyboard = [];
    for (let i = 0; i < buttons.length; i += 2) {
      keyboard.push(buttons.slice(i, i + 2));
    }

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
      reply_markup: { inline_keyboard: keyboard },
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

async function handleNotificheCommand(chatId, arg) {
  const normalized = arg.trim().toLowerCase();
  if (normalized === 'italia' || normalized === 'it') {
    stateStore.setNotifyRegion('IT');
  } else if (normalized === 'mondo' || normalized === 'global' || normalized === 'tutto') {
    stateStore.setNotifyRegion('GLOBAL');
  }

  const current = stateStore.getNotifyRegion();
  const label = current === 'IT' ? '🇮🇹 Solo uscite nelle sale italiane' : '🌍 Tutto il mondo';

  await tgApi('sendMessage', {
    chat_id: chatId,
    text:
      `🔔 <b>Notifiche automatiche in background</b>\n\n` +
      `• <b>Ambito attivo:</b> ${label}\n` +
      `• <b>Finestra monitorata:</b> prossimi ${NOTIFY_WINDOW_DAYS} giorni\n` +
      `• <b>Frequenza controllo:</b> ogni ${CHECK_INTERVAL_MINUTES} minuti\n\n` +
      `<i>Scegli quali uscite vuoi ricevere automaticamente:</i>`,
    parse_mode: 'HTML',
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
  });
}

async function handleComandiCommand(chatId) {
  const notifyLabel = stateStore.getNotifyRegion() === 'IT' ? '🇮🇹 Solo Italia' : '🌍 Tutto il mondo';
  await tgApi('sendMessage', {
    chat_id: chatId,
    text:
      `🎬 <b>Animation Cinema Bot — Comandi</b>\n\n` +
      `<blockquote>` +
      `🎟 <b>/uscite</b> — Slider dei film d'animazione in uscita nei prossimi ${NOTIFY_WINDOW_DAYS} giorni\n` +
      `🇮🇹 <b>/italia</b> — Tutti i film d'animazione in uscita nelle sale italiane\n` +
      `🌍 <b>/nazione</b> <i>&lt;paese&gt;</i> — Film in uscita in una specifica nazione (es. <code>/nazione JP</code> o <code>/nazione Francia</code>)\n` +
      `📅 <b>/questanno</b> — Slider delle uscite rimanenti nell'anno corrente\n` +
      `🔮 <b>/futuro</b> — Film d'animazione annunciati per i prossimi anni\n` +
      `🔔 <b>/notifiche</b> — Scegli se ricevere avvisi automatici per il mondo o solo per l'Italia (attivo: ${notifyLabel})\n` +
      `📖 <b>/comandi</b> — Mostra questo elenco` +
      `</blockquote>\n\n` +
      `✨ <i>Il bot controlla automaticamente in background ogni ${CHECK_INTERVAL_MINUTES} min i nuovi film in uscita entro ${NOTIFY_WINDOW_DAYS} giorni e filtra automaticamente i titoli non leggibili in alfabeto latino.</i>`,
    parse_mode: 'HTML',
  });
}

// --- CONTROLLO AUTOMATICO IN BACKGROUND ---

async function runBackgroundReleaseCheck() {
  if (isCheckingBackground || !MY_CHAT_ID || !TMDB_API_KEY || !TELEGRAM_BOT_TOKEN) return;
  isCheckingBackground = true;

  try {
    const today = getTodayIso();
    const horizon = addDaysIso(NOTIFY_WINDOW_DAYS);
    const notifyRegion = stateStore.getNotifyRegion();
    const isItalyOnly = notifyRegion === 'IT';

    const movies = await tmdb.collectCinemaMovies({
      dateGte: today,
      dateLte: horizon,
      region: isItalyOnly ? 'IT' : undefined,
      sortBy: isItalyOnly ? 'release_date.asc' : 'primary_release_date.asc',
      maxResults: 40,
      maxPages: 4,
    });

    if (!stateStore.isMonitorInitialized()) {
      stateStore.markMonitorInitialized(movies.map(m => m.id));
      console.log(`[Monitor] Baseline inizializzata con ${movies.length} film.`);
      return;
    }

    const newMovies = movies.filter(m => !stateStore.hasNotified(m.id));
    if (!newMovies.length) return;

    console.log(`[Monitor] Trovati ${newMovies.length} nuovi film d'animazione in uscita.`);

    for (const movie of newMovies) {
      let details = null;
      try {
        details = await tmdb.fetchMovieDetails(movie.id);
      } catch (err) {
        console.error(`[Monitor] Dettagli falliti per ${movie.id}:`, err.message);
      }

      const regionCode = isItalyOnly ? 'IT' : null;
      const releaseDate = extractRegionalReleaseDate(details, regionCode, movie.release_date);
      const trailerUrl = extractTrailerUrl(details);

      const caption = buildNotificationCaption({
        title: getDisplayTitle(details || movie),
        releaseDate,
        studios: extractStudios(details),
        countriesText: details ? formatCountryList(details.production_countries) : '',
        scopeLabel: isItalyOnly ? '🇮🇹 Sale italiane' : '🌍 Cinema nel mondo',
      });

      const buttons = [
        [
          {
            text: '📋 Scheda completa e Trailer',
            callback_data: buildInfoCallbackData(movie.id, notifyRegion, releaseDate),
          },
        ],
      ];
      if (trailerUrl) {
        buttons.push([{ text: '▶️ Guarda subito il Trailer', url: trailerUrl }]);
      }

      const imageUrl = getBestImageUrl(details || movie, 'w780');
      const result = imageUrl
        ? await tgApi('sendPhoto', {
            chat_id: MY_CHAT_ID,
            photo: imageUrl,
            caption,
            parse_mode: 'HTML',
            reply_markup: { inline_keyboard: buttons },
          })
        : await tgApi('sendMessage', {
            chat_id: MY_CHAT_ID,
            text: caption,
            parse_mode: 'HTML',
            reply_markup: { inline_keyboard: buttons },
          });

      if (result?.ok) {
        stateStore.markNotified(movie.id);
      }

      await new Promise(resolve => setTimeout(resolve, 400));
    }
  } catch (err) {
    console.error('[Monitor] Errore durante il controllo automatico:', err);
  } finally {
    isCheckingBackground = false;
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

      await tgApi('answerCallbackQuery', { callback_query_id: cb.id });

      if (data.startsWith('info_')) {
        const [, movieId, region = 'GLOBAL', fallbackDate = ''] = data.split('_');
        await sendMovieFullDetails(chatId, movieId, region, fallbackDate);
      } else if (data.startsWith('country_')) {
        const code = data.replace('country_', '');
        const country = resolveCountry(code);
        if (country) await handleCountryReleasesCommand(chatId, country);
      } else if (data.startsWith('notify_')) {
        const mode = data.replace('notify_', '');
        const updated = stateStore.setNotifyRegion(mode);
        const label = updated === 'IT' ? '🇮🇹 Solo uscite nelle sale italiane' : '🌍 Tutto il mondo';
        await tgApi('editMessageText', {
          chat_id: chatId,
          message_id: cb.message.message_id,
          text:
            `🔔 <b>Notifiche automatiche aggiornate!</b>\n\n` +
            `• <b>Ambito attivo:</b> ${label}\n` +
            `• <b>Finestra monitorata:</b> prossimi ${NOTIFY_WINDOW_DAYS} giorni\n` +
            `• <b>Frequenza controllo:</b> ogni ${CHECK_INTERVAL_MINUTES} minuti`,
          parse_mode: 'HTML',
          reply_markup: {
            inline_keyboard: [
              [
                {
                  text: `${updated === 'GLOBAL' ? '✅ ' : ''}🌍 Tutto il mondo`,
                  callback_data: 'notify_GLOBAL',
                },
                {
                  text: `${updated === 'IT' ? '✅ ' : ''}🇮🇹 Solo Italia`,
                  callback_data: 'notify_IT',
                },
              ],
            ],
          },
        });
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

    const rawText = message.text.trim();
    const [rawCmd, ...argParts] = rawText.split(/\s+/);
    const cmd = rawCmd.split('@')[0].toLowerCase();
    const arg = argParts.join(' ').trim();

    if (cmd === '/uscite') {
      await handleUsciteCommand(chatId);
    } else if (cmd === '/italia') {
      const italy = resolveCountry('IT');
      await handleCountryReleasesCommand(chatId, italy);
    } else if (cmd === '/nazione') {
      await handleNazioneCommand(chatId, arg);
    } else if (cmd === '/questanno') {
      await handleQuestAnnoCommand(chatId);
    } else if (cmd === '/futuro') {
      await handleFuturoCommand(chatId);
    } else if (cmd === '/notifiche') {
      await handleNotificheCommand(chatId, arg);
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
      { command: 'uscite', description: `Slider uscite cinema (prossimi ${NOTIFY_WINDOW_DAYS} giorni)` },
      { command: 'italia', description: 'Film d’animazione in uscita nelle sale italiane' },
      { command: 'nazione', description: 'Film in uscita per nazione (es. /nazione JP)' },
      { command: 'questanno', description: 'Uscite al cinema rimanenti quest’anno' },
      { command: 'futuro', description: 'Film d’animazione annunciati per i prossimi anni' },
      { command: 'notifiche', description: 'Imposta notifiche automatiche (Mondo / Italia)' },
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

  const intervalMs = Math.max(15, CHECK_INTERVAL_MINUTES) * 60 * 1000;
  setTimeout(() => {
    runBackgroundReleaseCheck();
  }, 8000);
  setInterval(() => {
    runBackgroundReleaseCheck();
  }, intervalMs);
});
