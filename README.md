# Màxims Golejadors 26-27 · Juvenil Segona Divisió (Futbol 11)

Pàgina web estàtica que mostra el llistat de **màxims golejadors** de la competició
**Juvenil Segona Divisió · Futbol 11 · temporada 2026-27**, amb les dades oficials de la
[Federació Catalana de Futbol (FCF)](https://www.fcf.cat).

El projecte es construeix amb **React + Vite + TypeScript** i es publica automàticament a
**GitHub Pages**. Les dades oficials de la FCF es descarreguen amb `npm run fetch` i es
commitejen com a snapshot; el workflow de GitHub Actions fa el build i el desplegament.

## Funcionalitats

- **Selecció múltiple de grups**: pots marcar i combinar diversos grups alhora
  (per exemple, selecciona el Grup 8 i després el Grup 9: tots dos queden
  seleccionats i la llista mostra els golejadors dels dos grups junts). La
  selecció es reflecteix a l’URL (`#/?grups=8,9`) i es pot compartir.
- **Rànquing combinat**: els golejadors dels grups seleccionats, ordenats per gols,
  amb la columna «Grup» per saber d'on surt cada jugador.
- **Ordenació per columnes**: clic a qualsevol capçalera (Jugador, Equip, Grup, Gols,
  Partits, Gols/partit) per ordenar la taula de més a menys o a la inversa; un clic més
  inverteix la direcció.
- Botons ràpids **Tots** i **Cap** per seleccionar-ho tot o res.
- Per golejador: posició, nom, equip (amb escut), gols (amb indicació de penals), partits
  jugats i gols per partit.
- **Configurable**: pots indicar quins grups vols que apareguin (els jugadors de la resta de
  grups queden fora del lloc).
- **Robust**: el fetcher fa les crides des d'un Chrome real, perquè l'AWS WAF de la FCF
  bloqueja qualsevol client que no sigui un navegador. Espai les peticions (el WAF també té
  regles de ritme), aplica un circuit breaker, reintenta amb backoff i refresca la sessió si
  cal. Si una crida acaba fallant, es mantenen les dades de l'últim snapshot i el build
  continua sense aturar-se. Si la llista de grups no es pot obtenir, es reutilitza la del
  snapshot anterior per intentar actualitzar igualment els golejadors.
- **Snapshot commitejat**: `src/data/scorers.json` es genera a mà (`npm run fetch`) i es
  commiteja; el workflow **no** el regenera. La xarxa de seguretat del punt anterior (mantenir
  les dades de l'últim snapshot si una execució falla) continua vigent.

## Com funciona

```
Actualització de dades (manual):  npm run fetch  →  src/data/scorers.json  →  commit + push
   └─► GitHub Action (push a main / Run workflow) → npm run build
        └─► Vite construïx el site estàtic amb les dades incrustades
             └─► actions/deploy-pages → publica a GitHub Pages
```

Les dades s'incrusten al build (no hi ha cap crida a l'API des del navegador), de manera que
el lloc és 100% estàtic i no depèn de la disponibilitat de la FCF en temps d'execució.

## Configuració

Tota la configuració és a [`src/config.ts`](src/config.ts):

```ts
export const TEMPORADA = '22';            // 2026-27
export const DISCIPLINA_ID = '19308233';  // Futbol 11
export const COMPETICIO_ID = '58161949';  // Juvenil Segona Divisió

/** 'tots' = tots els grups; o una llista com [8, 9, 10, 11, 12, 13, 14, 15, 16] */
export const GRUPS_INCLOSOS: number[] | 'tots' = 'tots';
```

Per mostrar **només** els grups 8 a 16, per exemple:

```ts
export const GRUPS_INCLOSOS = [8, 9, 10, 11, 12, 13, 14, 15, 16];
```

i després executa `npm run fetch && npm run build`. Els `grupId` es resolen dinàmicament des
de l'API (no hi ha cap identificador de grup codificat al codi).

## Ús local

Requisits: Node.js 22+ i **Google Chrome o Chromium** instal·lat (el fetcher el necessita;
si no és en un camí habitual, indica'l amb `CHROME_PATH=/ruta/al/chrome`).

```bash
npm install
npm run fetch     # descarrega les dades de la FCF → src/data/scorers.json
npm run dev       # servidor de desenvolupament de Vite
npm run test      # tests (Vitest)
npm run build     # build de producció (inclou tsc --noEmit)
npm run preview   # serveix dist/
```

`npm run fetch` obre un Chrome headless (perfil a `.cache/chrome-fcf/`, ignorat per git),
resol el repte d'AWS WAF i fa les crides a l'API des del mateix navegador. El primer cop pot
trigar uns segons més; després el testimoni `aws-waf-token` es reutilitza entre execucions.

`src/data/scorers.json` es commita com a snapshot perquè el projecte funcioni sense xarxa.
El workflow ja **no** el regenera (el pas `npm run fetch` està comentat); les dades
s'actualitzen a mà amb `npm run fetch` i un `git push`.

## Desplegament (GitHub Pages)

El workflow [`.github/workflows/publish.yml`](.github/workflows/publish.yml):

- **el cron i el pas `npm run fetch` estan comentats** (desactivats): ara el workflow només
  s'executa en `push` a `main` i manualment (Run workflow), i fa el build amb el `scorers.json`
  commitejat, sense descarregar dades de la FCF.
- per actualitzar les dades: executa `npm run fetch` al teu ordinador, commiteja
  `src/data/scorers.json` i fes `git push` (el push publica el build amb les dades noves).
- si més endavant es volen tornar a programar les dues execucions diàries (05:00 i 17:00 UTC),
  descomenta les línies `cron` i el pas `npm run fetch`. Al runner `ubuntu-latest` hi ha
  Google Chrome preinstal·lat, així que el fetcher hi funciona sense instal·lar cap navegador.

Perquè funcioni cal:

1. Tenir el repositori públic (GitHub Pages en repos privats requereix GitHub Pro).
2. Activar **Settings → Pages → Source: GitHub Actions** (es pot fer a la primera execució;
   el primer cop pot caldre prémer a la UI si el desplegament encara no ha corregut).
3. Si el nom del repositori no és `maxim-golejador-2627`, canvia `BASE_PATH` al workflow
   (i, si saps l'URL, documenta-la al README).

La web es publica a `https://<usuari>.github.io/maxim-golejador-2627/`.

## Font de dades i limitacions

- **Font**: API interna de `https://www.fcf.cat` (`/api/competition/goleadores?grupId=…&temporada=22`
  i `/api/competition/grupos?competicioId=…&temporada=22`). No és una API documentada, pot canviar.
- **AWS WAF + CloudFront (el motiu pel qual `curl`/`fetch` ja no funciona)**: la FCF està
  darrere d'AWS WAF. Un client que no sembla un navegador rep un `202` amb el repte
  `challenge.js` d'AWS WAF o un `403` de CloudFront («Request blocked»); el User-Agent hi pesa
  molt (`curl/*` i `HeadlessChrome/*` es bloquegen) i, sense el testimoni `aws-waf-token`, el
  repte apareix igualment. Per això el fetcher **no** fa peticions amb `fetch` de Node: obre un
  Chrome de debò amb `puppeteer-core`, deixa que resolgui el repte i fa les crides a l'API des
  del context de la pàgina (mateixa IP, cookies, capçaleres i empremta TLS que el navegador).
  A més, espia les peticions (~1,2 per segon), aplica un circuit breaker i, si rep un
  `202`/`403`/`429`, espera un cooldown i refresca la sessió tornant a carregar la pàgina. Si
  tot i així una crida falla, es conserven les dades de l'últim snapshot i l'execució **no**
  trenca el build. Per forçar l'actualització manual: executa `npm run fetch` al teu ordinador
  i fes `git push`.
- L'API retorna més de 50 golejadors per grup; el projecte en guarda els **50 primers** de
  cada grup (`MAX_GOLEJADORS_PER_GRUP` a `src/config.ts`).
- El nom de l'equip ve al mateix payload de golejadors (`nombre_equipo`); ja no cal cridar
  l'endpoint `equipos`. Si un registre no porta nom d'equip, es mostra «Equip desconegut».
- Els escuts s'enllacen directament des de `files.fcf.cat`; si un escut falla, es mostra una
  insígnia amb les inicials de l'equip.

## Estructura

```
scripts/            # fetcher de la FCF (Chrome headless via puppeteer-core, ritme + backoff, filtre de grups)
src/config.ts       # configuració de temporada, competició i grups
src/data/scorers.json  # snapshot generat per npm run fetch
src/lib/            # lògica pura (rànquings, mapeig, filtres) + tests
src/components/     # taules, selector de grups, cel·les d'equip, banner d'actualització
src/pages/          # pàgina principal amb rànquing combinat i selecció múltiple de grups
.github/workflows/  # workflow diari de build + publicació a GitHub Pages
```
