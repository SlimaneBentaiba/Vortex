// Weather lookup for the morning briefing (R5).
//
// Open-Meteo is free and needs no API key. A failed lookup never blocks the
// briefing: the caller gets { ok: false } and sends the other sections.

export const OPEN_METEO_URL = 'https://api.open-meteo.com/v1/forecast';
const DEFAULT_TIMEOUT_MS = 5000;

const CONDITIONS = [
  [0, 'clear sky'],
  [1, 'mostly clear'],
  [2, 'partly cloudy'],
  [3, 'overcast'],
  [48, 'fog'],
  [57, 'drizzle'],
  [67, 'rain'],
  [77, 'snow'],
  [82, 'showers'],
  [86, 'snow showers'],
  [99, 'thunderstorm'],
];

/** Short plain-text description for a WMO weather code. */
export function describeWeatherCode(code) {
  if (!Number.isInteger(code) || code < 0) return 'unknown';
  let label = 'unknown';
  for (const [max, text] of CONDITIONS) {
    if (code <= max) { label = text; break; }
  }
  return label;
}

/**
 * Fetch current weather for a place. Never throws.
 *
 * @param {object} params
 * @param {number} params.latitude
 * @param {number} params.longitude
 * @param {string} [params.place]
 * @param {typeof fetch} [params.fetchImpl]
 * @param {number} [params.timeoutMs]
 * @returns {Promise<{ok: true, place: string|null, temperature: number, unit: string, condition: string} | {ok: false, reason: string}>}
 */
export async function fetchWeather({
  latitude, longitude, place = null, fetchImpl = fetch, timeoutMs = DEFAULT_TIMEOUT_MS,
}) {
  if (!Number.isFinite(latitude) || latitude < -90 || latitude > 90
    || !Number.isFinite(longitude) || longitude < -180 || longitude > 180) {
    return { ok: false, reason: 'invalid_location' };
  }
  const url = new URL(OPEN_METEO_URL);
  url.searchParams.set('latitude', String(latitude));
  url.searchParams.set('longitude', String(longitude));
  url.searchParams.set('current', 'temperature_2m,weather_code');
  url.searchParams.set('timezone', 'auto');

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_TIMEOUT_MS);
  try {
    const response = await fetchImpl(url.toString(), {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    });
    if (!response.ok) return { ok: false, reason: 'http_error' };
    const body = await response.json();
    const temperature = body?.current?.temperature_2m;
    const code = body?.current?.weather_code;
    if (typeof temperature !== 'number' || !Number.isFinite(temperature) || !Number.isInteger(code)) {
      return { ok: false, reason: 'bad_response' };
    }
    return {
      ok: true,
      place: typeof place === 'string' && place.trim() ? place.trim() : null,
      temperature: Math.round(temperature),
      unit: '°C',
      condition: describeWeatherCode(code),
    };
  } catch (error) {
    return { ok: false, reason: error?.name === 'AbortError' ? 'timeout' : 'unreachable' };
  } finally {
    clearTimeout(timer);
  }
}
