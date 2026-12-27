/* Rollback con servidor autoritativo. Es lo que hacen los juegos de pelea online de hoy.

   El cliente corre la partida ENTERA, con todos los jugadores, usando la misma simulación que el
   servidor. Con cada snapshot vuelve al estado real, repite los ticks que ese snapshot todavía no
   incluye y sigue. Así los demás se ven en el mismo instante que vos: si tu pie llega, el otro sale
   volando en ese cuadro, y nadie se dibuja encimado con alguien que está "en otro momento". Antes
   cada pantalla mezclaba dos tiempos (vos en el presente, los demás ~50 ms en el pasado), y de ahí
   salían los golpes al revés, los muñecos encimados y los saltos.

   La línea de tiempo son tus propios frames de input: el "momento k" es la partida justo después de
   aplicar tu frame k. En pantalla se muestra el momento `seq - delay`: esos pocos ticks de espera
   dan tiempo a que lleguen las teclas de los demás y casi no haya que adivinar. La espera se
   disimula arrancando en el acto la carga de tu golpe, que llega estirada justo al impacto.

   Los KOs, las rondas, los orbes y los puntos no se adivinan nunca: los decide el servidor. */

import {
  ATTACKS, IN_JUMP, IN_KICK, IN_LEFT, IN_PUNCH, IN_RIGHT, NET_TUNING, PHASES, GAME_MODES, Sim, TICK_MS,
  applyInputBits, pickMove, restorePlayer, unpackPlayer,
  type MapDef, type MoveId, type NetPlayer, type Player, type SimEvent, type Snapshot,
} from "@lss/shared";
import { lerpAnim, snapAnim } from "./animLerp";
import type { RenderPlayer } from "../render/art/stickman";

type Shown = RenderPlayer & Pick<Player, "attackCooldown" | "atkN" | "frz">;
interface Moment { seq: number; players: Map<number, Shown> }
interface Offset { x: number; y: number }

/** Corrección más grande que se disuelve; más que esto es un salto de verdad (reapareció). */
const SNAP_PX = 240;
/** Muestras de la ida y vuelta para calcular la espera (~3 s de snapshots). */
const LOOP_WINDOW = 180;
const HISTORY = 40;
/** Un mismo salto o aterrizaje puede predecirse y confirmarse con algunos ticks de diferencia. */
const SAME_MOVE_TICKS = 15;
const SAME_ATTACK_TICKS = 120;

function photograph(p: Player): Shown {
  return { ...p, attack: p.attack ? { type: p.attack.type, t: p.attack.t, dur: p.attack.dur, mv: p.attack.mv } : null, power: p.power ? { ...p.power } : null };
}

export class Rollback {
  readonly sim = new Sim();
  meId: number | null = null;
  /** Último frame de input propio generado. */
  seq = 0;
  /** Espera actual de las teclas propias, en ticks (se mueve de a poco hacia la que conviene). */
  delay: number = NET_TUNING.DELAY_MIN;
  readonly stats = { predErr: 0, predErrMax: 0, loop: 0, ahead: 0 };

  private alpha = 0;
  private acc = 0;
  private acked = 0;
  private round = -1;
  private stopped = true;
  private pending: [number, number][] = [];
  private moments: Moment[] = [];
  /** Teclas de los demás que el servidor ya tenía pero no había aplicado, y cuántas ya se usaron. */
  private queued = new Map<number, number[]>();
  private since = 0;
  private offsets = new Map<number, Offset>();
  private loops: number[] = [];
  private confirmed: { at: number; e: SimEvent }[] = [];
  private heard = new Map<string, number>();
  /** Por jugador: qué golpe se está mostrando y por dónde va su animación (ms). */
  private poses = new Map<number, { n: number; age: number }>();
  private shown: RenderPlayer[] = [];

  /** `play`: efectos y sonidos de lo que pasa, una sola vez cada cosa. */
  constructor(private play: (e: SimEvent) => void) {}

  reset() {
    this.pending = [];
    this.moments = [];
    this.confirmed = [];
    this.loops = [];
    this.offsets.clear();
    this.poses.clear();
    this.heard.clear();
    this.queued.clear();
    this.shown = [];
    this.round = -1;
    this.stopped = true;
  }

  /* ---------------------------------------------------------------- tiempo */
  private get head(): number { return this.moments.length ? this.moments[this.moments.length - 1].seq : 0; }

  /** Momento que se está viendo (con fracción). */
  private get now(): number {
    if (this.stopped) return this.head;
    return Math.min(this.seq + this.alpha - 1 - this.delay, this.acked + NET_TUNING.PREDICT_MAX);
  }

