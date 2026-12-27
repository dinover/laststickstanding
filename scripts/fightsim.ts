/* Pelea online simulada con reloj virtual: el servidor REAL (packages/server/src/rooms.ts) y N clientes
   con el rollback REAL (packages/client/src/game/rollback.ts), unidos por una red con demora y
   variación. No abre sockets ni espera: 60 s de pelea tardan un par de segundos.

   Mide lo que se ve en cada pantalla:
   - encimados: % de cuadros con dos muñecos más juntos de lo que estuvieron en el servidor;
   - tirones: saltos de más de 45 px (fuerte) o 32 px (mediano) en un tick, por minuto y pantalla;
   - desacuerdo: cuánto difiere la posición de un mismo muñeco entre pantallas en el mismo instante;
   - al revés: pantallas donde alguien salió volando antes de que llegara el pie;
   - de más / perdidos: golpes que sonaron sin haber existido, o que existieron y no sonaron.

   Uso:  npx tsx scripts/fightsim.ts [jugadores] [red] [escena] [segundos] [semillas]
     red:     lan | normal | mala | mixta          escena: piso | partida
   Variables FS_* pisan NET_TUNING (FS_DELAY_MIN=2, FS_PREDICT_TARGET=3...). */

import { BOT_DIFFICULTY, BotAI, IN_JUMP, IN_KICK, IN_LEFT, IN_PUNCH, IN_RIGHT, NET_TUNING, TICK_MS, decode, encode, type InputKey, type MapDef, type ServerMsg, type SimEvent, type Snapshot } from "@lss/shared";
import { createRoom, handleRoomMessage, joinRoom, rooms, type SocketMeta } from "../packages/server/src/rooms";
import { Rollback } from "../packages/client/src/game/rollback";

const N = Number(process.argv[2]) || 2;
const NET = process.argv[3] || "normal";
const SCENE = process.argv[4] || "piso";
const SECONDS = Number(process.argv[5]) || 6;
const SEEDS = Number(process.argv[6]) || 3;
for (const k of Object.keys(NET_TUNING)) if (process.env["FS_" + k]) (NET_TUNING as unknown as Record<string, number>)[k] = Number(process.env["FS_" + k]);

const NETS: Record<string, { rtt: number[]; jitter: number }> = {
  lan: { rtt: [2], jitter: 2 },
  normal: { rtt: [40, 40, 60, 20, 80, 40, 60, 80], jitter: 12 },
  mala: { rtt: [100, 130, 80, 150, 110, 100, 130, 150], jitter: 35 },
  mixta: { rtt: [20, 40, 160, 30, 120, 40, 20, 60], jitter: 18 },
};
const PLACES: [number, 1 | -1][] = [[500, 1], [538, -1], [596, -1], [448, 1], [650, -1], [396, 1], [704, -1], [344, 1]];

/* ---- reloj virtual: el servidor no se entera de que el tiempo es de mentira */
let NOW = 1000;
performance.now = () => NOW;
let intervals: { fn: () => void; every: number; at: number }[] = [];
globalThis.setInterval = ((fn: () => void, every: number) => { const t = { fn, every, at: NOW + every }; intervals.push(t); return t; }) as unknown as typeof setInterval;
globalThis.clearInterval = ((t: unknown) => { intervals = intervals.filter((x) => x !== t); }) as typeof clearInterval;

function rng(seed: number) { let s = seed >>> 0; return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; }; }

interface Frame { t: number; x: number[]; y: number[]; kbx: number[]; age: (number | null)[]; atk: number[]; alive: boolean[] }
interface Truth { t: number; x: number[]; y: number[] }
const T: Record<string, number> = { cuadros: 0, encimados: 0, fuertes: 0, medianos: 0, golpes: 0, "al revés": 0, vistos: 0, "de más": 0, perdidos: 0, repetidos: 0, "animación rota": 0, KOs: 0, rondas: 0 };
const late: number[] = [], apart: number[] = [], delays: number[] = [], ahead: number[] = [];
let minutes = 0, bytes = 0, snaps = 0;

for (let seed = 1; seed <= SEEDS; seed++) run(seed);

