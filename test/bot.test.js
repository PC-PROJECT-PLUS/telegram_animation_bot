import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { formatCountryCodes, resolveCountry } from '../src/countries.js';
import {
  buildDetailCaption,
  buildNotificationCaption,
  buildSlideCaption,
  formatItalianDate,
  formatNotificationTime,
  formatRuntime,
  getZonedDateTimeParts,
  isReadableTitle,
  parseNotificationTime,
} from '../src/format.js';
import { createStateStore } from '../src/state.js';
import {
  createTmdbClient,
  extractRegionalReleaseDate,
  extractReleaseInfo,
  extractReleasedCountries,
  extractTrailerUrl,
} from '../src/tmdb.js';

test('isReadableTitle accetta titoli latini ed esclude alfabeti non latini', () => {
  assert.equal(isReadableTitle('Toy Story 5'), true);
  assert.equal(isReadableTitle('Città incantata'), true);
  assert.equal(isReadableTitle("L'era glaciale 6 — Ritorno"), true);
  assert.equal(isReadableTitle('WALL·E'), true);
  assert.equal(isReadableTitle('9'), true);

  assert.equal(isReadableTitle('رحلة إلى القمر'), false); // Arabo
  assert.equal(isReadableTitle('사랑의 하츄핑'), false); // Coreano
  assert.equal(isReadableTitle('映画 ドラえもん'), false); // Giapponese
  assert.equal(isReadableTitle('哪吒之魔童闹海'), false); // Cinese
  assert.equal(isReadableTitle('Суперсемейка'), false); // Cirillico
  assert.equal(isReadableTitle('\u0631\u062d\u0644\u0629 \u0625\u0644\u0649 \u0627\u0644\u0642\u0645\u0631'), false); // Arabo
  assert.equal(isReadableTitle('\uc0ac\ub791\uc758 \ud558\uce04\ud551'), false); // Coreano
  assert.equal(isReadableTitle('\u6620\u753b \u30c9\u30e9\u3048\u3082\u3093'), false); // Giapponese
  assert.equal(isReadableTitle('\u54ea\u5412\u4e4b\u9b54\u7ae5\u95f9\u6d77'), false); // Cinese
  assert.equal(isReadableTitle('\u0421\u0443\u043f\u0435\u0440\u0441\u0435\u043c\u0435\u0439\u043a\u0430'), false); // Cirillico
  assert.equal(isReadableTitle(''), false);
});

test('formatItalianDate produce date italiane leggibili', () => {
  const refNow = new Date('2026-12-04T12:00:00Z');
  assert.equal(formatItalianDate('2026-12-04', { now: refNow }), '4 dicembre 2026 (oggi!)');
  assert.equal(formatItalianDate('2026-12-05', { now: refNow }), '5 dicembre 2026 (domani!)');
  assert.equal(formatItalianDate('2026-12-18', { now: refNow }), '18 dicembre 2026 (tra 14 giorni)');
  assert.equal(formatItalianDate('', { now: refNow }), 'Data da definire');
  assert.equal(formatRuntime(102), '1h 42min');
});

test('resolveCountry riconosce nomi italiani, inglesi e codici ISO', () => {
  assert.deepEqual(resolveCountry('italia'), { code: 'IT', name: 'Italia', flag: '🇮🇹' });
  assert.deepEqual(resolveCountry('Giappone'), { code: 'JP', name: 'Giappone', flag: '🇯🇵' });
  assert.deepEqual(resolveCountry('stati uniti'), { code: 'US', name: 'Stati Uniti', flag: '🇺🇸' });
  assert.deepEqual(resolveCountry('fr'), { code: 'FR', name: 'Francia', flag: '🇫🇷' });
  assert.equal(resolveCountry('atlantide'), null);
});

test('buildDetailCaption rispetta sempre il limite di 1024 caratteri Telegram', () => {
  const longOverview = 'Trama molto lunga. '.repeat(120);
  const caption = buildDetailCaption({
    title: 'Film <Test> & Co',
    originalTitle: 'Original Film',
    releaseDate: '2026-12-20',
    regionLabel: 'IT',
    statusLabel: 'Annunciato',
    runtime: 95,
    voteAverage: 8.2,
    voteCount: 150,
    directors: 'Mario Rossi',
    studios: 'Pixar Animation Studios',
    countriesText: '🇺🇸 Stati Uniti',
    overview: longOverview,
    hasTrailer: true,
  });

  assert.ok(caption.length <= 1024, `Caption troppo lunga: ${caption.length}`);
  assert.ok(caption.includes('Film &lt;Test&gt; &amp; Co'));
  assert.ok(caption.includes('Pixar Animation Studios'));
});