  /** Avanza el reloj local. `bits` se consulta una vez por tick; devuelve los frames a mandar. */
  update(dt: number, running: boolean, bits: () => number): [number, number][] {
    const out: [number, number][] = [];
    this.acc += dt;
    let steps = 0;
    while (this.acc >= TICK_MS) {
      this.acc -= TICK_MS;
      if (++steps > 6) { this.acc = 0; break; } // la pestaña estuvo congelada: no recuperar el atraso
      if (!running) continue;
      const frame: [number, number] = [++this.seq, bits()];
      this.pending.push(frame);
      if (this.pending.length > 180) this.pending.shift();
      out.push(frame);
    }
    this.alpha = Math.max(0, Math.min(1, this.acc / TICK_MS));
    this.tuneDelay(dt);
    this.advance();
    for (const [id, o] of this.offsets) {
      const k = Math.exp(-dt / (id === this.meId ? NET_TUNING.SMOOTH_ME_MS : NET_TUNING.SMOOTH_OTHERS_MS));
      o.x *= k; o.y *= k;
      if (Math.abs(o.x) + Math.abs(o.y) < 0.05) this.offsets.delete(id);
    }
    this.flushConfirmed();
    this.shown = this.compose(dt);
    return out;
  }

  /** Jugadores tal como se ven en este cuadro. */
  view(): RenderPlayer[] { return this.shown; }

  /* La espera que hace falta para no adivinar más de PREDICT_TARGET ticks. En una conexión tan buena
     que no hay nada que adivinar, baja de DELAY_MIN: esperar de más no serviría para nada. */
  private tuneDelay(dt: number) {
    if (this.loops.length < 20) return;
    const need = this.stats.loop - 1;
    const want = Math.min(NET_TUNING.DELAY_MAX, Math.max(1, need - NET_TUNING.PREDICT_TARGET, Math.min(need, NET_TUNING.DELAY_MIN)));
    // de a poco: el tiempo corre como mucho 4% más rápido o más lento, no se nota
    const max = (dt / TICK_MS) * 0.04;
    const d = want - this.delay;
    if (Math.abs(d) > 0.25 || Math.abs(this.delay - Math.round(this.delay * 4) / 4) > 0.01) this.delay += Math.max(-max, Math.min(max, d));
  }

  private measureLoop(ack: number) {
    this.loops.push(this.seq + this.alpha - ack);
    if (this.loops.length > LOOP_WINDOW) this.loops.shift();
    if (this.loops.length % 10 === 0 || this.loops.length < 20 || this.stats.loop === 0 || this.seq % 15 === 0) {
      const s = this.loops.slice().sort((a, b) => a - b);
      this.stats.loop = s[Math.min(s.length - 1, Math.floor(s.length * 0.9))];
    }
  }

  /* ---------------------------------------------------------------- simulación */
  private advance() {
    if (this.stopped || !this.moments.length) return;
    const to = Math.ceil(this.now - 1e-6);
    while (this.head < to) this.step(this.head + 1);
  }

  private step(k: number) {
    const i = this.pending.length ? k - this.pending[0][0] : -1;
    for (const id of this.sim.roster) {
      const p = this.sim.players[id];
      if (!p) continue;
      const bits = id === this.meId ? this.pending[i]?.[1] : this.queued.get(id)?.[this.since];
      if (bits !== undefined) applyInputBits(p, bits);
    }
    this.since++;
    this.sim.stepReplica(TICK_MS);
    for (const e of this.sim.drainEvents()) this.foresee(e, k);
    this.record(k);
  }

  private record(seq: number) {
    const players = new Map<number, Shown>();
    for (const id of this.sim.roster) {
      const p = this.sim.players[id];
      if (p) players.set(id, photograph(p));
    }
    this.moments.push({ seq, players });
    if (this.moments.length > HISTORY) this.moments.shift();
  }

  onSnapshot(s: Snapshot, map: MapDef) {
    const before = this.sample();
    const nps = s.p.map(unpackPlayer);
    const phase = PHASES[s.ph] || "lobby";
    const newRound = s.r !== this.round || map !== this.sim.currentMap;
    const sim = this.sim;
    this.round = s.r;
    sim.currentMap = map;
    sim.phase = phase;
    sim.gameMode = GAME_MODES[s.gm] || "normal";
    sim.roster = s.ro.filter((id) => nps.some((np) => np.id === id));
    for (const np of nps) restorePlayer(sim.players[np.id] || sim.addPlayer(np.id), np);

    const me = nps.find((np) => np.id === this.meId);
    const ack = me ? me.ack : this.head;
    // volvió a la partida después de recargar la página: sigue la numeración que el servidor conoce
    if (ack > this.seq) { this.seq = ack; this.pending = []; }
    let drop = 0;
    while (drop < this.pending.length && this.pending[drop][0] <= ack) drop++;
    if (drop) this.pending.splice(0, drop);
    this.acked = ack;
    this.since = 0;
    this.queued.clear();
    for (const [id, ...bits] of s.q || []) this.queued.set(id, bits);
    this.stopped = phase === "final" || phase === "lobby";
    if (!this.stopped) this.measureLoop(ack);

    this.moments = newRound ? [] : this.moments.filter((m) => m.seq < ack);
    this.record(ack);
    const respawned = new Set<number>();
    for (const e of s.e || []) {
      if (e.k === "respawn") respawned.add(e.id);
      this.confirmed.push({ at: ack, e });
    }
    this.advance();
    this.stats.ahead = this.stats.ahead * 0.95 + Math.max(0, this.head - ack) * 0.05;

    if (newRound) { this.offsets.clear(); this.poses.clear(); return; }
    this.absorb(before, nps, respawned);
  }

