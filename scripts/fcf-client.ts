/**
 * Client per a l'API interna de www.fcf.cat, conduït per un Chrome de debò.
 *
 * PROBLEMA: la FCF està darrere d'AWS WAF + CloudFront i filtra els clients que
 * no semblen un navegador. Des del 2026-12, les peticions "pelades" (curl,
 * `fetch` de Node, proxys tipus r.jina.ai) reben:
 *   - un `202` amb la pàgina de repte d'AWS WAF (`challenge.js`), o
 *   - un `403` de CloudFront («Request blocked»).
 * La capçalera User-Agent hi pesa molt (`curl/*` i `HeadlessChrome/*` es
 * bloquegen), però fins i tot amb un UA de Chrome el repte apareix si no es té
 * el testimoni `aws-waf-token`, que només s'obté executant el JavaScript del
 * repte.
 *
 * SOLUCIÓ: fer les crides des de dins d'un Chrome real (puppeteer-core):
 *   1. S'obre una pàgina de fcf.cat; el repte d'AWS WAF es resol sol i deixa la
 *      cookie `aws-waf-token` (es conserva al perfil, dura uns quants dies).
 *   2. Les crides a l'API es fan amb `fetch` des del context de la pàgina, amb
 *      la mateixa IP, cookies, capçaleres i empremta TLS que el navegador.
 *   3. Si tot i així arriba un `202`/`403`/`429`, s'espera un cooldown i es
 *      refresca la sessió tornant a carregar la pàgina (nou testimoni).
 *
 * Cal un Chrome instal·lat. Es detecta automàticament (`google-chrome`,
 * `chromium`, camins habituals de macOS/Windows); es pot forçar amb la variable
 * d'entorn `CHROME_PATH` (o `PUPPETEER_EXECUTABLE_PATH`).
 *
 * El perfil de Chrome es desa a `.cache/chrome-fcf/` (ignorat per git) perquè
 * el testimoni sobrevisqui entre execucions i no calgui resoldre el repte cada
 * cop.
 */

import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import puppeteer, { type Browser, type Page } from 'puppeteer-core';

export const BASE_URL = 'https://www.fcf.cat';

/** Pàgina que es carrega per resoldre el repte d'AWS WAF i obtenir el testimoni. */
const URL_CALENTAMENT = `${BASE_URL}/`;

/**
 * UA d'un Chrome d'escriptori. És imprescindible: el UA per defecte de Chrome
 * headless conté «HeadlessChrome» i CloudFront el bloqueja amb un 403.
 */
const USER_AGENT =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

/** Temps màxim d'espera del testimoni `aws-waf-token` després de carregar la pàgina. */
const ESPERA_TESTIMONI_MS = 25_000;

/**
 * Interval mínim entre l'inici de dues peticions consecutives. El WAF també té
 * regles de ritme: unes quantes crides seguides massa de pressa acaben en 403.
 */
const MIN_INTERVAL_MS = 800;

/** Cooldown global després d'un bloqueig, abans de refrescar la sessió i reintentar. */
const BLOCK_COOLDOWN_MS = 20_000;

/** Nombre màxim d'intents per petició (el primer + els reintents). */
const MAX_INTENTS = 4;

/** Backoff entre intents quan l'error no és un bloqueig (xarxa, 5xx...). */
const BACKOFF_ERRORS_MS = [1_000, 3_000, 6_000];

const ARREL = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** Perfil persistent de Chrome (testimoni WAF + memòria cau). */
const PERFIL_CHROME = path.join(ARREL, '.cache', 'chrome-fcf');

export class ApiError extends Error {
  readonly status: number | undefined;

  constructor(message: string, status?: number) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
  }
}

// --- Estat del navegador i del ritme ---------------------------------------

let navegador: Browser | null = null;
let pagina: Page | null = null;
let arrencada: Promise<void> | null = null;

let ultimInici = 0;
let bloqueigFins = 0;
let cua: Promise<void> = Promise.resolve();

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Busca un executable de Chrome/Chromium al sistema. */
function trobaChrome(): string {
  const candidats = [
    process.env.CHROME_PATH,
    process.env.PUPPETEER_EXECUTABLE_PATH,
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/snap/bin/chromium',
    // macOS
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    // Windows
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  ].filter((candidat): candidat is string => Boolean(candidat));

  for (const candidat of candidats) {
    if (existsSync(candidat)) return candidat;
  }

  throw new Error(
    "No s'ha trobat cap Chrome/Chromium. Instal·la'n un o indica'l amb la variable d'entorn CHROME_PATH.",
  );
}

/**
 * Adjunta l'inici de les peticions per respectar el ritme `MIN_INTERVAL_MS` i,
 * si hi ha hagut un bloqueig recent, esperar el cooldown `bloqueigFins`.
 */
function adquireixSlot(): Promise<void> {
  const seguent = cua.then(async () => {
    const esperaBloqueig = bloqueigFins - Date.now();
    if (esperaBloqueig > 0) {
      await sleep(esperaBloqueig);
    }
    const esperaRitme = ultimInici + MIN_INTERVAL_MS - Date.now();
    if (esperaRitme > 0) {
      await sleep(esperaRitme);
    }
    ultimInici = Date.now();
  });
  cua = seguent.catch(() => {});
  return seguent;
}

