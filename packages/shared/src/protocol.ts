/* Protocolo de red. Binario (MessagePack vía msgpackr) en vez del JSON de V1, con los jugadores
   del snapshot empaquetados como tuplas cuantizadas: el snapshot típico baja de ~2.3 KB a unos
   pocos cientos de bytes.

   Los mensajes del cliente se validan con zod en el servidor (antes era validación a mano,
   mensaje por mensaje). */

import { Packr } from "msgpackr";
import { INPUT_KEYS, POWER_TYPES } from "./constants";
import { MOVE_IDS, type MoveId } from "./sim/moves";
import type { GameMode, Phase, Player, SimEvent } from "./sim/types";
import type { MapDef } from "./world/types";

const packr = new Packr({ useRecords: false, int64AsType: "number" });

export function encode(msg: unknown): Uint8Array {
  return packr.pack(msg);
}

export function decode<T = unknown>(buf: Uint8Array | ArrayBuffer): T {
  const u8 = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  return packr.unpack(u8) as T;
}

/* ---------------------------------------------------------------- input por tick */
/* El cliente manda un frame de input por tick de simulación (60/s). Los flancos (salto, piña,
   patada) son "se apretó desde el frame anterior"; izquierda/derecha son estado sostenido. */
export const IN_LEFT = 1, IN_RIGHT = 2, IN_JUMP = 4, IN_PUNCH = 8, IN_KICK = 16;

export interface InputFrame {
  seq: number;
  bits: number;
}

/** Aplica un frame de input a un jugador (el servidor y la copia del cliente usan esto mismo). */
export function applyInputBits(p: Player, bits: number): void {
  p.input.left = !!(bits & IN_LEFT);
  p.input.right = !!(bits & IN_RIGHT);
  if (bits & IN_JUMP) p.jumpEdge = true;
  if (bits & IN_PUNCH) p.punchEdge = true;
  if (bits & IN_KICK) p.kickEdge = true;
}

/* ---------------------------------------------------------------- cliente → servidor */
/* Tipo de los mensajes del cliente. El esquema zod que los valida vive aparte (./schemas.ts,
   solo lo importa el servidor) para que zod no entre en el bundle del navegador. */
export type ClientMsg =
  | { t: "ping"; ts: number }
  | { t: "create"; nick?: string; color?: string | null; hat?: string | null }
  | { t: "join"; code: string; nick?: string; color?: string | null; hat?: string | null }
  | { t: "rejoin"; code: string; token: string }
  | { t: "in"; f: [number, number][] }
  | { t: "setMode"; mode: string }
  | { t: "setRounds"; rounds: number }
  | { t: "start" }
  | { t: "again" }
  | { t: "endMatch" }
  | { t: "leave" }
  | { t: "padCreate"; token?: string }
  | { t: "padTo"; pad: number; data?: unknown }
  | { t: "padAll"; data?: unknown }
  | { t: "padKick"; pad: number; reason?: string | null }
  | { t: "padClose" }
  | { t: "padJoin"; code: string; nick?: string; token?: string }
  | { t: "padInput"; k: (typeof INPUT_KEYS)[number]; d: boolean }
  | { t: "padMsg"; data?: unknown };

/* ---------------------------------------------------------------- servidor → cliente */
export interface LobbyPlayer {
  id: number;
  name: string;
  color: string;
  hat: string;
  connected: boolean;
}

export type ServerMsg =
  | { t: "pong"; ts: number }
  | { t: "joined"; code: string; id: number; owner: number | null; token: string; resumed?: boolean }
  | { t: "lobby"; code: string; owner: number | null; phase: Phase; mode: string; rounds: number; players: LobbyPlayer[] }
  | { t: "started" }
  | { t: "toLobby" }
  | {
      t: "round"; round: number; totalRounds: number | null; mapName: string; infinite: boolean;
      mode: string; rounds: number; stats: Record<number, { kicks: number; punches: number; falls: number; hitsLanded: number; hitsTaken: number }>;
    }
  | { t: "err"; code: string; msg?: string }
  | { t: "rejoinFailed" }
  | Snapshot
  | { t: "padCreated"; code: string; token: string; pads: { pad: number; name: string; connected: boolean }[]; resumed?: boolean }
  | { t: "padJoin"; pad: number; name: string; resumed: boolean }
  | { t: "padLeave"; pad: number }
  | { t: "padGone"; pad: number }
  | { t: "padInput"; pad: number; k: string; d: boolean }
  | { t: "padMsg"; pad?: number; data: unknown }
  | { t: "padJoined"; code: string; pad: number; token: string; name: string }
  | { t: "padErr"; code: string }
  | { t: "padKicked"; reason: string | null }
  | { t: "padClosed" }
  | { t: "padHostGone" }
  | { t: "padHostBack" };

