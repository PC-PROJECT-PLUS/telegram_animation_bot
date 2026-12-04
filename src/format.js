const DATE_FORMATTER = new Intl.DateTimeFormat('it-IT', {
  day: 'numeric',
  month: 'long',
  year: 'numeric',
  timeZone: 'UTC',
});

const NON_LATIN_LETTER_RE = /\p{L}/gu;
const LATIN_SCRIPT_RE = /\p{Script=Latin}/u;
const HAS_LATIN_OR_DIGIT_RE = /[\p{Script=Latin}\p{N}]/u;

export function escapeHtml(text) {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/**
 * Restituisce true se il titolo è leggibile in alfabeto latino
 * (esclude titoli in arabo, coreano, giapponese, cinese, cirillico, ecc.).
 */
export function isReadableTitle(title) {
  const clean = String(title ?? '').trim();
  if (!clean || clean.includes('\uFFFD')) return false;
  if (!HAS_LATIN_OR_DIGIT_RE.test(clean)) return false;

  const letters = clean.match(NON_LATIN_LETTER_RE);
  if (!letters) return true; // es. titoli numerici come "9"
  return letters.every(ch => LATIN_SCRIPT_RE.test(ch));
}

export function getDisplayTitle(movie) {
  return String(movie?.title || movie?.original_title || '').trim();
}

export function getTodayIso(now = new Date(), timeZone = 'Europe/Rome') {
  return getZonedDateTimeParts(now, timeZone).date;
}

export function addDaysIso(days, now = new Date(), timeZone = 'Europe/Rome') {
  const baseDate = getTodayIso(now, timeZone);
  const [y, m, d] = baseDate.split('-').map(Number);
  const target = new Date(Date.UTC(y, m - 1, d) + days * 86400000);
  return target.toISOString().slice(0, 10);
}

export function getZonedDateTimeParts(now = new Date(), timeZone = 'Europe/Rome') {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(now);

  const map = Object.fromEntries(parts.map(p => [p.type, p.value]));
  const hour = Number(map.hour);
  const minute = Number(map.minute);
  return {
    date: `${map.year}-${map.month}-${map.day}`,
    hour,
    minute,
    totalMinutes: hour * 60 + minute,
  };
}

export function parseNotificationTime(input) {
  const clean = String(input ?? '').trim();
  const match = clean.match(/^(\d{1,2})(?:[:.](\d{2}))?$/);
  if (!match) return null;

  const hour = Number(match[1]);
  const minute = match[2] !== undefined ? Number(match[2]) : 0;
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return null;

  return { hour, minute };
}

export function formatNotificationTime(hour = 9, minute = 0) {
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
}

/**
 * Formatta una data ISO (YYYY-MM-DD) in italiano leggibile (es. "18 dicembre 2026 (tra 14 giorni)").
 */
export function formatItalianDate(isoDate, { includeRelative = true, now = new Date() } = {}) {
  if (!isoDate || !/^\d{4}-\d{2}-\d{2}$/.test(isoDate)) {
    return 'Data da definire';
  }

  const [y, m, d] = isoDate.split('-').map(Number);
  const utcDate = new Date(Date.UTC(y, m - 1, d));
  const formatted = DATE_FORMATTER.format(utcDate);

  if (!includeRelative) return formatted;

  const todayStr = getTodayIso(now);
  const [ty, tm, td] = todayStr.split('-').map(Number);
  const todayUtc = Date.UTC(ty, tm - 1, td);
  const diffDays = Math.round((utcDate.getTime() - todayUtc) / 86400000);

  if (diffDays === 0) return `${formatted} (oggi!)`;
  if (diffDays === 1) return `${formatted} (domani!)`;
  if (diffDays > 1 && diffDays <= 90) return `${formatted} (tra ${diffDays} giorni)`;
  if (diffDays === -1) return `${formatted} (ieri)`;
  return formatted;
}

export function formatRuntime(minutes) {
  if (!minutes || minutes <= 0) return 'N/D';
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  if (h === 0) return `${m} min`;
  return m === 0 ? `${h}h` : `${h}h ${m}min`;
}

export function countryCodeToFlag(isoCode) {
  const code = String(isoCode || '').trim().toUpperCase();
  if (!/^[A-Z]{2}$/.test(code)) return '🌍';
  return String.fromCodePoint(
    0x1f1e6 + code.charCodeAt(0) - 65,
    0x1f1e6 + code.charCodeAt(1) - 65,
  );
}

export function truncateText(text, maxLength) {
  const clean = String(text ?? '').trim();
  if (clean.length <= maxLength) return clean;
  const sliced = clean.slice(0, Math.max(0, maxLength - 1));
  const lastSpace = sliced.lastIndexOf(' ');
  const cut = lastSpace > maxLength * 0.6 ? sliced.slice(0, lastSpace) : sliced;
  return `${cut.trimEnd()}…`;
}

function appendDistributionLines(lines, modeLabel, streamingText) {
  if (modeLabel) {
    lines.push(`🎭 <b>Distribuzione:</b> ${escapeHtml(modeLabel)}`);
  }
  if (streamingText) {
    lines.push(`📺 <b>Streaming:</b> ${escapeHtml(streamingText)}`);
  }
}

export function buildSlideCaption({
  badge,
  title,
  originalTitle,
  releaseDate,
  studios,
  countriesText,
  modeLabel,
  streamingText,
  regionLabel,
}) {
  const lines = [];
  lines.push(badge);
  lines.push('');
  lines.push(`🎬 <b>${escapeHtml(title)}</b>`);

  if (originalTitle && originalTitle !== title && isReadableTitle(originalTitle)) {
    lines.push(`<i>${escapeHtml(originalTitle)}</i>`);
  }

  const dateLabel = regionLabel ? `Uscita (${regionLabel})` : 'Uscita';
  const cardLines = [
    `📅 <b>${escapeHtml(dateLabel)}:</b> ${escapeHtml(formatItalianDate(releaseDate))}`,
    `🏢 <b>Studio:</b> ${escapeHtml(studios || 'Non specificato')}`,
  ];
  appendDistributionLines(cardLines, modeLabel, streamingText);
  if (countriesText) {
    cardLines.push(`🌍 <b>Origine:</b> ${escapeHtml(countriesText)}`);
  }

  lines.push('');
  lines.push(`<blockquote>${cardLines.join('\n')}</blockquote>`);

  return lines.join('\n');
}

export function buildNotificationCaption({
  title,
  releaseDate,
  studios,
  countriesText,
  releasedInText,
  modeLabel,
  streamingText,
  scopeLabel,
  isReleaseDay = false,
  isCollection = false,
}) {
  let header = `🔔 <b>NUOVO FILM D'ANIMAZIONE IN ARRIVO</b>`;
  if (isCollection) {
    header = `🎉 <b>ESCE OGGI UN FILM DELLA TUA COLLEZIONE!</b>`;
  } else if (isReleaseDay) {
    if (modeLabel === 'Solo Streaming') {
      header = `📺 <b>ESCE OGGI IN STREAMING!</b>`;
    } else if (modeLabel === 'Cinema + Streaming') {
      header = `🍿 <b>ESCE OGGI (CINEMA + STREAMING)!</b>`;
    } else {
      header = `🍿 <b>ESCE OGGI AL CINEMA!</b>`;
    }
  }

  const infoLines = [
    `📅 <b>Uscita:</b> ${escapeHtml(formatItalianDate(releaseDate))}`,
    `🏢 <b>Studio:</b> ${escapeHtml(studios || 'Non specificato')}`,
  ];
  appendDistributionLines(infoLines, modeLabel, streamingText);
  if (isReleaseDay && releasedInText) {
    infoLines.push(`🎟 <b>Uscito in:</b> ${escapeHtml(releasedInText)}`);
  }
  if (countriesText) {
    infoLines.push(`🌍 <b>Origine:</b> ${escapeHtml(countriesText)}`);
  }

  const lines = [
    header,
    scopeLabel ? `<i>Ambito: ${escapeHtml(scopeLabel)}</i>` : '',
    '',
    `🎬 <b>${escapeHtml(title)}</b>`,
    '',
    `<blockquote>${infoLines.join('\n')}</blockquote>`,
  ].filter((line, idx, arr) => !(line === '' && (idx === 0 || arr[idx - 1] === '')));

  return lines.join('\n');
}

export function buildDetailCaption({
  title,
  originalTitle,
  releaseDate,
  regionLabel,
  statusLabel,
  runtime,
  voteAverage,
  voteCount,
  directors,
  studios,
  countriesText,
  modeLabel,
  streamingText,
  overview,
  hasTrailer,
}) {
  const headerLines = [`🎬 <b>${escapeHtml(title)}</b>`];
  if (originalTitle && originalTitle !== title && isReadableTitle(originalTitle)) {
    headerLines.push(`<i>Titolo originale: ${escapeHtml(originalTitle)}</i>`);
  }

  const dateLineLabel = regionLabel ? `Uscita (${regionLabel})` : 'Uscita';
  const statusPart = statusLabel ? ` · ${escapeHtml(statusLabel)}` : '';
  const metaLines = [
    `🗓 <b>${escapeHtml(dateLineLabel)}:</b> ${escapeHtml(formatItalianDate(releaseDate))}${statusPart}`,
    `⏱ <b>Durata:</b> ${escapeHtml(formatRuntime(runtime))}`,
  ];

  if (voteAverage > 0 && voteCount >= 5) {
    metaLines.push(`⭐ <b>Valutazione:</b> ${voteAverage.toFixed(1)}/10 (${voteCount} voti)`);
  }

  metaLines.push(`🎥 <b>Regia:</b> ${escapeHtml(directors || 'N/D')}`);
  metaLines.push(`🏢 <b>Studio:</b> ${escapeHtml(studios || 'N/D')}`);
  appendDistributionLines(metaLines, modeLabel, streamingText);
  metaLines.push(`🌍 <b>Paese:</b> ${escapeHtml(countriesText || 'N/D')}`);

  if (!hasTrailer) {
    metaLines.push(`🎞 <b>Trailer:</b> <i>Non ancora disponibile</i>`);
  }

  const metaBlock = `<blockquote>${metaLines.join('\n')}</blockquote>`;
  const prefix = `${headerLines.join('\n')}\n\n${metaBlock}\n\n📖 <b>Trama</b>\n`;

  const rawOverview = String(overview || '').trim();
  if (!rawOverview) {
    return `${prefix}<i>Nessuna sinossi in italiano ancora disponibile.</i>`;
  }

  // Telegram limita le didascalie delle foto a 1024 caratteri
  const maxBodyChars = Math.max(120, 960 - prefix.length - '<blockquote expandable></blockquote>'.length);
  const clipped = truncateText(rawOverview, maxBodyChars);
  return `${prefix}<blockquote expandable>${escapeHtml(clipped)}</blockquote>`;
}
