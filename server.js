import express from 'express';

const app = express();
app.use(express.json());

const PORT = process.env.PORT || 3000;
const TMDB_API_KEY = process.env.TMDB_API_KEY;
const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const MY_CHAT_ID = String(process.env.TELEGRAM_CHAT_ID);
const PUBLIC_URL = process.env.PUBLIC_URL;

// Tiene traccia dei film già mostrati con /uscite per evitare doppioni nella sessione
const seenMovieIds = new Set();

// --- HELPER TELEGRAM ---

function escapeMd(text) {
  return String(text || '').replace(/[_*[\]()~`>#+\-=|{}.!]/g, '\\$&');
}

async function tgApi(method, body) {
  const res = await fetch(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return res.json();
}

// --- CHIAMATE API TMDB ---

async function fetchCinemaAnimation({ dateGte, dateLte, page = 1, sortBy = 'primary_release_date.asc' }) {
  const url = new URL('https://api.themoviedb.org/3/discover/movie');
  url.searchParams.set('api_key', TMDB_API_KEY);
  url.searchParams.set('with_genres', '16');           // Genere: Animazione
  url.searchParams.set('with_release_type', '2|3');    // Solo uscita al cinema
  url.searchParams.set('with_runtime.gte', '45');      // Esclude corti sotto i 45 min
  url.searchParams.set('language', 'it-IT');
  url.searchParams.set('sort_by', sortBy);
  url.searchParams.set('page', String(page));

  // Usa primary_release_date per evitare riedizioni o vecchi film
  if (dateGte) url.searchParams.set('primary_release_date.gte', dateGte);
  if (dateLte) url.searchParams.set('primary_release_date.lte', dateLte);

  const res = await fetch(url);
  if (!res.ok) throw new Error(`TMDb HTTP ${res.status}`);
  const data = await res.json();

  // Filtro aggiuntivo lato server per garantire date coerenti
  if (data.results) {
    data.results = data.results.filter(m => {
      if (!m.release_date) return false;
      if (dateGte && m.release_date < dateGte) return false;
      if (dateLte && m.release_date > dateLte) return false;
      return true;
    });
  }

  return data;
}

async function fetchMovieDetails(movieId) {
  const url = new URL(`https://api.themoviedb.org/3/movie/${movieId}`);
  url.searchParams.set('api_key', TMDB_API_KEY);
  url.searchParams.set('language', 'it-IT');
  url.searchParams.set('append_to_response', 'credits,videos');

  const res = await fetch(url);
  if (!res.ok) throw new Error(`TMDb Detail HTTP ${res.status}`);
  return res.json();
}

// --- LOGICA COMANDO /uscite (RICERCA MANUALE IMMEDIATA) ---

async function checkUpcomingReleasesOnDemand(chatId, forceAll = false) {
  const today = new Date().toISOString().split('T')[0];
  // Finestra di 60 giorni da oggi (modificabile a piacere, es. 90 o 120)
  const horizon = new Date(Date.now() + 60 * 86400000).toISOString().split('T')[0];

  const data = await fetchCinemaAnimation({
    dateGte: today,
    dateLte: horizon,
    sortBy: 'primary_release_date.asc',
  });

  const movies = (data.results || []).filter(m => forceAll || !seenMovieIds.has(m.id));

  if (!movies.length) {
    await tgApi('sendMessage', {
      chat_id: chatId,
      text:
        `✅ Nessun *nuovo* film d'animazione in uscita al cinema nei prossimi 60 giorni\\.\n\n` +
        `_Scrivi \`/uscite tutto\` se vuoi rivedere anche quelli già mostrati\\._`,
      parse_mode: 'MarkdownV2',
    });
    return;
  }

  await tgApi('sendMessage', {
    chat_id: chatId,
    text: `🔎 Trovati *${movies.length}* film d'animazione in arrivo al cinema:`,
    parse_mode: 'MarkdownV2',
  });

  for (const movie of movies) {
    seenMovieIds.add(movie.id);

    const title = escapeMd(movie.title || movie.original_title);
    const date = escapeMd(movie.release_date || 'Da definire');
    const lang = escapeMd((movie.original_language || 'N/D').toUpperCase());

    const caption =
      `🎟️ *In uscita al cinema*\n\n` +
      `🎬 *${title}*\n` +
      `📅 *Data:* ${date}\n` +
      `🌐 *Lingua orig\\.:* ${lang}`;

    const replyMarkup = {
      inline_keyboard: [
        [{ text: '📋 Scheda completa e Trailer', callback_data: `info_${movie.id}` }]
      ]
    };

    if (movie.poster_path) {
      await tgApi('sendPhoto', {
        chat_id: chatId,
        photo: `https://image.tmdb.org/t/p/w500${movie.poster_path}`,
        caption,
        parse_mode: 'MarkdownV2',
        reply_markup: replyMarkup,
      });
    } else {
      await tgApi('sendMessage', {
        chat_id: chatId,
        text: caption,
        parse_mode: 'MarkdownV2',
        reply_markup: replyMarkup,
      });
    }

    // Pausa di 300ms per rispettare i rate limit di Telegram
    await new Promise(r => setTimeout(r, 300));
  }
}

// --- LOGICA COMANDI /questanno E /futuro ---

async function sendCatalogList(chatId, mode, page = 1) {
  const today = new Date().toISOString().split('T')[0];
  const currentYear = new Date().getFullYear();

  const isFutureYears = mode === 'futuro';
  const dateGte = isFutureYears ? `${currentYear + 1}-01-01` : today;
  const dateLte = isFutureYears ? undefined : `${currentYear}-12-31`;
  const sortBy = isFutureYears ? 'popularity.desc' : 'primary_release_date.asc';

  const data = await fetchCinemaAnimation({ dateGte, dateLte, page, sortBy });
  const movies = (data.results || []).slice(0, 8);

  if (!movies.length) {
    await tgApi('sendMessage', {
      chat_id: chatId,
      text: 'Nessun film d\'animazione trovato per questo periodo\\.',
      parse_mode: 'MarkdownV2',
    });
    return;
  }

  const header = isFutureYears
    ? `🔮 *Uscite al cinema dal ${currentYear + 1} in poi* \\(Pag\\. ${page}/${data.total_pages}\\)`
    : `📅 *Uscite al cinema rimanenti nel ${currentYear}* \\(Pag\\. ${page}/${data.total_pages}\\)`;

  const listText = movies.map((m, i) => {
    const t = escapeMd(m.title || m.original_title);
    const d = escapeMd(m.release_date || 'N/D');
    return `${i + 1}\\. *${t}* — \`${d}\``;
  }).join('\n');

  const movieButtons = movies.map((m, i) => ({
    text: `ℹ️ ${i + 1}`,
    callback_data: `info_${m.id}`,
  }));

  const keyboard = [
    movieButtons.slice(0, 4),
    movieButtons.slice(4, 8),
  ].filter(row => row.length > 0);

  if (page < data.total_pages) {
    keyboard.push([{ text: 'Pagina successiva ➡️', callback_data: `page_${mode}_${page + 1}` }]);
  }

  await tgApi('sendMessage', {
    chat_id: chatId,
    text: `${header}\n\n${listText}\n\n_Premi un numero per aprire la scheda completa:_`,
    parse_mode: 'MarkdownV2',
    reply_markup: { inline_keyboard: keyboard },
  });
}

// --- SCHEDA DETTAGLIATA AL CLICK DEL PULSANTE ---

async function sendMovieFullDetails(chatId, movieId) {
  const m = await fetchMovieDetails(movieId);

  const title = escapeMd(m.title);
  const origTitle = m.original_title !== m.title ? `\n🇺🇸 *Titolo orig\\.:* ${escapeMd(m.original_title)}` : '';
  const releaseDate = escapeMd(m.release_date || 'N/D');
  const runtime = m.runtime ? `${m.runtime} min` : 'N/D';
  const status = escapeMd(m.status || 'N/D');

  const directors = (m.credits?.crew || [])
    .filter(p => p.job === 'Director')
    .map(p => p.name)
    .join(', ') || 'N/D';

  const studios = (m.production_companies || [])
    .slice(0, 3)
    .map(c => c.name)
    .join(', ') || 'N/D';

  const countries = (m.production_countries || [])
    .map(c => c.iso_3166_1)
    .join(', ') || 'N/D';

  const videos = m.videos?.results || [];
  const trailer =
    videos.find(v => v.site === 'YouTube' && v.type === 'Trailer') ||
    videos.find(v => v.site === 'YouTube');
  const trailerLine = trailer
    ? `\n▶️ [Guarda il Trailer su YouTube](https://www.youtube.com/watch?v=${trailer.key})`
    : '';

  const overview = m.overview
    ? escapeMd(m.overview)
    : '_Nessuna sinossi in italiano ancora disponibile\\._';

  const text =
    `🎬 *${title}*${origTitle}\n\n` +
    `📅 *Uscita cinema:* ${releaseDate} \\(${status}\\)\n` +
    `⏱️ *Durata:* ${escapeMd(runtime)}\n` +
    `🎥 *Regia:* ${escapeMd(directors)}\n` +
    `🏢 *Studio:* ${escapeMd(studios)}\n` +
    `🌍 *Paese:* ${escapeMd(countries)}\n` +
    `🔗 [Apri su TMDb](https://www.themoviedb.org/movie/${m.id})${trailerLine}\n\n` +
    `📖 *Trama:*\n${overview}`;

  await tgApi('sendMessage', {
    chat_id: chatId,
    text,
    parse_mode: 'MarkdownV2',
    disable_web_page_preview: false,
  });
}

// --- ENDPOINT WEBHOOK ---

app.post('/webhook', async (req, res) => {
  res.sendStatus(200);

  try {
    // 1. Click su un pulsante inline
    if (req.body?.callback_query) {
      const cb = req.body.callback_query;
      const chatId = String(cb.message.chat.id);
      if (chatId !== MY_CHAT_ID) return;

      await tgApi('answerCallbackQuery', { callback_query_id: cb.id });

      const data = cb.data || '';
      if (data.startsWith('info_')) {
        await sendMovieFullDetails(chatId, data.replace('info_', ''));
      } else if (data.startsWith('page_')) {
        const [, mode, pageStr] = data.split('_');
        await sendCatalogList(chatId, mode, parseInt(pageStr, 10));
      }
      return;
    }

    // 2. Comandi testuali
    const message = req.body?.message;
    if (!message?.text) return;

    const chatId = String(message.chat.id);
    if (chatId !== MY_CHAT_ID) return;

    const text = message.text.trim().toLowerCase();

    if (text.startsWith('/uscite')) {
      const forceAll = text.includes('tutto');
      await checkUpcomingReleasesOnDemand(chatId, forceAll);
    } else if (text.startsWith('/questanno')) {
      await sendCatalogList(chatId, 'questanno', 1);
    } else if (text.startsWith('/futuro')) {
      await sendCatalogList(chatId, 'futuro', 1);
    } else {
      await tgApi('sendMessage', {
        chat_id: chatId,
        text:
          `*Comandi disponibili:*\n\n` +
          `• \`/uscite\` — Controlla subito i nuovi film d'animazione in arrivo al cinema \\(usa \`/uscite tutto\` per rivederli tutti\\)\n` +
          `• \`/questanno\` — Elenco completo delle uscite rimanenti nell'anno corrente\n` +
          `• \`/futuro\` — Film annunciati al cinema per i prossimi anni`,
        parse_mode: 'MarkdownV2',
      });
    }
  } catch (err) {
    console.error('Errore webhook:', err);
  }
});

app.get('/health', (_req, res) => res.status(200).send('OK'));

// --- AVVIO SERVER ---

app.listen(PORT, async () => {
  console.log(`Server attivo sulla porta ${PORT}`);
  if (PUBLIC_URL) {
    const hook = await tgApi('setWebhook', { url: `${PUBLIC_URL}/webhook` });
    console.log('Webhook registrato:', hook);
  }
});