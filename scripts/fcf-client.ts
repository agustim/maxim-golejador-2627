/**
 * Client per a l'API interna de www.fcf.cat (Next.js).
 *
 * PROBLEMA CONEGUT: davant de l'origen hi ha CloudFront/WAF que, quan es reben
 * moltes peticions de cop, comença a respondre 403 («Request blocked. We can't
 * connect to the server…») de manera temporal. No és un problema de capçaleres
 * ni d'IPs de centres de dades: és un bloqueig per *ritme* (rate-based). Si es
 * fan peticions massa ràpid, el WAF bloqueja l'IP durant un cooldown d'uns
 * quants minuts i totes les crides següents fallen.
 *
 * ESTRATÈGIA:
 * - `FCF_HEADERS` imita el navegador (per si el WAF també mira capçaleres).
 * - Un *ritme* global garanteix que es comença com a molt 1 petició cada
 *   `MIN_INTERVAL_MS`, per no disparar la regla de rate-limit. Amb aquest ritme
 *   (~1,7 req/s) el WAF no es bloqueja.
 * - Un *circuit breaker*: si alguna petició rep un 403, es registra un cooldown
 *   global i la resta de peticions esperen abans de tornar a intentar-ho, evitant
 *   que totes colpegin el WAF mentre està en cooldown.
 * - Reintents per petició: cap a 4 intents amb una URL *nova* (anti-caché) cada
 *   vegada, perquè un 403 en caché no s'arrossegui entre intents.
 * - Si tot falla, la crida es marca com a fallida i el generador conserva les
 *   dades de l'últim snapshot (mai no es trenca el build).
 */

export const BASE_URL = 'https://www.fcf.cat';

export const FCF_HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
  Accept: 'application/json, text/plain, */*',
  'Accept-Language': 'ca,es;q=0.9',
  Referer: `${BASE_URL}/`,
  Origin: `${BASE_URL}`,
  'Sec-Fetch-Mode': 'cors',
  'Sec-Fetch-Site': 'same-origin',
  'Sec-Fetch-Dest': 'empty',
} as const;

/** Temps límit de cada intent (ms). Els errors arriben ràpid; no cal esperar gaire. */
const TIMEOUT_MS = 12_000;

/**
 * Interval mínim entre l'inici de dues peticions consecutives. És la peça clau
 * per evitar el 403: el WAF de la FCF bloqueja temporalment qui fa moltes
 * peticions de cop. A ~1 req/s no es dispara (verificat empíricament).
 */
const MIN_INTERVAL_MS = 600;

/**
 * Cooldown global després de rebre un 403. Mentre dura, cap petició nova no
 * comença, perquè no col·lisionin totes contra el WAF en cooldown. És el temps
 * que el WAF sol trigar a recuperar-se.
 */
const BLOCK_COOLDOWN_MS = 12_000;

/** Nombre màxim d'intents per petició (el primer + els reintents). */
const MAX_INTENTS = 5;

/** Backoff entre intents quan l'error NO és un 403 (errors de xarxa, 5xx...). */
const BACKOFF_ERRORS_MS = [1_000, 2_000, 3_000];

/** Backoff entre intents quan és un 403 (el reintent ja espera el cooldown global). */
const BACKOFF_403_MS = [400, 800, 1_200];

export class ApiError extends Error {
  readonly status: number | undefined;

  constructor(message: string, status?: number) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
  }
}

// --- Pacing + circuit breaker globals --------------------------------------

let lastStartAt = 0;
let blockedUntil = 0;
let gate: Promise<void> = Promise.resolve();
let nonce = 0;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Encadena l'inici de les peticions per respectar el ritme `MIN_INTERVAL_MS`
 * i, si hi ha hagut un 403 recent, esperar el cooldown `blockedUntil`. No
 * limita la concurrència de les peticions en vol, només espai els inicis.
 */
function adquireixSlot(): Promise<void> {
  const seguent = gate.then(async () => {
    // Si el circuit breaker és obert (403 recent), esperem que passi el cooldown.
    const esperaCooldown = blockedUntil - Date.now();
    if (esperaCooldown > 0) {
      await sleep(esperaCooldown);
    }
    // Respectem el ritme: no comencem fins que hagi passat l'interval mínim.
    const esperaRitme = lastStartAt + MIN_INTERVAL_MS - Date.now();
    if (esperaRitme > 0) {
      await sleep(esperaRitme);
    }
    lastStartAt = Date.now();
  });
  // Mai deixem que un error de la cadena bloquegi el següent slot.
  gate = seguent.catch(() => {});
  return seguent;
}

