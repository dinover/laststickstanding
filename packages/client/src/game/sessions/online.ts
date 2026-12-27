/* Partida online con servidor autoritativo. La red en sí (correr la partida entera acá, corregirla con
   cada snapshot y mostrar a todos en el mismo instante) vive en game/rollback.ts. Esta sesión junta
   el teclado, el HUD, los carteles y los efectos.

   - INPUT POR TICK: se manda un frame de input por tick (izquierda/derecha sostenidas + flancos de
     salto/piña/patada) con número de secuencia; el servidor contesta hasta cuál aplicó.
   - EFECTOS: cada golpe, salto o KO se dispara una sola vez, en el cuadro en que se ve. */

import { Rollback } from "../rollback";
import {
  IN_JUMP, IN_KICK, IN_LEFT, IN_PUNCH, IN_RIGHT, GAME_MODES, PHASES, TICK_MS, orbFromTuple,
  type GameMode, type InputKey, type MapDef, type Phase, type ServerMsg, type Snapshot,
} from "@lss/shared";
import { get } from "svelte/store";
import type { Session } from "../session";
import type { Engine } from "../engine";
import { input, type Slot } from "../input";
import type { RenderView } from "../../render/renderer";
import { playSimEvent, type FxContext } from "../fx";
import { net, ping, room } from "../../net/net";
import { settings } from "../../app/persist";
import { banner, pulseFight, hud, type HudPlayer } from "../../app/ui";
import { t, translateMapName } from "../../app/i18n";
import { showFinal, hideFinal } from "../../app/final";
import { showScoreReveal, hideScoreReveal } from "../reveal";

/** Lo que muestra la pantalla y no son los muñecos: siempre lo último que dijo el servidor. */
interface World {
  phase: Phase;
  gameMode: GameMode;
  roster: number[];
  scores: Record<number, number>;
  alive: Set<number>;
  orb: ReturnType<typeof orbFromTuple>;
  hill: { x: number; y: number; r: number } | null;
  orbkingTimer: number;
  map: MapDef;
}

export class OnlineSession implements Session {
  readonly kind = "online";
  readonly interactive = false;

  private world: World | null = null;
  private map: MapDef | null = null;
  private roll: Rollback;
  private held = new Map<string, boolean>();
  private edgeBits = 0;
  private lastPhase: Phase | null = null;
  private finalShown = false;
  private hudT = 0;
  private unsub: () => void;
  private fxCtx: FxContext;
  private lastPad: number | null = null;
  /** Métricas de red (se ven en el HUD con "Mostrar FPS"). */
  readonly netStats = { predErr: 0, predErrMax: 0, snapsPerSec: 0, loopMs: 0, delayMs: 0, ahead: 0 };
  private snapCount = 0;
  private snapWindowT = performance.now();

  constructor(private engine: Engine) {
    this.unsub = net.listen((m) => this.onMessage(m));
    this.fxCtx = {
      colorFor: (id) => this.colorFor(id),
      meId: null,
      skipOwnPredicted: false, // Rollback ya reproduce cada cosa una sola vez
      damageNumbers: get(settings).damageNumbers,
      rumble: (id, s, ms) => { if (id === this.myId() && this.lastPad !== null) input.rumble(this.lastPad, s, ms); },
    };
    this.roll = new Rollback((e) => playSimEvent(e, this.engine.renderer, this.fxCtx));
  }

  private myId(): number | null { return get(room).myId; }

  private lobbyPlayer(id: number) { return get(room).players.find((p) => p.id === id); }
  colorFor(id: number) { return this.lobbyPlayer(id)?.color || "#35f0e0"; }
  nameFor(id: number) { return this.lobbyPlayer(id)?.name || t("player.n", { n: id + 1 }); }
  hatFor(id: number) { return this.lobbyPlayer(id)?.hat || "none"; }

  /* ---------------------------------------------------------------- mensajes */
  private onMessage(msg: ServerMsg) {
    switch (msg.t) {
      case "s": this.onSnapshot(msg); break;
      case "started":
        this.resetMatchState();
        hideFinal();
        hideScoreReveal();
        break;
      case "toLobby":
        this.resetMatchState();
        hideFinal();
        hideScoreReveal();
        banner.set(null);
        this.setPhase("lobby");
        break;
      case "joined":
        if (msg.resumed) this.resetMatchState();
        break;
      case "round": {
        hideScoreReveal();
        const map = translateMapName(msg.mapName);
        if (msg.mode === "koth") banner.set(t("hud.koth", { map }));
        else if (msg.mode === "orbking") banner.set(t("hud.orbking", { map }));
        else if (msg.mode === "wins") banner.set(t("hud.round", { n: msg.round }));
        else banner.set(t("hud.roundOf", { n: msg.round, total: msg.totalRounds == null ? "∞" : msg.totalRounds, map }));
        pulseFight();
        if (msg.infinite && msg.round % 5 === 0) {
          const w = this.world;
          showScoreReveal(w ? w.roster : [], w ? w.scores : {}, msg.stats, (id) => this.nameFor(id), (id) => this.colorFor(id));
        }
        break;
      }
    }
  }

  private resetMatchState() {
    this.world = null;
    this.roll.reset();
    this.finalShown = false;
    this.engine.renderer.resetPlayers();
    this.engine.renderer.clearTransient();
  }