/* ---------------------------------------------------------------- ritmo de red */
/* Rollback (ver game/sessions/online.ts). El cliente corre la partida entera; la ida y vuelta al
   servidor se reparte en dos: los primeros ticks se cubren esperando un poquito tu propia tecla
   (DELAY) y el resto adivinando y corrigiendo. Más espera = controles más lentos pero menos
   correcciones; por eso se ajusta sola a cada conexión. Valores medidos con scripts/fightsim.ts. */
export const NET_TUNING = {
  /** Cada cuántos ticks de simulación sale un snapshot (1 = 60 Hz). */
  SNAPSHOT_EVERY: 1,
  /** Ticks que esperan tus propias teclas antes de aplicarse en tu pantalla. */
  DELAY_MIN: 2,
  DELAY_MAX: 6,
  /** Ticks de adivinanza que se toleran antes de sumar espera. */
  PREDICT_TARGET: 4,
  /** Con la conexión cortada, cuántos ticks se sigue adivinando antes de frenar la pantalla. */
  PREDICT_MAX: 15,
  /** Margen (px por tick adivinado) para dar por seguro un golpe y mostrar su efecto en el acto. */
  HIT_MARGIN_X: 3,
  HIT_MARGIN_Y: 6,
  /** En cuánto se disuelve una corrección (ms): el propio y los demás. */
  SMOOTH_ME_MS: 45,
  SMOOTH_OTHERS_MS: 100,
} as const;

/* ---------------------------------------------------------------- snapshot */
export const PHASES: Phase[] = ["lobby", "fightIntro", "fight", "roundEnd", "final"];
export const GAME_MODES: GameMode[] = ["normal", "koth", "orbking"];

/** Estado de un jugador tal como viaja (y como lo reconstruye el cliente). */
export interface NetPlayer {
  id: number;
  x: number; y: number; vx: number; vy: number; kbx: number;
  alive: boolean; grounded: boolean; facing: 1 | -1; isBot: boolean; isHero: boolean;
  hp: number; walkCycle: number; idleT: number; squash: number;
  hitStunT: number; hitDir: number; jumpAnticT: number; deathFadeT: number;
  power: Player["power"];
  burnT: number; burnFlashT: number; slowT: number;
  attack: { type: "punch" | "kick"; t: number; dur: number; mv: MoveId } | null;
  jumpsLeft: number; attackCooldown: number; jumpBufT: number;
  /** Hay un salto pendiente para el próximo paso (salto guardado que se dispara al aterrizar). */
  jumpEdge: boolean;
  /** Último frame de input de ESTE jugador que el servidor ya aplicó (para reconciliar). */
  ack: number;
  burnTickT: number;
  /** Teclas que tiene apretadas y golpes guardados (los que pidió estando clavado). */
  input: { left: boolean; right: boolean };
  punchEdge: boolean; kickEdge: boolean;
  atkN: number;
  mv: MoveId; chainT: number;
  /** A quiénes ya les pegó el golpe en curso (máscara de ids). */
  hits: number;
  frz: number; frzX: number; frzY: number; frzImm: number;
}

export type PlayerTuple = number[];

const q = (v: number, m: number) => Math.round((v || 0) * m);

