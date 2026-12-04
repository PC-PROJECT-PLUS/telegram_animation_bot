import { getDisplayTitle, isReadableTitle } from './format.js';

const DETAILS_CACHE_TTL_MS = 6 * 60 * 60 * 1000; // 6 ore

const STATUS_MAP_IT = {
  Released: 'Uscito',
  'Post Production': 'Post-produzione',
  'In Production': 'In produzione',
  Planned: 'Annunciato',
  Rumored: 'In sviluppo',
  Canceled: 'Cancellato',
};

export function createTmdbClient(apiKey, fetchImpl = fetch) {
  const detailsCache = new Map();

  async function fetchCinemaAnimation({
    dateGte,
    dateLte,
    region,
    page = 1,
    sortBy,
  }) {
    const url = new URL('https://api.themoviedb.org/3/discover/movie');
    url.searchParams.set('api_key', apiKey);
    url.searchParams.set('with_genres', '16'); // Esclusivamente Animazione
    url.searchParams.set('with_release_type', '2|3'); // Solo uscita nelle sale
    url.searchParams.set('with_runtime.gte', '45'); // Esclude cortometraggi
    url.searchParams.set('include_adult', 'false');
    url.searchParams.set('language', 'it-IT');
    url.searchParams.set('page', String(page));

    if (region) {
      url.searchParams.set('region', region);
      url.searchParams.set('sort_by', sortBy || 'release_date.asc');
      if (dateGte) url.searchParams.set('release_date.gte', dateGte);
      if (dateLte) url.searchParams.set('release_date.lte', dateLte);
    } else {
      url.searchParams.set('sort_by', sortBy || 'primary_release_date.asc');
      if (dateGte) url.searchParams.set('primary_release_date.gte', dateGte);
      if (dateLte) url.searchParams.set('primary_release_date.lte', dateLte);
    }

    const res = await fetchImpl(url);
    if (!res.ok) throw new Error(`TMDb HTTP ${res.status}`);
    const data = await res.json();

    if (Array.isArray(data.results)) {
      data.results = data.results.filter(movie => {
        if (!isReadableTitle(getDisplayTitle(movie))) return false;
        // Quando region è impostata, TMDb filtra già sulle date regionali mentre
        // movie.release_date contiene spesso la primary_release_date globale.
        if (!region) {
          if (!movie?.release_date) return false;
          if (dateGte && movie.release_date < dateGte) return false;
          if (dateLte && movie.release_date > dateLte) return false;
        }
        return true;
      });
    }

    return data;
  }

  async function collectCinemaMovies({
    dateGte,
    dateLte,
    region,
    sortBy,
    maxResults = 30,
    maxPages = 5,
  }) {
    const collected = [];
    const seenIds = new Set();
    let page = 1;
    let totalPages = 1;

    while (page <= maxPages && page <= totalPages && collected.length < maxResults) {
      const data = await fetchCinemaAnimation({
        dateGte,
        dateLte,
        region,
        page,
        sortBy,
      });

      totalPages = data.total_pages || 1;
      for (const movie of data.results || []) {
        if (seenIds.has(movie.id)) continue;
        seenIds.add(movie.id);
        collected.push(movie);
        if (collected.length >= maxResults) break;
      }
      page += 1;
    }

    return collected;
  }

  async function fetchMovieDetails(movieId) {
    const cacheKey = String(movieId);
    const cached = detailsCache.get(cacheKey);
    if (cached && Date.now() - cached.fetchedAt < DETAILS_CACHE_TTL_MS) {
      return cached.data;
    }

    const url = new URL(`https://api.themoviedb.org/3/movie/${movieId}`);
    url.searchParams.set('api_key', apiKey);
    url.searchParams.set('language', 'it-IT');
    url.searchParams.set('append_to_response', 'credits,videos,release_dates');
    url.searchParams.set('include_video_language', 'it,en,null');

    const res = await fetchImpl(url);
    if (!res.ok) throw new Error(`TMDb Detail HTTP ${res.status}`);
    const data = await res.json();

    detailsCache.set(cacheKey, { data, fetchedAt: Date.now() });
    if (detailsCache.size > 300) {
      const firstKey = detailsCache.keys().next().value;
      detailsCache.delete(firstKey);
    }

    return data;
  }

  return {
    fetchCinemaAnimation,
    collectCinemaMovies,
    fetchMovieDetails,
  };
}

export function extractStudios(details) {
  const companies = details?.production_companies || [];
  if (!companies.length) return 'Non specificato';
  return companies
    .slice(0, 3)
    .map(c => c.name)
    .join(', ');
}

export function extractDirectors(details) {
  const crew = details?.credits?.crew || [];
  const directors = crew.filter(p => p.job === 'Director').map(p => p.name);
  return directors.length ? directors.join(', ') : 'N/D';
}

export function extractTrailerUrl(details) {
  const videos = details?.videos?.results || [];
  const yt = videos.filter(v => v.site === 'YouTube' && v.key);
  const chosen =
    yt.find(v => v.type === 'Trailer' && v.iso_639_1 === 'it') ||
    yt.find(v => v.type === 'Trailer') ||
    yt.find(v => v.type === 'Teaser' && v.iso_639_1 === 'it') ||
    yt.find(v => v.type === 'Teaser') ||
    yt[0];

  return chosen ? `https://www.youtube.com/watch?v=${chosen.key}` : null;
}

export function extractRegionalReleaseDate(details, region, fallbackDate) {
  if (!region || region === 'GLOBAL') {
    return fallbackDate || details?.release_date || null;
  }

  const regionalEntry = (details?.release_dates?.results || []).find(
    r => r.iso_3166_1 === region,
  );
  if (regionalEntry?.release_dates?.length) {
    const theatrical = regionalEntry.release_dates
      .filter(d => (d.type === 2 || d.type === 3) && d.release_date)
      .map(d => d.release_date.slice(0, 10))
      .sort();
    if (theatrical.length) {
      const today = new Date().toISOString().slice(0, 10);
      return theatrical.find(d => d >= today) || theatrical[theatrical.length - 1];
    }
  }

  return fallbackDate || details?.release_date || null;
}

export function translateStatus(status) {
  return STATUS_MAP_IT[status] || status || '';
}

export function getBestImageUrl(movieOrDetails, size = 'w780') {
  const path = movieOrDetails?.poster_path || movieOrDetails?.backdrop_path;
  return path ? `https://image.tmdb.org/t/p/${size}${path}` : null;
}
