import { describe, expect, it } from "vitest";
import {
  ATTACKS, FREEZE_IMMUNE_TICKS, IN_JUMP, IN_KICK, IN_LEFT, IN_PUNCH, IN_RIGHT, Sim, TICK_MS,
  applyInputBits, decode, encode, packPlayer, restorePlayer, unpackPlayer, type SimEvent,
} from "../src";

/** Pelea en un piso infinito, sin púas ni orbes, con los jugadores en `xs`. */
function arena(xs: [number, 1 | -1][]): Sim {
  const sim = new Sim();
  xs.forEach((_, i) => sim.addPlayer(i));
  sim.startMatch(1, { mode: "infinite", noOrbs: true });
  sim.phase = "fight";
  sim.currentMap = { ...sim.currentMap, hazards: [], platforms: [{ x: -50, y: 500, w: 1260, h: 30 }] };
  xs.forEach(([x, facing], i) => Object.assign(sim.players[i], { x, y: 500, vx: 0, vy: 0, grounded: true, facing }));
  sim.drainEvents();
  return sim;
}

describe("combat timing", () => {
  it("a kick lands when the foot arrives, holds the victim, then sends them flying", () => {
    const sim = arena([[500, 1], [535, -1]]);
    const o = sim.players[1];
    sim.handleInput(0, "kick", true);
    let hitAt = 0, flyAt = 0;
    for (let t = 1; t <= 30; t++) {
      const x = o.x;
      sim.step(TICK_MS);
      if (sim.drainEvents().some((e) => e.k === "hit")) hitAt = t;
      if (!flyAt && Math.abs(o.x - x) > 5) flyAt = t;
    }
    expect(hitAt).toBe(Math.ceil(ATTACKS.kick.startup / TICK_MS));
    expect(flyAt - hitAt).toBeGreaterThanOrEqual(ATTACKS.kick.freeze);
    expect(flyAt - hitAt).toBeLessThanOrEqual(ATTACKS.kick.freeze + 1);
    expect(o.hp).toBe(100 - ATTACKS.kick.damage);
  });

  it("you can step out of a kick before the foot arrives", () => {
    const sim = arena([[500, 1], [538, 1]]);
    sim.handleInput(0, "kick", true);
    sim.handleInput(1, "right", true);
    for (let t = 0; t < 20; t++) sim.step(TICK_MS);
    expect(sim.players[1].hp).toBe(100);
  });

  it("several kickers cannot keep someone locked in place", () => {
    const sim = arena([[500, 1], [530, -1], [470, 1], [560, -1], [445, 1]]);
    let frozen = 0, longest = 0;
    for (let t = 0; t < 600; t++) {
      for (const i of [0, 2, 3, 4]) {
        const p = sim.players[i], dx = sim.players[1].x - p.x;
        sim.players[i].hp = 100;
        p.input.left = dx < -20; p.input.right = dx > 20;
        if (Math.abs(dx) < 44) sim.handleInput(i, "kick", true);
      }
      sim.players[1].hp = 100;
      sim.step(TICK_MS);
      frozen = sim.players[1].frz > 0 ? frozen + 1 : 0;
      longest = Math.max(longest, frozen);
    }
    expect(longest).toBeLessThanOrEqual(ATTACKS.kick.freeze);
    expect(FREEZE_IMMUNE_TICKS).toBeGreaterThan(ATTACKS.kick.freeze);
  });

  it("turning around mid-kick does not turn the kick", () => {
    const sim = arena([[500, 1], [470, 1]]);
    sim.handleInput(0, "kick", true);
    sim.step(TICK_MS);
    sim.handleInput(0, "left", true);
    for (let t = 0; t < 12; t++) sim.step(TICK_MS);
    expect(sim.players[0].facing).toBe(1);
    expect(sim.players[1].hp).toBe(100);
    for (let t = 0; t < 10; t++) sim.step(TICK_MS);
    expect(sim.players[0].facing).toBe(-1);
  });

  it("a jump pressed while held by a kick is not lost", () => {
    const sim = arena([[500, 1], [535, -1]]);
    sim.handleInput(0, "kick", true);
    while (sim.players[1].frz <= 0) sim.step(TICK_MS);
    sim.handleInput(1, "jump", true);
    for (let t = 0; t < 8; t++) sim.step(TICK_MS);
    expect(sim.players[1].jumpsLeft).toBe(1);
  });
});

describe("rollback snapshots", () => {
  it("a replica restored from the wire keeps up with the server on its own", () => {
    let seed = 5;
    const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
    const server = arena([[480, 1], [520, -1], [560, -1], [440, 1]]);
    const copy = new Sim();
    const ids = [0, 1, 2, 3], held = ids.map(() => 0);
    let compared = 0;
    for (let round = 0; round < 60; round++) {
      // el estado viaja por la red (cuantizado) y la copia sigue 8 ticks sola con las mismas teclas
      const wire = decode<number[][]>(encode(ids.map((i) => packPlayer(server.players[i], 0))));
      copy.roster = ids; copy.phase = "fight"; copy.currentMap = server.currentMap;
      for (const tu of wire) restorePlayer(copy.players[tu[0]] || copy.addPlayer(tu[0]), unpackPlayer(tu));
      const real: SimEvent[] = [], guess: SimEvent[] = [];
      for (let t = 0; t < 8; t++) {
        for (const i of ids) {
          if (rnd() < 0.15) held[i] = [0, IN_LEFT, IN_RIGHT][Math.floor(rnd() * 3)];
          const bits = held[i] | (rnd() < 0.05 ? IN_JUMP : 0) | (rnd() < 0.1 ? IN_KICK : 0) | (rnd() < 0.1 ? IN_PUNCH : 0);
          applyInputBits(server.players[i], bits); applyInputBits(copy.players[i], bits);
          server.players[i].hp = copy.players[i].hp = 100;
        }
        server.step(TICK_MS); copy.stepReplica(TICK_MS);
        real.push(...server.drainEvents()); guess.push(...copy.drainEvents());
      }
      for (const i of ids) {
        expect(Math.abs(copy.players[i].x - server.players[i].x)).toBeLessThan(1);
        expect(Math.abs(copy.players[i].y - server.players[i].y)).toBeLessThan(1);
        expect(copy.players[i].atkN).toBe(server.players[i].atkN);
        compared++;
      }
      const hits = (l: SimEvent[]) => l.filter((e) => e.k === "hit").map((e) => (e.k === "hit" ? `${e.id}:${e.n}:${e.t}` : ""));
      expect(hits(guess)).toEqual(hits(real));
    }
    expect(compared).toBe(240);
  });

  it("a replica never decides a KO", () => {
    const sim = arena([[500, 1], [535, -1]]);
    const copy = new Sim();
    copy.roster = [0, 1]; copy.phase = "fight"; copy.currentMap = sim.currentMap;
    sim.players[1].hp = 3;
    sim.handleInput(0, "kick", true);
    for (const i of [0, 1]) { restorePlayer(copy.addPlayer(i), unpackPlayer(packPlayer(sim.players[i], 0))); }
    copy.players[0].kickEdge = true;
    for (let t = 0; t < 12; t++) { sim.step(TICK_MS); copy.stepReplica(TICK_MS); }
    expect(sim.players[1].alive).toBe(false);
    expect(copy.players[1].alive).toBe(true);
    expect(copy.drainEvents().some((e) => e.k === "ko")).toBe(false);
  });
});