function run(seed: number) {
  const { rtt, jitter } = NETS[NET], rand = rng(seed * 7919 + 13);
  Math.random = rng(seed * 31 + 7);
  NOW = 1000; intervals = []; rooms.clear();
  const wire: { at: number; fn: () => void }[] = [], last: Record<string, number> = {};
  const post = (ch: string, i: number, fn: () => void) => { const at = Math.max(NOW + rtt[i % rtt.length] / 2 + rand() * jitter, last[ch + i] || 0); last[ch + i] = at; wire.push({ at, fn }); };
  const ids = Array.from({ length: N }, (_, i) => i);
  const room = createRoom(() => false)!;
  const sim = room.sim;

  const clients = ids.map((i) => {
    const heard: { e: SimEvent; t: number }[] = [];
    const c = {
      i, roll: new Rollback((e) => { heard.push({ e, t: NOW }); }), heard, map: null as MapDef | null, phase: 0,
      held: { left: false, right: false }, edge: 0, next: 1000 + rand() * 16, last: 1000, log: [] as Frame[],
      onMsg(m: ServerMsg) { if (m.t === "started") this.roll.reset(); if (m.t !== "s") return; const s = m as Snapshot; if (s.m) this.map = s.m; if (!this.map) return; this.phase = s.ph; this.roll.meId = i; this.roll.onSnapshot(s, this.map); },
      key(k: InputKey, down: boolean) { if (k === "left" || k === "right") this.held[k] = down; else if (down) this.edge |= k === "jump" ? IN_JUMP : k === "kick" ? IN_KICK : IN_PUNCH; },
    };
    const ws = { readyState: 1, bufferedAmount: 0, send(d: Uint8Array) { const copy = d.slice(); if (i === 0) { bytes += copy.length; snaps++; } post("d", i, () => c.onMsg(decode<ServerMsg>(copy))); } };
    joinRoom(room, ws as never, { room: null, playerId: null } as SocketMeta, "P" + i, null, null);
    return c;
  });
  handleRoomMessage(room, room.players.get(0)!, { t: "start" });

  const truth: Truth[] = [], hits: { t: number; e: Extract<SimEvent, { k: "hit" }> }[] = [];
  if (SCENE === "piso") {
    sim.noOrbs = true;
    sim.currentMap = { ...sim.currentMap, hazards: [], platforms: [{ x: -50, y: 500, w: 1260, h: 30 }] };
    ids.forEach((i) => Object.assign(sim.players[i], { x: PLACES[i][0], y: 500, vx: 0, vy: 0, grounded: true, facing: PLACES[i][1] }));
  }
  const step = sim.step.bind(sim), drain = sim.drainEvents.bind(sim);
  sim.step = (dt, sub) => { if (SCENE === "piso") for (const i of ids) sim.players[i].hp = 100; step(dt, sub); truth.push({ t: NOW, x: ids.map((i) => sim.players[i].x), y: ids.map((i) => sim.players[i].y) }); };
  sim.drainEvents = () => { const ev = drain(); for (const e of ev) { if (e.k === "hit") hits.push({ t: NOW, e }); if (e.k === "ko") T.KOs++; if (e.k === "round") T.rondas++; } return ev; };

  const brains = clients.map((c) => {
    if (SCENE === "piso") return null;
    const bots = new BotAI(c.roll.sim);
    c.roll.sim.handleInput = (id, k, down) => { if (id === c.i) c.key(k as InputKey, down); };
    return bots;
  });
  const ai = ids.map((i) => ({ r: rng(seed * 101 + i * 17), next: 0, dir: 0 }));
  const t0 = 2600, end = t0 + SECONDS * 1000;

  function think(i: number) {
    const c = clients[i], me = c.log[c.log.length - 1];
    if (!me) return;
    if (brains[i]) {
      const s = c.roll.sim, target = s.roster.filter((o) => o !== i && s.players[o]?.alive).sort((a, b) => Math.abs(s.players[a].x - s.players[i].x) - Math.abs(s.players[b].x - s.players[i].x))[0];
      if (target !== undefined && s.players[i]?.alive) brains[i]!.tick(i, target, TICK_MS, BOT_DIFFICULTY.hard);
      return;
    }
    const a = ai[i];
    if (NOW < t0 || NOW < a.next) return;
    a.next = NOW + 70 + a.r() * 120;
    let b = -1, bd = 1e9;
    for (const m of ids) { if (m === i) continue; const d = Math.abs(me.x[m] - me.x[i]) + Math.abs(me.y[m] - me.y[i]) * 0.5; if (d < bd) { bd = d; b = m; } }
    const z = a.r();
    let dir = Math.sign(me.x[b] - me.x[i]) || 1;
    if (z < 0.18) dir = -dir; else if (z < 0.26) dir = 0;
    if (dir !== a.dir) { c.key("left", dir < 0); c.key("right", dir > 0); a.dir = dir; }
    if (a.r() < 0.1) c.key("jump", true);
    if (bd < 48 && a.r() < 0.55) c.key(process.env.FS_PUNCH && a.r() < 0.5 ? "punch" : "kick", true);
  }

  for (; NOW < end; NOW += 0.5) {
    for (let i = 0; i < wire.length;) if (wire[i].at <= NOW) wire.splice(i, 1)[0].fn(); else i++;
    for (const iv of intervals.slice()) if (NOW >= iv.at) { iv.at += iv.every; iv.fn(); }
    if (SCENE === "piso" && sim.phase !== "fight") sim.phase = "fight";
    for (const c of clients) {
      if (NOW < c.next) continue;
      const dt = NOW - c.last; c.last = NOW; c.next = NOW + 15.167 + rand() * 3;
      think(c.i);
      const frames = c.roll.update(dt, c.phase >= 1 && c.phase <= 3, () => { const b = (c.held.left ? IN_LEFT : 0) | (c.held.right ? IN_RIGHT : 0) | c.edge; c.edge = 0; return b; });
      if (frames.length) { const raw = encode({ t: "in", f: frames }); post("u", c.i, () => handleRoomMessage(room, room.players.get(c.i)!, decode(raw))); }
      const v = c.roll.view();
      if (v.length < N) continue;
      const by = ids.map((i) => v.find((p) => p.id === i)!);
      if (by.some((p) => !p)) continue;
      c.log.push({ t: NOW, x: by.map((p) => p.x), y: by.map((p) => p.y), kbx: by.map((p) => p.kbx || 0), alive: by.map((p) => p.alive), age: by.map((p) => (p.attack ? p.attack.dur - p.attack.t : null)), atk: by.map((p) => (p as unknown as { atkN: number }).atkN) });
      if (NOW > t0) { delays.push(c.roll.delay); ahead.push(c.roll.stats.ahead); }
    }
  }
  measure(clients, truth, hits, ids, t0, end);
}