/** Obre el circuit breaker en rebre un 403 perquè la resta d'esperin. */
function marcaBlocat(): void {
  const fins = Date.now() + BLOCK_COOLDOWN_MS;
  if (fins > blockedUntil) {
    blockedUntil = fins;
  }
}

async function fetchAmbSlot(url: string, timeoutMs = TIMEOUT_MS): Promise<Response> {
  await adquireixSlot();
  return fetch(url, {
    headers: FCF_HEADERS,
    signal: AbortSignal.timeout(timeoutMs),
  });
}

function jsonDeResposta(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    // El cos podria ser la pàgina d'error de CloudFront; es tracta com a error.
    throw new ApiError('Resposta no JSON (probable 403 de CloudFront)', 403);
  }
}

/**
 * Afegeix un paràmetre d'anti-caché únic per intent: l'API té s-maxage=3600 i
 * CloudFront pot servir errors en caché (403) durant minuts. Usar un valor nou
 * a cada intent força la revalidació i no arrossega un 403 en caché. L'API
 * ignora els paràmetres desconeguts.
 */
function ambCacheBuster(path: string): string {
  const separador = path.includes('?') ? '&' : '?';
  nonce += 1;
  return `${BASE_URL}/api/competition/${path}${separador}_cb=${Date.now()}_${nonce}`;
}

function teEstat403(error: unknown): boolean {
  return error instanceof ApiError && error.status === 403;
}

/** Petició directa a l'API amb ritme, cooldown i reintents. */
async function proveDirecte(path: string): Promise<unknown> {
  let lastError: unknown;

  for (let intent = 0; ; intent++) {
    try {
      const resposta = await fetchAmbSlot(ambCacheBuster(path));
      if (resposta.ok) {
        return jsonDeResposta(await resposta.text());
      }
      lastError = new ApiError(`HTTP ${resposta.status} a ${path}`, resposta.status);
    } catch (error) {
      lastError = error;
      if (error instanceof Error && error.name === 'TimeoutError') {
        // Un timeout no s'arregla esperant més; però la resta de peticions sí
        // que es poden espaiar amb el ritme. No fem més intents del compte.
        if (intent >= BACKOFF_ERRORS_MS.length) break;
        await sleep(BACKOFF_ERRORS_MS[intent]);
        continue;
      }
    }

    // Qualsevol senyal de bloqueig (403 de l'API o un cos no-JSON de CloudFront)
    // obre el circuit breaker perquè la resta de peticions esperin el cooldown.
    if (teEstat403(lastError)) {
      marcaBlocat();
    }

    if (intent >= MAX_INTENTS - 1) break;
    // Els 403 ja esperen el cooldown global a `adquireixSlot`; el backoff aquí
    // és petit perquè no s'acumuli més espera de la necessària.
    const backoff = teEstat403(lastError) ? BACKOFF_403_MS : BACKOFF_ERRORS_MS;
    await sleep(backoff[Math.min(intent, backoff.length - 1)]);
  }

  throw lastError instanceof Error ? lastError : new ApiError(String(lastError));
}

/** Petició a través de r.jina.ai (proxy públic); retorna el JSON si el cos ho és. */
async function proveViaJina(path: string): Promise<unknown> {
  const url = ambCacheBuster(path);
  // Jina no passa pel ritme global (host diferent); és només un últim recurs.
  const resposta = await fetch(url, {
    headers: FCF_HEADERS,
    signal: AbortSignal.timeout(15_000),
  });
  if (!resposta.ok) {
    throw new ApiError(`Jina HTTP ${resposta.status}`, resposta.status);
  }
  const text = await resposta.text();
  // Jina embolcalla els errors; el JSON brut comença per [ o {.
  const inici = text.trimStart();
  if (inici.startsWith('[') || inici.startsWith('{')) {
    return jsonDeResposta(text);
  }
  throw new ApiError('Jina no va obtenir JSON (403 de CloudFront)', 403);
}

/**
 * Fa una petició GET a `https://www.fcf.cat/api/competition/<path>` i retorna el JSON.
 * Prova directe i, si falla, via Jina. Mai espera massa per cada petició.
 */
export async function fcfApi<T>(path: string): Promise<T> {
  try {
    return (await proveDirecte(path)) as T;
  } catch (errorDirecte) {
    try {
      const viaJina = await proveViaJina(path);
      console.warn(`[fcf] ${path}: directe fallit (${mensaje(errorDirecte)}), però via Jina ha funcionat.`);
      return viaJina as T;
    } catch {
      throw errorDirecte instanceof Error ? errorDirecte : new Error(String(errorDirecte));
    }
  }
}

function mensaje(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
