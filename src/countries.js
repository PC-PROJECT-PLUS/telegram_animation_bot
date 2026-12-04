import { countryCodeToFlag } from './format.js';

const regionNamesIt = new Intl.DisplayNames(['it'], { type: 'region' });

const COUNTRY_ALIASES = {
  italia: 'IT',
  italy: 'IT',
  it: 'IT',
  giappone: 'JP',
  japan: 'JP',
  jp: 'JP',
  'stati uniti': 'US',
  'united states': 'US',
  usa: 'US',
  america: 'US',
  us: 'US',
  francia: 'FR',
  france: 'FR',
  fr: 'FR',
  'regno unito': 'GB',
  'united kingdom': 'GB',
  inghilterra: 'GB',
  'gran bretagna': 'GB',
  uk: 'GB',
  gb: 'GB',
  germania: 'DE',
  germany: 'DE',
  de: 'DE',
  spagna: 'ES',
  spain: 'ES',
  es: 'ES',
  'corea del sud': 'KR',
  corea: 'KR',
  'south korea': 'KR',
  korea: 'KR',
  kr: 'KR',
  cina: 'CN',
  china: 'CN',
  cn: 'CN',
  canada: 'CA',
  ca: 'CA',
  australia: 'AU',
  au: 'AU',
  brasile: 'BR',
  brazil: 'BR',
  br: 'BR',
  messico: 'MX',
  mexico: 'MX',
  mx: 'MX',
  belgio: 'BE',
  belgium: 'BE',
  be: 'BE',
  olanda: 'NL',
  'paesi bassi': 'NL',
  netherlands: 'NL',
  nl: 'NL',
  svizzera: 'CH',
  switzerland: 'CH',
  ch: 'CH',
  austria: 'AT',
  at: 'AT',
  irlanda: 'IE',
  ireland: 'IE',
  ie: 'IE',
  polonia: 'PL',
  poland: 'PL',
  pl: 'PL',
  svezia: 'SE',
  sweden: 'SE',
  se: 'SE',
  norvegia: 'NO',
  norway: 'NO',
  no: 'NO',
  danimarca: 'DK',
  denmark: 'DK',
  dk: 'DK',
  finlandia: 'FI',
  finland: 'FI',
  fi: 'FI',
  portogallo: 'PT',
  portugal: 'PT',
  pt: 'PT',
  argentina: 'AR',
  ar: 'AR',
  india: 'IN',
  in: 'IN',
  russia: 'RU',
  ru: 'RU',
  taiwan: 'TW',
  tw: 'TW',
  'hong kong': 'HK',
  hk: 'HK',
  'nuova zelanda': 'NZ',
  'new zealand': 'NZ',
  nz: 'NZ',
};

export const POPULAR_COUNTRIES = [
  { code: 'IT', name: 'Italia', flag: '🇮🇹' },
  { code: 'JP', name: 'Giappone', flag: '🇯🇵' },
  { code: 'US', name: 'Stati Uniti', flag: '🇺🇸' },
  { code: 'FR', name: 'Francia', flag: '🇫🇷' },
  { code: 'GB', name: 'Regno Unito', flag: '🇬🇧' },
  { code: 'DE', name: 'Germania', flag: '🇩🇪' },
  { code: 'ES', name: 'Spagna', flag: '🇪🇸' },
  { code: 'KR', name: 'Corea del Sud', flag: '🇰🇷' },
];

export function resolveCountry(rawInput) {
  const normalized = String(rawInput ?? '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');

  if (!normalized) return null;

  let code = COUNTRY_ALIASES[normalized];
  if (!code && /^[a-z]{2}$/i.test(normalized)) {
    code = normalized.toUpperCase();
  }

  if (!code) return null;

  let displayName;
  try {
    displayName = regionNamesIt.of(code);
  } catch {
    return null;
  }

  if (!displayName || displayName === code || /regione sconosciuta/i.test(displayName)) {
    return null;
  }

  return {
    code,
    name: displayName,
    flag: countryCodeToFlag(code),
  };
}

export function formatIsoCodeWithFlag(isoCode, fallbackName = '') {
  const code = String(isoCode || '').trim().toUpperCase();
  if (!code) return fallbackName || 'N/D';
  const flag = countryCodeToFlag(code);
  let name = fallbackName || code;
  try {
    name = regionNamesIt.of(code) || fallbackName || code;
  } catch {
    name = fallbackName || code;
  }
  return `${flag} ${name}`;
}

export function formatCountryList(productionCountries) {
  if (!Array.isArray(productionCountries) || productionCountries.length === 0) {
    return 'N/D';
  }
  return productionCountries
    .slice(0, 3)
    .map(c => formatIsoCodeWithFlag(c.iso_3166_1, c.name))
    .join(', ');
}

export function formatCountryCodes(codes, maxItems = 5) {
  if (!Array.isArray(codes) || codes.length === 0) return '';
  const shown = codes.slice(0, maxItems).map(code => formatIsoCodeWithFlag(code));
  const extra = codes.length - shown.length;
  return extra > 0 ? `${shown.join(', ')} (+ altri ${extra})` : shown.join(', ');
}