  /** Lo que cambió en pantalla por la corrección se disuelve de a poco en vez de saltar. */
  private absorb(before: Map<number, Shown>, nps: NetPlayer[], respawned: Set<number>) {
    const after = this.sample();
    for (const { id } of nps) {
      const a = before.get(id), b = after.get(id);
      if (!a || !b || !a.alive || !b.alive || respawned.has(id)) { this.offsets.delete(id); continue; }
      const dx = a.x - b.x, dy = a.y - b.y;
      if (id === this.meId) {
        const err = Math.hypot(dx, dy);
        this.stats.predErr = this.stats.predErr * 0.9 + err * 0.1;
        this.stats.predErrMax = Math.max(this.stats.predErrMax * 0.995, err);
      }
      if (dx === 0 && dy === 0) continue;
      const o = this.offsets.get(id) || { x: 0, y: 0 };
      o.x += dx; o.y += dy;
      if (Math.hypot(o.x, o.y) > SNAP_PX) this.offsets.delete(id);
      else this.offsets.set(id, o);
    }
  }

  /* ---------------------------------------------------------------- efectos */
  private already(key: string, k: number, within: number): boolean {
    const at = this.heard.get(key);
    if (at !== undefined && Math.abs(k - at) < within) return true;
    this.heard.set(key, k);
    if (this.heard.size > 300) for (const [q, v] of this.heard) if (k - v > SAME_ATTACK_TICKS) this.heard.delete(q);
    return false;
  }

  private seen(e: SimEvent, k: number): boolean {
    switch (e.k) {
      case "hit": return this.already(`h${e.id}:${e.n}:${e.t}`, k, SAME_ATTACK_TICKS);
      case "swing": return this.already(`s${e.id}:${e.n}`, k, SAME_ATTACK_TICKS);
      case "jump": return this.already(`j${e.id}:${e.dbl}`, k, SAME_MOVE_TICKS);
      case "land": return this.already(`l${e.id}`, k, SAME_MOVE_TICKS);
      default: return false;
    }
  }

  /* Los golpes suenan en el cuadro en que se ven, los tire quien los tire; los que entran justo,
     de refilón, esperan al servidor. Los saltos, caídas y golpes al aire de los demás también
     esperan: es un tick o dos y así nunca suena algo que no pasó. */
  private foresee(e: SimEvent, k: number) {
    const own = (e.k === "swing" || e.k === "jump" || e.k === "land") && e.id === this.meId;
    const sure = own || (e.k === "hit" && this.solid(e.id, e.t, ATTACKS[e.a].reach, k - this.acked));
    if (sure && !this.seen(e, k)) this.play(e);
  }

  /** ¿El golpe entra con margen? Cuantos más ticks adivinados, más margen se pide. */
  private solid(from: number, to: number, reach: number, ticks: number): boolean {
    const p = this.sim.players[from], o = this.sim.players[to];
    const dx = (o.x - p.x) * p.facing;
    const spare = Math.min(reach - dx, dx + 6);
    return spare > NET_TUNING.HIT_MARGIN_X * ticks && 60 - Math.abs(o.y - p.y - 10) > NET_TUNING.HIT_MARGIN_Y * ticks;
  }

  private flushConfirmed() {
    const now = this.now;
    let n = 0;
    while (n < this.confirmed.length && this.confirmed[n].at - 1 <= now) n++;
    for (const { at, e } of this.confirmed.splice(0, n)) if (!this.seen(e, at)) this.play(e);
  }

  /* ---------------------------------------------------------------- dibujo */
  private sample(): Map<number, Shown> {
    const out = new Map<number, Shown>();
    const ms = this.moments;
    if (!ms.length) return out;
    const now = this.now;
    let i = ms.length - 1;
    while (i > 0 && ms[i].seq > now) i--;
    const a = ms[i], b = ms[Math.min(i + 1, ms.length - 1)];
    const f = b.seq > a.seq ? Math.max(0, Math.min(1, (now - a.seq) / (b.seq - a.seq))) : 1;
    for (const [id, pb] of b.players) {
      const pa = a.players.get(id);
      if (!pa || pa === pb || pa.alive !== pb.alive || Math.abs(pa.x - pb.x) > 120 || Math.abs(pa.y - pb.y) > 160) { out.set(id, { ...pb }); continue; }
      out.set(id, { ...(f < 0.5 ? pa : pb), ...lerpAnim(snapAnim(pa), snapAnim(pb), f, (b.seq - a.seq) * TICK_MS), atkN: pb.atkN, facing: pa.atkN !== pb.atkN || f >= 0.5 ? pb.facing : pa.facing });
    }
    return out;
  }