test('buildSlideCaption include titolo, data leggibile e studio', () => {
  const caption = buildSlideCaption({
    badge: '🌍 <b>USCITE</b>',
    title: 'Inside Out 3',
    originalTitle: 'Inside Out 3',
    releaseDate: '2026-12-25',
    studios: 'Pixar',
    countriesText: '🇺🇸 Stati Uniti',
    modeLabel: 'Cinema + Streaming',
    streamingText: 'Disney Plus',
    regionLabel: 'IT',
  });

  assert.ok(caption.includes('Inside Out 3'));
  assert.ok(caption.includes('25 dicembre 2026'));
  assert.ok(caption.includes('Pixar'));
  assert.ok(caption.includes('Cinema + Streaming'));
  assert.ok(caption.includes('Disney Plus'));
  assert.ok(caption.includes('<blockquote>'));
});

test('createStateStore persiste film notificati, collezione, messaggi tracciati e releaseDay', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-anim-test-'));
  const stateFile = path.join(tempDir, 'state.json');

  const store1 = createStateStore(stateFile);
  assert.deepEqual(store1.getNotifyTime(), { hour: 9, minute: 0 });
  assert.equal(store1.getLastDailyRunDate(), null);
  store1.markNotified(101);
  store1.markReleaseDayNotified(101);
  store1.setNotifyRegion('IT');
  store1.setNotifyTime(18, 30);
  store1.setLastDailyRunDate('2026-12-04');
  store1.saveSliderSession('abc123', { badge: 'test', movies: [{ id: 101 }] });
  store1.addToCollection({ id: 202, title: 'Film Futuro', releaseDate: '2026-12-25', releaseNotified: false });
  store1.trackMessage('999', 50, Date.now());
  store1.trackMessage('999', 49, Date.now() - 49 * 60 * 60 * 1000); // > 48h

  const store2 = createStateStore(stateFile);
  assert.equal(store2.hasNotified(101), true);
  assert.equal(store2.hasReleaseDayNotified(101), true);
  assert.equal(store2.hasNotified(999), false);
  assert.equal(store2.getNotifyRegion(), 'IT');
  assert.deepEqual(store2.getNotifyTime(), { hour: 18, minute: 30 });
  assert.equal(store2.getLastDailyRunDate(), '2026-12-04');
  assert.equal(store2.getSliderSession('abc123').movies[0].id, 101);
  assert.equal(store2.isInCollection(202), true);
  assert.equal(store2.getCollection().length, 1);
  assert.deepEqual(store2.getDeletableMessages('999'), [50]);

  store2.markCollectionItemNotified(202);
  assert.equal(store2.getCollection()[0].releaseNotified, true);
  assert.equal(store2.removeFromCollection(202), true);
  assert.equal(store2.isInCollection(202), false);

  fs.rmSync(tempDir, { recursive: true, force: true });
});

test('buildNotificationCaption distingue anteprima, giorno uscita e collezione', () => {
  const releaseDayCaption = buildNotificationCaption({
    title: 'Film Oggi',
    releaseDate: '2026-12-04',
    studios: 'Pixar',
    countriesText: '🇺🇸 Stati Uniti',
    releasedInText: '🇮🇹 Italia, 🇫🇷 Francia',
    scopeLabel: '🌍 Cinema nel mondo',
    isReleaseDay: true,
  });
  assert.ok(releaseDayCaption.includes('ESCE OGGI AL CINEMA'));
  assert.ok(releaseDayCaption.includes('Uscito in:'));
  assert.ok(releaseDayCaption.includes('🇮🇹 Italia, 🇫🇷 Francia'));

  const collectionCaption = buildNotificationCaption({
    title: 'Film Salvato',
    releaseDate: '2026-12-04',
    studios: 'Studio Ghibli',
    countriesText: '🇯🇵 Giappone',
    scopeLabel: '🇮🇹 Sale italiane',
    isReleaseDay: true,
    isCollection: true,
  });
  assert.ok(collectionCaption.includes('TUA COLLEZIONE'));

  const streamingCaption = buildNotificationCaption({
    title: 'Film Netflix',
    releaseDate: '2026-12-04',
    studios: 'Sony Pictures Animation',
    modeLabel: 'Solo Streaming',
    streamingText: 'Netflix',
    isReleaseDay: true,
  });
  assert.ok(streamingCaption.includes('ESCE OGGI IN STREAMING'));
  assert.ok(streamingCaption.includes('Netflix'));
});