  private onSnapshot(s: Snapshot) {
    const now = performance.now();
    if (s.m) this.map = s.m;
    if (!this.map) return; // todavía no llegó el mapa
    this.snapCount++;
    if (now - this.snapWindowT >= 1000) { this.netStats.snapsPerSec = this.snapCount; this.snapCount = 0; this.snapWindowT = now; }

    const scores: Record<number, number> = {};
    for (const [id, sc] of s.sc) scores[id] = sc;
    const entry: World = {
      phase: PHASES[s.ph] || "lobby", gameMode: GAME_MODES[s.gm] || "normal", roster: s.ro, scores,
      alive: new Set(s.p.filter((p) => p[6] & 1).map((p) => p[0])),
      orb: orbFromTuple(s.o), hill: s.h ? { x: s.h[0] / 10, y: s.h[1] / 10, r: s.h[2] } : null, orbkingTimer: s.ok, map: this.map,
    };
    this.world = entry;
    this.roll.meId = this.myId();
    this.roll.onSnapshot(s, this.map);
    this.setPhase(entry.phase);
    if (entry.phase === "final" && !this.finalShown) {
      this.finalShown = true;
      banner.set(null);
      hideScoreReveal();
      const ranked = entry.roster.slice().sort((a, b) => (entry.scores[b] || 0) - (entry.scores[a] || 0));
      showFinal({
        ranked, scores: entry.scores,
        nameFor: (id) => this.nameFor(id), colorFor: (id) => this.colorFor(id), hatFor: (id) => this.hatFor(id),
        canRematch: net.isOwner(), showChangeMode: false, showBackMenu: true,
        unit: entry.gameMode === "orbking" ? "s" : undefined,
      });
    }
  }

  private setPhase(phase: Phase) {
    if (phase === this.lastPhase) return;
    this.lastPhase = phase;
    const playingNow = phase !== "lobby";
    this.engine.setInteractive(playingNow);
  }

  /* ---------------------------------------------------------------- input */
  onInput(slot: Slot, key: InputKey, down: boolean) {
    if (slot.startsWith("gp")) this.lastPad = Number(slot.slice(2));
    if (key === "left" || key === "right") {
      this.held.set(slot + ":" + key, down);
      return;
    }
    if (!down) return;
    if (key === "jump") this.edgeBits |= IN_JUMP;
    else if (key === "punch") this.edgeBits |= IN_PUNCH;
    else if (key === "kick") this.edgeBits |= IN_KICK;
  }

  private heldBits(): number {
    let b = 0;
    for (const [k, v] of this.held) {
      if (!v) continue;
      if (k.endsWith(":left")) b |= IN_LEFT;
      else if (k.endsWith(":right")) b |= IN_RIGHT;
    }
    return b;
  }

  /* ---------------------------------------------------------------- loop */
  update(dt: number) {
    this.fxCtx.damageNumbers = get(settings).damageNumbers;
    this.fxCtx.meId = this.myId();
    const w = this.world;
    const active = !!w && w.phase !== "lobby" && w.phase !== "final";
    if (!active) this.edgeBits = 0;
    const frames = this.roll.update(dt, active, () => {
      const bits = this.heldBits() | this.edgeBits;
      this.edgeBits = 0;
      return bits;
    });
    if (frames.length) net.send({ t: "in", f: frames });

    this.hudT -= dt;
    if (this.hudT <= 0) { this.hudT = 100; this.pushHud(); }
    const st = this.roll.stats;
    Object.assign(this.netStats, {
      predErr: st.predErr, predErrMax: st.predErrMax, ahead: st.ahead,
      loopMs: Math.round(st.loop * TICK_MS), delayMs: Math.round(this.roll.delay * TICK_MS),
    });
  }

  private pushHud() {
    const e = this.world;
    const r = get(room);
    const ids = e ? e.roster : r.players.map((p) => p.id);
    const players: HudPlayer[] = ids.map((id) => ({
      id, color: this.colorFor(id), name: this.nameFor(id),
      alive: !e || e.phase === "lobby" || e.alive.has(id),
      score: e ? e.scores[id] || 0 : 0, isMe: id === r.myId,
    }));
    let clock: string | null = null;
    if (e && e.gameMode === "orbking" && (e.phase === "fight" || e.phase === "fightIntro")) {
      const total = Math.max(0, Math.ceil(e.orbkingTimer / 1000));
      clock = Math.floor(total / 60) + ":" + String(total % 60).padStart(2, "0");
    }
    const showEnd = !!e && e.phase !== "final" && r.mode === "infinite" && net.isOwner();
    hud.set({
      label: t("hud.room"), code: r.code, endLabel: showEnd ? t("hud.endMatch") : null, players,
      showScores: r.mode === "wins" || r.mode === "rounds" || r.mode === "infinite", clock, ping: get(ping), timer: null,
    });
  }

  view(): RenderView | null {
    const w = this.world;
    if (!w || w.phase === "lobby") return null;
    return {
      map: w.map,
      players: this.roll.view(),
      orb: w.orb,
      hill: w.hill,
      portal: null,
      voidHole: null,
      phase: w.phase,
      gameMode: w.gameMode,
      scores: w.scores,
      meId: this.myId(),
      timeMs: performance.now(),
      nameFor: (id) => this.nameFor(id),
      colorFor: (id) => this.colorFor(id),
      hatFor: (id) => this.hatFor(id),
      maxHpFor: () => 100,
    };
  }

  dispose() {
    this.unsub();
    this.engine.renderer.resetPlayers();
    banner.set(null);
    hideScoreReveal();
    hideFinal();
  }
}