  private compose(dt: number): RenderPlayer[] {
    const out: RenderPlayer[] = [];
    for (const [id, p] of this.sample()) {
      const o = this.offsets.get(id);
      if (o) { p.x += o.x; p.y += o.y; }
      if (p.alive) this.windUp(id, p, dt);
      else {
        // el KO lo agarró en medio de un golpe: queda en la pose que se estaba viendo
        const pose = this.poses.get(id);
        if (p.attack && pose?.n === p.atkN) p.attack = { ...p.attack, t: p.attack.dur - pose.age };
      }
      out.push(p);
    }
    return out;
  }

  /** El golpe propio que ya apretaste y todavía no se ve empezar (`k`: el momento en que arranca). */
  private nextAttack(id: number, p: Shown, now: number): { k: number; n: number; type: "punch" | "kick"; mv: MoveId; facing: number } | null {
    // el servidor va más adelante que la pantalla: ya se sabe que salió
    for (const m of this.moments) {
      if (m.seq - 1 < now) continue;
      const q = m.players.get(id);
      if (q?.attack && q.atkN !== p.atkN) return { k: m.seq, n: q.atkN, type: q.attack.type, mv: q.attack.mv ?? "tsuki", facing: q.facing };
    }
    if (p.frz > 0) return null;
    let jumps = false;
    for (const [k, bits] of this.pending) {
      if (k <= this.head) continue;
      jumps ||= !!(bits & IN_JUMP);
      if (!(bits & (IN_PUNCH | IN_KICK))) continue;
      const last = this.sim.players[id];
      if (!last || last.frz > 0 || last.attackCooldown - (k - 1 - this.head) * TICK_MS > 0) return null;
      const type = bits & IN_KICK ? "kick" : "punch";
      // la figura sale de cómo va a estar en ese tick: con las teclas de ese momento, no las de ahora
      const dir = last.hitStunT > 0 ? 0 : (bits & IN_RIGHT ? 1 : 0) - (bits & IN_LEFT ? 1 : 0);
      const up = jumps && last.jumpsLeft > 0;
      const mv = pickMove({ grounded: last.grounded && !up, vx: dir, vy: up ? -1 : last.vy, mv: last.mv, chainT: last.chainT - (k - this.head) * TICK_MS }, type);
      return { k, n: (last.atkN + 1) & 255, type, mv, facing: dir || last.facing };
    }
    return null;
  }

  /* La simulación dice cuándo llega el pie; la animación se acomoda para llegar justo ahí. El golpe
     propio arranca apenas apretás (antes de que el tick se aplique) y se estira un poco. El de un
     rival puede enterarse tarde: se muestra desde el principio, apurado, en vez de aparecer por la
     mitad. */
  private windUp(id: number, p: Shown, dt: number) {
    let type = p.attack?.type, mv = p.attack?.mv, n = p.atkN, left = 0;
    if (p.attack) left = ATTACKS[p.attack.type].startup - (p.attack.dur - p.attack.t);
    if (id === this.meId && !this.stopped) {
      const now = this.now;
      const next = this.nextAttack(id, p, now);
      if (next) {
        type = next.type; mv = next.mv; n = next.n; p.facing = next.facing; left = (next.k - 1 - now) * TICK_MS + ATTACKS[type].startup;
        const e: SimEvent = { k: "swing", id, a: type, n };
        if (!this.seen(e, next.k)) this.play(e);
      }
      // agacharse antes de saltar mientras la tecla espera su turno
      const jump = this.pending.find(([k, b]) => k > now && b & IN_JUMP);
      if (jump && p.grounded && p.jumpsLeft && !p.attack) p.squash = Math.max(p.squash, 0.25 * Math.max(0, 1 - (jump[0] - now) / (this.delay + 1)));
    }
    if (!type) { this.poses.delete(id); return; }
    const def = ATTACKS[type], real = def.startup - left;
    let pose = this.poses.get(id);
    if (!pose || pose.n !== n) this.poses.set(id, (pose = { n, age: 0 }));
    const rate = left > 0 ? Math.min(6, (def.startup - pose.age) / (left + dt)) : 3;
    pose.age = Math.min(left > 0 ? def.startup : real, pose.age + dt * Math.max(0, rate));
    p.attack = { type, mv, dur: def.dur, t: def.dur - pose.age };
    p.atkN = n;
  }
}