export function packPlayer(p: Player, ack: number): PlayerTuple {
  let flags = 0;
  if (p.alive) flags |= 1;
  if (p.grounded) flags |= 2;
  if (p.facing > 0) flags |= 4;
  if (p.isBot) flags |= 8;
  if (p.isHero) flags |= 16;
  // salto pendiente: pedido en el aire y guardado para el paso siguiente al aterrizar. Si no viaja,
  // el cliente lo pierde al reconciliar y el muñeco propio da un tirón de ~100 px.
  if (p.jumpEdge) flags |= 32;
  if (p.punchEdge) flags |= 64;
  if (p.kickEdge) flags |= 128;
  let pBits = 0;
  if (p.power) POWER_TYPES.forEach((k, i) => { if (p.power![k]) pBits |= 1 << i; });
  const atk = p.attack;
  let hits = 0;
  if (atk) for (const id in atk.hitSet) hits |= 1 << Number(id);
  return [
    p.id, q(p.x, 10), q(p.y, 10), q(p.vx, 100), q(p.vy, 100), q(p.kbx, 100), flags, Math.round(p.hp),
    q(p.walkCycle, 1000), q(p.idleT, 100), q(p.squash, 1000), Math.round(p.hitStunT), p.hitDir > 0 ? 1 : -1,
    Math.round(p.jumpAnticT), Math.round(p.deathFadeT), pBits, p.power ? Math.round(p.power.t) : 0,
    Math.round(p.burnT), Math.round(p.burnFlashT), Math.round(p.slowT),
    atk ? (atk.type === "punch" ? 1 : 2) : 0, atk ? Math.round(atk.t) : 0, atk ? atk.dur : 0,
    p.jumpsLeft, ack, Math.round(p.attackCooldown), Math.round(p.jumpBufT),
    // de acá en adelante, lo que hace falta para que el cliente pueda seguir la partida solo
    Math.round(p.burnTickT), (p.input.left ? 1 : 0) | (p.input.right ? 2 : 0), p.atkN, hits,
    p.frz, q(p.frzX, 100), q(p.frzY, 100), p.frzImm, MOVE_IDS.indexOf(p.mv), Math.round(p.chainT),
  ];
}

export function unpackPlayer(t: PlayerTuple): NetPlayer {
  const flags = t[6], pBits = t[15], mv = MOVE_IDS[t[35]] || "tsuki";
  let power: Player["power"] = null;
  if (pBits) {
    power = { t: t[16] };
    POWER_TYPES.forEach((k, i) => { if (pBits & (1 << i)) power![k] = true; });
  }
  return {
    id: t[0], x: t[1] / 10, y: t[2] / 10, vx: t[3] / 100, vy: t[4] / 100, kbx: t[5] / 100,
    alive: !!(flags & 1), grounded: !!(flags & 2), facing: flags & 4 ? 1 : -1, isBot: !!(flags & 8), isHero: !!(flags & 16), jumpEdge: !!(flags & 32),
    hp: t[7], walkCycle: t[8] / 1000, idleT: t[9] / 100, squash: t[10] / 1000, hitStunT: t[11], hitDir: t[12],
    jumpAnticT: t[13], deathFadeT: t[14], power, burnT: t[17], burnFlashT: t[18], slowT: t[19],
    attack: t[20] ? { type: t[20] === 1 ? "punch" : "kick", t: t[21], dur: t[22], mv } : null,
    jumpsLeft: t[23], ack: t[24], attackCooldown: t[25], jumpBufT: t[26],
    burnTickT: t[27], input: { left: !!(t[28] & 1), right: !!(t[28] & 2) }, punchEdge: !!(flags & 64), kickEdge: !!(flags & 128),
    atkN: t[29], hits: t[30], frz: t[31], frzX: t[32] / 100, frzY: t[33] / 100, frzImm: t[34], mv, chainT: t[36],
  };
}

/** Pisa el jugador de una Sim con el estado que mandó el servidor. */
export function restorePlayer(p: Player, np: NetPlayer): void {
  const { ack: _ack, hits, attack, ...rest } = np;
  Object.assign(p, rest);
  p.attack = null;
  if (attack) {
    p.attack = { ...attack, hitSet: {} };
    for (let id = 0; hits >> id; id++) if (hits & (1 << id)) p.attack.hitSet[id] = true;
  }
}

export interface Snapshot {
  t: "s";
  /** Tick del servidor. */
  n: number;
  ph: number;
  r: number;
  tr: number | null;
  gm: number;
  ro: number[];
  sc: [number, number][];
  p: PlayerTuple[];
  /** Teclas que ya llegaron al servidor pero todavía no aplicó: [id, bits del próximo tick, ...]. */
  q?: number[][];
  o: [number, number, number, number] | null;
  h: [number, number, number] | null;
  ok: number;
  /** Mapa completo: solo cuando cambió (o para quien recién entra). */
  m?: MapDef;
  /** Eventos de la simulación desde el snapshot anterior (efectos + audio para todos). */
  e?: SimEvent[];
}

export function orbTuple(orb: { type: string; x: number; y: number; bornT: number } | null): Snapshot["o"] {
  if (!orb) return null;
  return [POWER_TYPES.indexOf(orb.type as (typeof POWER_TYPES)[number]), q(orb.x, 10), q(orb.y, 10), Math.round(orb.bornT)];
}

export function orbFromTuple(t: Snapshot["o"]) {
  if (!t) return null;
  return { type: POWER_TYPES[t[0]] || "fuego", x: t[1] / 10, y: t[2] / 10, bornT: t[3] };
}
