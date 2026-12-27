# Last Stick Standing — V2

Juego de pelea de palitos para hasta 8 jugadores, en el navegador. Online con servidor
autoritativo, local en el mismo sillón (teclados, mandos y celulares como control), práctica
contra bots y dos campañas en solitario.

Producción: <https://lss.leinonair.com> · V1 (referencia): [`legacy/`](legacy/)

## Stack

| Capa | Tecnología | Para qué |
|---|---|---|
| Lenguaje | **TypeScript** (estricto) en todo el monorepo | tipos compartidos cliente ↔ servidor |
| Monorepo | **npm workspaces**: `shared`, `server`, `client` | una sola fuente de verdad para la simulación |
| Render | **PixiJS v8** (WebGL) + **pixi-filters** | composición en GPU, bloom, ondas de choque, aberración cromática, partículas |
| Arte | Canvas 2D procedural (portado de V1) en sprites por entidad | el rig del muñeco y los accesorios, afinados a mano |
| UI | **Svelte 5** | menús, HUD, overlays, página del control del celular |
| Build | **Vite** (cliente), **esbuild** (servidor, un solo archivo) | bundles con hash, caché inmutable |
| Red | **ws** + **MessagePack** (msgpackr) | protocolo binario, snapshots cuantizados |
| Validación | **zod** (solo servidor) | cada mensaje del cliente se valida contra un esquema |
| Cuentas y récords | **Supabase** (npm) | igual que V1, mismas tablas |
| Tests | **Vitest** | simulación, bots, protocolo y el servidor de punta a punta |
| Deploy | Docker + Caddy en la VM de Oracle | igual que V1 |

## Estructura

```
packages/
  shared/   Sim (clase, sin globals), física compartida, generador de mapas, IA de bots,
            balance, protocolo binario. Sin DOM ni Node: corre igual en el navegador y en el server.
  server/   HTTP (sirve el cliente compilado + /health) y WebSocket: salas de juego a 60 Hz con
            input por jugador, snapshots a 60 Hz, salas de mandos para celulares.
  client/   Motor (loop, entrada, sesiones), renderer Pixi, audio procedural, netcode y UI Svelte.
            Dos páginas: index.html (el juego) y pad.html (el control del celular).
legacy/     V1 completa, sin tocar, como referencia.
```

## Comandos

```bash
npm install
npm run dev --workspace @lss/server   # servidor de juego en :8090 (con recarga)
npm run dev --workspace @lss/client   # cliente con HMR en :5174 (deriva /ws al :8090)
npm test                              # tests (sim, bots, protocolo, servidor)
npm run typecheck                     # tsc + svelte-check en los 3 paquetes
npm run build                         # cliente (Vite) + servidor (esbuild)
npm start                             # producción: node packages/server/dist/server.mjs
```

Para probar el netcode con latencia simulada:

```bash
npm run dev --workspace @lss/server -- --lag 120 --jitter 20
```

Con **Ajustes → Mostrar FPS** el HUD muestra además snapshots/s, la espera de los controles y cuánto
se corrigió la predicción.

Para medir lo que ve cada pantalla (muñecos encimados, tirones, diferencia entre pantallas, golpes
perdidos o repetidos) con el servidor y el cliente reales y un reloj simulado:

```bash
npx tsx scripts/fightsim.ts 5 normal piso 40 2   # jugadores, red (lan|normal|mala|mixta), piso|partida, segundos, semillas
FS_DELAY_MIN=3 npx tsx scripts/fightsim.ts 5     # prueba otro valor de NET_TUNING
```

`scripts/twoview.ts` y `scripts/netsim.ts` medían la red anterior (interpolación) y ya no corren.

## Netcode: rollback con servidor autoritativo

La técnica de los juegos de pelea online, adaptada a 8 jugadores y a un servidor que decide.

- **Input por tick.** El cliente corre su propio reloj a 60 Hz y manda un frame por tick
  (izquierda/derecha sostenidos + flancos de salto/piña/patada) con número de secuencia. El servidor
  avanza el cuerpo de cada jugador un paso por frame consumido.
- **Todos en el mismo instante** (`client/src/game/rollback.ts`). Cada snapshot trae el estado completo de
  los jugadores y las teclas que ya están en cola. El cliente lo restaura en una `Sim` propia y vuelve a
  correr los ticks que faltan: la pelea entera, no solo tu muñeco. Antes el propio iba en el presente y
  los demás en el pasado; de ahí salían los golpes al revés y los muñecos encimados.
- **Espera de controles.** La pantalla muestra el momento `seq - delay` (2 ticks, 33 ms; hasta 6 con mala
  conexión, menos en red local), así casi no hay que adivinar. Se disimula: la carga de tu golpe arranca
  apenas apretás y el pie llega justo en el impacto.
- **Correcciones.** Si algo se adivinó mal, la diferencia se disuelve en 45 ms (propio) o 100 ms (los
  demás). KOs, rondas, orbes y puntos no se adivinan nunca.
- **Golpe con preparación** (`shared/src/balance.ts`): la patada hace daño a los 107 ms, cuando llega el pie,
  y deja clavado al rival 4 ticks antes de lanzarlo. Esos cuadros tapan la corrección en las otras
  pantallas. La figura (yoko geri, mawashi, etc.) la elige la simulación (`shared/src/sim/moves.ts`).
- **Medido** (`fightsim.ts`, 5 jugadores pegándose en el piso, conexión normal): muñecos encimados en
  0,4% de los cuadros (antes 3,4%), 10 px de diferencia típica entre pantallas (antes 37), ningún golpe
  perdido ni repetido.
- **Eventos.** Golpes, KOs, aterrizajes, saltos y orbes viajan en el snapshot y se reproducen
  cuando se ven, con partículas, sacudón y sonido. En V1 los invitados no veían ningún efecto.
- **Binario.** MessagePack con jugadores como tuplas cuantizadas: un snapshot de 2 jugadores
  pesa unos cientos de bytes (V1: ~2,3 KB de JSON).

## Deploy (VM de Oracle)

La VM tiene ~500 MB de RAM real: compilar el cliente adentro de Docker ahí es muy lento. Por eso
hay dos imágenes:

- `Dockerfile` — multi-etapa, compila adentro. Para CI o una máquina con RAM.
- `Dockerfile.prebuilt` — solo copia artefactos ya compilados. **La que usa la VM.**

```bash
scripts/deploy-vm.sh     # tests + build local, sube los artefactos (~2 MB) y reinicia en la VM
```

El script deja `LSS_DOCKERFILE=Dockerfile.prebuilt` en el `.env` de la VM, así
`docker compose up -d --build` usa la imagen liviana. Detalles de la VM (firewall, TLS, swap) en
[`oracle/README-oracle.md`](oracle/README-oracle.md).

## Qué cambió respecto de V1

Ver [`docs/V2.md`](docs/V2.md).