/** Espera que el navegador tingui el testimoni `aws-waf-token`. */
async function esperaTestimoni(): Promise<boolean> {
  const limit = Date.now() + ESPERA_TESTIMONI_MS;
  while (Date.now() < limit) {
    try {
      const cookies = await pagina?.cookies(BASE_URL);
      if (cookies?.some((cookie) => cookie.name === 'aws-waf-token')) return true;
    } catch {
      // El navegador encara s'està inicialitzant; tornem-ho a provar.
    }
    await sleep(300);
  }
  return false;
}

/**
 * Torna a carregar una pàgina de la FCF perquè l'AWS WAF resolgui el repte i
 * ens deixi un testimoni nou (per exemple, després d'un 403 o si ha caducat).
 */
async function refrescaSessio(): Promise<void> {
  if (!pagina) return;
  try {
    await pagina.goto(URL_CALENTAMENT, { waitUntil: 'domcontentloaded', timeout: 45_000 });
  } catch {
    // Si la navegació falla (repte, xarxa...), igualment esperem el testimoni.
  }
  await esperaTestimoni();
}

/** Arrenca el navegador (un sol cop) i deixa la pàgina a punt. */
async function asseguraPagina(): Promise<Page> {
  if (!arrencada) {
    arrencada = (async () => {
      navegador = await puppeteer.launch({
        executablePath: trobaChrome(),
        headless: true,
        userDataDir: PERFIL_CHROME,
        defaultViewport: { width: 1366, height: 900 },
        args: [
          '--no-sandbox',
          '--disable-dev-shm-usage',
          // Amaga la marca d'automatització que alguns WAF miren.
          '--disable-blink-features=AutomationControlled',
          '--lang=ca-ES',
        ],
      });
      pagina = await navegador.newPage();
      await pagina.setUserAgent(USER_AGENT);
      await refrescaSessio();
    })().catch((error) => {
      arrencada = null;
      throw error;
    });
  }

  await arrencada;
  if (!pagina) throw new ApiError('El navegador no ha arrencat correctament.');
  return pagina;
}

/** Tanca el navegador. Convé cridar-ho en acabar per no deixar processos penjats. */
export async function tancarClient(): Promise<void> {
  const actual = navegador;
  navegador = null;
  pagina = null;
  arrencada = null;
  if (actual) await actual.close().catch(() => {});
}

/** Cert si l'error és de bloqueig (cal refrescar la sessió i esperar). */
function esBloqueig(error: unknown): boolean {
  return (
    error instanceof ApiError &&
    (error.status === 202 || error.status === 403 || error.status === 429)
  );
}

/** Cert si el navegador o la pàgina han quedat en un estat inservible. */
function esErrorDeNavegador(error: unknown): boolean {
  const text = error instanceof Error ? error.message : String(error);
  return /Target closed|Session closed|Protocol error|detached Frame|Execution context was destroyed|Cannot find context/i.test(
    text,
  );
}

/**
 * Fa una petició GET a `https://www.fcf.cat/api/competition/<path>` des del
 * context de la pàgina i retorna el JSON.
 */
export async function fcfApi<T>(path: string): Promise<T> {
  let ultimError: unknown = new ApiError(`Cap intent executat a ${path}`);

  for (let intent = 0; intent < MAX_INTENTS; intent++) {
    try {
      const page = await asseguraPagina();
      await adquireixSlot();

      const resposta = await page.evaluate(async (ruta) => {
        const res = await fetch(`/api/competition/${ruta}`, {
          cache: 'no-store',
          credentials: 'same-origin',
          headers: { Accept: 'application/json, text/plain, */*' },
        });
        return { status: res.status, text: await res.text() };
      }, path);

      if (resposta.status === 200) {
        try {
          return JSON.parse(resposta.text) as T;
        } catch {
          throw new ApiError(`Resposta no JSON a ${path}`, 200);
        }
      }

      throw new ApiError(`HTTP ${resposta.status} a ${path}`, resposta.status);
    } catch (error) {
      ultimError = error;

      if (esErrorDeNavegador(error)) {
        // El navegador ha mort o ha quedat penjat: el tornem a arrencar.
        await tancarClient();
        continue;
      }

      if (esBloqueig(error)) {
        // Circuit breaker: la resta de peticions esperaran aquest cooldown.
        bloqueigFins = Math.max(bloqueigFins, Date.now() + BLOCK_COOLDOWN_MS);
      }
    }

    if (intent >= MAX_INTENTS - 1) break;

    if (esBloqueig(ultimError)) {
      console.warn(
        `[fcf] ${path}: ${mensaje(ultimError)}; espero ${BLOCK_COOLDOWN_MS / 1000}s i refresco la sessió del WAF.`,
      );
      await sleep(BLOCK_COOLDOWN_MS);
      await refrescaSessio();
    } else {
      const espera = BACKOFF_ERRORS_MS[Math.min(intent, BACKOFF_ERRORS_MS.length - 1)];
      console.warn(`[fcf] ${path}: ${mensaje(ultimError)}; reintento en ${espera / 1000}s.`);
      await sleep(espera);
    }
  }

  throw ultimError instanceof Error ? ultimError : new ApiError(String(ultimError));
}

function mensaje(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