test('extractReleaseInfo rileva Cinema, Streaming e piattaforme da watch/providers e note', () => {
  const bothDetails = {
    release_dates: {
      results: [
        {
          iso_3166_1: 'IT',
          release_dates: [
            { type: 3, release_date: '2026-12-04T00:00:00Z' },
            { type: 4, release_date: '2026-12-04T00:00:00Z', note: 'Prime Video' },
          ],
        },
      ],
    },
    'watch/providers': {
      results: {
        IT: {
          flatrate: [{ provider_name: 'Netflix' }, { provider_name: 'Amazon Prime Video' }],
        },
      },
    },
  };

  assert.deepEqual(extractReleaseInfo(bothDetails, 'IT'), {
    hasCinema: true,
    hasStreaming: true,
    modeLabel: 'Cinema + Streaming',
    streamingText: 'Netflix, Amazon Prime Video',
  });

  const streamingOnlyNote = {
    release_dates: {
      results: [
        {
          iso_3166_1: 'IT',
          release_dates: [{ type: 4, release_date: '2026-12-10T00:00:00Z', note: 'Disney+' }],
        },
      ],
    },
  };

  assert.deepEqual(extractReleaseInfo(streamingOnlyNote, 'IT'), {
    hasCinema: false,
    hasStreaming: true,
    modeLabel: 'Solo Streaming',
    streamingText: 'Disney+',
  });
});

test('parseNotificationTime, formatNotificationTime e getZonedDateTimeParts gestiscono orari e fuso', () => {
  assert.deepEqual(parseNotificationTime('9'), { hour: 9, minute: 0 });
  assert.deepEqual(parseNotificationTime('09:30'), { hour: 9, minute: 30 });
  assert.deepEqual(parseNotificationTime('21.15'), { hour: 21, minute: 15 });
  assert.equal(parseNotificationTime('25:00'), null);
  assert.equal(parseNotificationTime('abc'), null);
  assert.equal(formatNotificationTime(9, 5), '09:05');

  const zoned = getZonedDateTimeParts(new Date('2026-12-04T08:15:00Z'), 'Europe/Rome');
  assert.equal(zoned.date, '2026-12-04');
  assert.equal(zoned.hour, 9);
  assert.equal(zoned.minute, 15);
  assert.equal(zoned.totalMinutes, 555);
});

test('extractReleasedCountries e formatCountryCodes estraggono i paesi di uscita in sala', () => {
  const details = {
    release_dates: {
      results: [
        { iso_3166_1: 'US', release_dates: [{ type: 3, release_date: '2026-12-04T00:00:00Z' }] },
        { iso_3166_1: 'IT', release_dates: [{ type: 3, release_date: '2026-12-04T00:00:00Z' }] },
        { iso_3166_1: 'JP', release_dates: [{ type: 3, release_date: '2026-11-20T00:00:00Z' }] },
        { iso_3166_1: 'ES', release_dates: [{ type: 3, release_date: '2026-12-25T00:00:00Z' }] }, // futuro
      ],
    },
  };

  const codes = extractReleasedCountries(details, '2026-12-04');
  assert.deepEqual(codes, ['IT', 'US', 'JP']);
  assert.equal(formatCountryCodes(codes, 2), '🇮🇹 Italia, 🇺🇸 Stati Uniti (+ altri 1)');
});

test('createTmdbClient filtra titoli illeggibili ed estrae date regionali e trailer', async () => {
  let capturedUrl = '';
  const mockFetch = async url => {
    capturedUrl = String(url);
    return {
      ok: true,
      json: async () => ({
        total_pages: 1,
        results: [
          { id: 1, title: 'Il gatto con gli stivali', release_date: '2026-12-20' },
          { id: 2, title: '\uc0ac\ub791\uc758 \ud558\uce04\ud551', release_date: '2026-12-21' },
          { id: 3, title: 'Fuori finestra', release_date: '2025-01-01' },
        ],
      }),
    };
  };

  const client = createTmdbClient('fake-key', mockFetch);
  const globalMovies = await client.collectCinemaMovies({
    dateGte: '2026-12-01',
    dateLte: '2026-12-31',
  });
  assert.ok(capturedUrl.includes('with_release_type=2%7C3%7C4'));
  assert.equal(globalMovies.length, 1);
  assert.equal(globalMovies[0].id, 1);

  // Con region impostata, movie 3 resta perché TMDb ha già filtrato sulla data regionale
  const regionalMovies = await client.collectCinemaMovies({
    dateGte: '2026-12-01',
    region: 'IT',
  });
  assert.equal(regionalMovies.length, 2);

  const sampleDetails = {
    release_date: '2026-11-01',
    release_dates: {
      results: [
        {
          iso_3166_1: 'IT',
          release_dates: [{ type: 3, release_date: '2026-12-20T00:00:00.000Z' }],
        },
      ],
    },
    videos: {
      results: [
        { site: 'YouTube', type: 'Teaser', iso_639_1: 'en', key: 'teaser1' },
        { site: 'YouTube', type: 'Trailer', iso_639_1: 'it', key: 'trailerIT' },
      ],
    },
  };

  assert.equal(extractRegionalReleaseDate(sampleDetails, 'IT', '2026-11-01'), '2026-12-20');
  assert.equal(extractTrailerUrl(sampleDetails), 'https://www.youtube.com/watch?v=trailerIT');
});