function measure(clients: { i: number; log: Frame[]; heard: { e: SimEvent; t: number }[] }[], S: Truth[], hits: { t: number; e: Extract<SimEvent, { k: "hit" }> }[], ids: number[], t0: number, end: number) {
  minutes += (end - t0) / 60000;
  const near = (t: number) => { let lo = 0, hi = S.length - 1; while (lo < hi) { const m = (lo + hi) >> 1; if (S[m].t < t) lo = m + 1; else hi = m; } return lo; };
  const live = hits.filter((h) => h.t > t0 && h.t < end - 400);
  T.golpes += live.length;
  for (const c of clients) {
    const l = c.log;
    const lastFoot = ids.map(() => -1e9), lastFly = ids.map(() => -1e9);
    for (let k = 1; k < l.length; k++) {
      const f = l[k], o = l[k - 1];
      if (f.t < t0) continue;
      T.cuadros++;
      let bad = false;
      const n = Math.max(1, (f.t - o.t) / TICK_MS);
      for (const a of ids) {
        if (f.age[a] !== null && f.age[a]! >= 100) lastFoot[a] = f.t;
        const prev = o.age[a], cur = f.age[a];
        if (!f.alive[a] || !o.alive[a]) continue;
        // la animación de un golpe nunca vuelve para atrás ni aparece por la mitad
        if (cur !== null && f.atk[a] === o.atk[a] ? prev !== null && cur < prev - 1 : cur !== null && cur > 110) { T["animación rota"]++; if (process.env.FS_DEBUG) console.error("anim", c.i, a, "n", o.atk[a], f.atk[a], "edad", prev, cur, "t", Math.round(f.t)); }
        if (f.y[a] < 0) continue;
        const d = Math.hypot(f.x[a] - o.x[a], f.y[a] - o.y[a]) / n;
        if (d > 45 && d < 400) T.fuertes++;
        if (d > 32 && d < 400) {
          // caer desde el cielo al empezar la ronda ya es así de rápido: solo cuenta si el servidor no se movía igual
          let real = 0;
          for (let w = Math.max(1, near(f.t - 170)); w < S.length && S[w].t < f.t + 110; w++) real = Math.max(real, Math.hypot(S[w].x[a] - S[w - 1].x[a], S[w].y[a] - S[w - 1].y[a]));
          if (d > real + 6) T.medianos++;
        }
        if (Math.abs(f.kbx[a]) > 10 && Math.abs(o.kbx[a]) <= 10 && f.t - lastFly[a] > 250) {
          lastFly[a] = f.t;
          if (!ids.some((b) => b !== a && f.t - lastFoot[b] < 160)) T["al revés"]++;
          T.vistos++;
        }
        for (let b = a + 1; b < ids.length; b++) {
          if (!f.alive[b] || Math.abs(f.y[a] - f.y[b]) > 35) continue;
          const d2 = Math.abs(f.x[a] - f.x[b]);
          if (d2 > 16) continue;
          let sd = 1e9;
          for (let w = near(f.t - 170); w < S.length && S[w].t < f.t + 110; w++) if (Math.abs(S[w].y[a] - S[w].y[b]) < 50) sd = Math.min(sd, Math.abs(S[w].x[a] - S[w].x[b]));
          if (sd - d2 > 8) bad = true;
        }
      }
      if (bad) T.encimados++;
    }
    // del cuadro en que llega el pie en esta pantalla al efecto del golpe
    for (const h of c.heard) if (h.e.k === "hit" && h.t > t0) { const e = h.e; const f = l.find((q) => Math.abs(q.t - h.t) < 260 && q.atk[e.id] === e.n && q.age[e.id] !== null && q.age[e.id]! >= (e.a === "kick" ? 100 : 45)); if (f) late.push(h.t - f.t); }
    const rang = new Map<string, number>();
    for (const h of c.heard) if (h.e.k === "hit" && h.t > t0 - 300) { const key = h.e.id + ":" + h.e.n + ":" + h.e.t; rang.set(key, (rang.get(key) || 0) + 1); if (!hits.some((q) => q.e.id === (h.e as never as { id: number }).id && q.e.n === (h.e as never as { n: number }).n && q.e.t === (h.e as never as { t: number }).t && Math.abs(q.t - h.t) < 700)) T["de más"]++; }
    for (const v of rang.values()) if (v > 2) T.repetidos++;
    for (const h of live) if (!c.heard.some((q) => q.e.k === "hit" && q.e.id === h.e.id && q.e.n === h.e.n && q.e.t === h.e.t && Math.abs(q.t - h.t) < 700)) T.perdidos++;
  }
  const ix = clients.map(() => 0);
  for (let t = t0 + 20; t < end - 20; t += 50) {
    const F = clients.map((c, i) => { const l = c.log; while (ix[i] < l.length - 1 && l[ix[i] + 1].t <= t) ix[i]++; return l[ix[i]]; });
    if (F.some((f) => !f)) continue;
    for (const a of ids) {
      if (F.some((f) => !f.alive[a] || f.y[a] < 0 || f.y[a] > 700)) continue;
      let m = 0;
      for (let p = 0; p < F.length; p++) for (let z = p + 1; z < F.length; z++) m = Math.max(m, Math.hypot(F[p].x[a] - F[z].x[a], F[p].y[a] - F[z].y[a]));
      apart.push(m);
    }
  }
}

const q = (a: number[], p: number) => { const s = a.slice().sort((x, y) => x - y); return s.length ? s[Math.min(s.length - 1, Math.floor(s.length * p))] : NaN; };
const per = (n: number) => +(n / minutes / N).toFixed(1);
console.log(JSON.stringify({
  j: N, red: NET, escena: SCENE,
  "% encimados": +((100 * T.encimados) / T.cuadros).toFixed(2), "fuertes/min": per(T.fuertes), "medianos/min": per(T.medianos),
  "desacuerdo px": Math.round(q(apart, 0.5)), p95: Math.round(q(apart, 0.95)),
  "al revés": T["al revés"] + "/" + T.vistos, golpes: T.golpes, "de más/min": per(T["de más"]), perdidos: T.perdidos, repetidos: T.repetidos, "anim rota/min": per(T["animación rota"]),
  "efecto ms": Math.round(q(late, 0.5)) + "/" + Math.round(q(late, 0.95)), "espera ms": Math.round(q(delays, 0.5) * TICK_MS), "adivina ticks": +q(ahead, 0.5).toFixed(1), KOs: T.KOs, rondas: T.rondas, "KB/s": +((bytes / (snaps || 1)) * 60 / 1024).toFixed(1),
}));
