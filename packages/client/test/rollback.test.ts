import { describe, expect, it } from "vitest";
import {
  ATTACKS, IN_KICK, IN_RIGHT, PHASES, Sim, TICK_MS, applyInputBits, packPlayer,
  type SimEvent, type Snapshot,
} from "@lss/shared";
import { Rollback } from "../src/game/rollback";

/** Servidor mínimo + `n` pantallas, con `lag` ticks de ida y otros tantos de vuelta. */
function table(n: number, lag: number, xs: [number, 1 | -1][]) {
  const sim = new Sim();
  for (let i = 0; i < n; i++) sim.addPlayer(i);
  sim.startMatch(1, { mode: "infinite", noOrbs: true });
  sim.phase = "fight";
  sim.currentMap = { ...sim.currentMap, hazards: [], platforms: [{ x: -50, y: 500, w: 1260, h: 30 }] };
  xs.forEach(([x, facing], i) => Object.assign(sim.players[i], { x, y: 500, vx: 0, vy: 0, grounded: true, facing }));
  sim.drainEvents();
  const map = sim.currentMap;
  const up: { at: number; id: number; f: [number, number] }[] = [], down: { at: number; s: Snapshot }[] = [];
  const queue = xs.map(() => [] as [number, number][]), ack = xs.map(() => 0), press = xs.map(() => 0);
  const screens = xs.map((_, id) => {
    const heard: SimEvent[] = [];
    const roll = new Rollback((e) => { heard.push(e); });
    roll.meId = id;
    return { id, roll, heard, log: [] as { x: number[]; age: (number | null)[] }[] };
  });
  let tick = 0;
  return {
    sim, screens, press,
    run(ticks: number) {
      for (let k = 0; k < ticks; k++) {
        tick++;
        for (const m of up.splice(0)) if (m.at <= tick) queue[m.id].push(m.f); else up.push(m);
        for (const p of screens) { const f = queue[p.id].shift(); if (f) { ack[p.id] = f[0]; applyInputBits(sim.players[p.id], f[1]); } }
        for (const id of sim.roster) sim.players[id].hp = 100;
        sim.step(TICK_MS);
        const e = sim.drainEvents();
        down.push({ at: tick + lag, s: { t: "s", n: tick, ph: PHASES.indexOf(sim.phase), r: 1, tr: null, gm: 0, ro: sim.roster, sc: [], p: sim.roster.map((id) => packPlayer(sim.players[id], ack[id])), o: null, h: null, ok: 0, e } });
        while (down.length && down[0].at <= tick) { const { s } = down.shift()!; for (const p of screens) p.roll.onSnapshot(s, map); }
        // dos cuadros de pantalla por tick (120 Hz)
        for (let h = 0; h < 2; h++) for (const p of screens) {
          for (const f of p.roll.update(TICK_MS / 2, true, () => { const b = press[p.id]; press[p.id] = b & IN_RIGHT; return b; })) up.push({ at: tick + lag, id: p.id, f });
          const v = p.roll.view();
          if (v.length === n) p.log.push({ x: sim.roster.map((id) => v.find((q) => q.id === id)!.x), age: sim.roster.map((id) => { const a = v.find((q) => q.id === id)!.attack; return a ? a.dur - a.t : null; }) });
        }
      }
    },
  };
}

const LAGS = [1, 2, 4];

describe("rollback", () => {
  it.each(LAGS)("your own kick starts at once and never jumps or vanishes (%i ticks each way)", (lag) => {
    const g = table(2, lag, [[300, 1], [900, -1]]);
    g.run(90);
    const me = g.screens[0];
    me.log.length = 0;
    g.press[0] = IN_KICK;
    g.run(30);
    const ages = me.log.map((f) => f.age[0]);
    const first = ages.findIndex((a) => a !== null);
    expect(first).toBeLessThanOrEqual(3);
    const end = ages.findIndex((a, i) => i > first && a === null);
    expect(end - first).toBeGreaterThan((ATTACKS.kick.dur / TICK_MS) * 2 - 3);
    for (let i = first + 1; i < end; i++) {
      expect(ages[i]!).toBeGreaterThanOrEqual(ages[i - 1]! - 0.01);
      expect(ages[i]! - ages[i - 1]!).toBeLessThan(26);
    }
    expect(ages.slice(end).every((a) => a === null)).toBe(true);
  });

  it.each(LAGS)("on every screen the victim leaves only after the foot arrives, and the hit plays once (%i ticks each way)", (lag) => {
    const g = table(4, lag, [[500, 1], [538, -1], [800, -1], [200, 1]]);
    g.run(90);
    for (const s of g.screens) { s.log.length = 0; s.heard.length = 0; }
    const x0 = g.sim.players[1].x;
    g.press[0] = IN_KICK;
    g.run(45);
    const leaves: number[] = [];
    for (const s of g.screens) {
      const foot = s.log.findIndex((f) => f.age[0] !== null && f.age[0]! >= 100);
      const fly = s.log.findIndex((f) => Math.abs(f.x[1] - x0) > 6);
      expect(foot).toBeGreaterThan(0);
      expect(fly).toBeGreaterThan(foot);
      leaves.push(fly);
      expect(s.heard.filter((e) => e.k === "hit")).toHaveLength(1);
      expect(s.heard.filter((e) => e.k === "swing" && e.id === 0)).toHaveLength(1);
    }
    // todas las pantallas lo ven salir casi en el mismo instante (cuadros de 8 ms)
    expect(Math.max(...leaves) - Math.min(...leaves)).toBeLessThanOrEqual(lag >= 4 ? 12 : 5);
  });

  it("walking into someone never draws one inside the other", () => {
    const g = table(2, 2, [[400, 1], [520, -1]]);
    g.run(60);
    g.press[0] = IN_RIGHT;
    for (const s of g.screens) s.log.length = 0;
    g.run(90);
    const closest = Math.abs(g.sim.players[1].x - g.sim.players[0].x);
    for (const s of g.screens) for (const f of s.log) expect(f.x[1] - f.x[0]).toBeGreaterThan(Math.min(closest, 20) - 5);
  });

  it("after reloading the page your keys work right away", () => {
    const g = table(2, 1, [[300, 1], [900, -1]]);
    g.run(120);
    const old = g.screens[0];
    const roll = new Rollback(() => {});
    roll.meId = 0;
    old.roll = roll; // página nueva: la numeración arranca de cero y el servidor va por el frame 100+
    g.run(10);
    const x = g.sim.players[0].x;
    g.press[0] = IN_RIGHT;
    g.run(20);
    expect(g.sim.players[0].x).toBeGreaterThan(x + 30);
  });
});
