import { describe, expect, it } from "vitest";
import { ATTACKS, MOVE_IDS, pickMove, STRIKE, type MoveId } from "@lss/shared";
import type { RenderPlayer } from "../src/render/art/stickman";
import { lungeFor, solveRig, type Pt, type Rig, type RigState } from "../src/render/rig";

const PUNCHES = new Set<MoveId>(["tsuki", "shotei", "shuto", "airslash"]);
const AIR = new Set<MoveId>(["airslash", "tornado", "picada"]);
const kindOf = (mv: MoveId) => (PUNCHES.has(mv) ? "punch" as const : "kick" as const);

function doll(over: Partial<RenderPlayer> = {}): RenderPlayer {
  return {
    id: 1, x: 0, y: 0, vx: 0, vy: 0, facing: 1, grounded: true, alive: true, attack: null, walkCycle: 0, idleT: 1, squash: 0,
    jumpAnticT: 0, hitStunT: 0, hitDir: 1, power: null, burnT: 0, slowT: 0, burnFlashT: 0, hp: 100, deathFadeT: 0, jumpsLeft: 2, ...over,
  };
}
/** El muñeco a los `ms` de arrancar el golpe. */
function at(mv: MoveId, ms: number, over: Partial<RenderPlayer> = {}): RenderPlayer {
  const type = kindOf(mv), dur = ATTACKS[type].dur;
  return doll({ grounded: !AIR.has(mv), vy: mv === "tornado" ? -9 : AIR.has(mv) ? 3 : 0, attack: { type, dur, t: dur - ms, mv }, ...over });
}
const dist = (a: Pt, b: Pt) => Math.hypot(a.x - b.x, a.y - b.y);
/** Lo más adelante que llega el miembro que pega. */
const reach = (r: Rig) => Math.max(r.strike!.tip.x, r.toeB?.x ?? -99, r.heelB?.x ?? -99);

describe("golpes", () => {
  it.each(MOVE_IDS)("%s: el impacto del dibujo cae donde y cuando la simulación pega", (mv) => {
    const r = solveRig(at(mv, ATTACKS[kindOf(mv)].startup), null);
    expect(Math.abs(reach(r) - STRIKE[mv].x)).toBeLessThan(2);
    expect(Math.abs(r.strike!.tip.y - STRIKE[mv].y)).toBeLessThan(2);
  });

  it.each(["yoko", "mawashi"] as MoveId[])("%s: carga la pierna flexionada, la estira y la recoge", (mv) => {
    const leg = (ms: number) => { const r = solveRig(at(mv, ms), null); return { len: dist(r.hip, r.footB), knee: r.hip.y - r.kneeB.y, lean: r.hip.x - r.shoulder.x }; };
    const load = leg(60), hit = leg(107), back = leg(215);
    expect(load.len).toBeLessThan(17);
    expect(load.knee).toBeGreaterThan(3); // rodilla por encima de la cadera
    expect(hit.len).toBeGreaterThan(26);
    expect(back.len).toBeLessThan(18);
    expect(hit.lean).toBeGreaterThan(load.lean + 5); // el torso compensa hacia atrás
  });

  it("a cualquier velocidad de cuadro nada salta: cada articulación se mueve de a poco", () => {
    for (const mv of MOVE_IDS) {
      const st: RigState = {}, dur = ATTACKS[kindOf(mv)].dur;
      const p = at(mv, 0, { attack: null });
      for (let i = 0; i < 60; i++) { p.idleT += 1 / 60; solveRig(p, st); }
      let prev = solveRig(p, st);
      for (let ms = 0; ms < dur + 200; ms += 1000 / 144) {
        const r = solveRig({ ...at(mv, ms), idleT: p.idleT + ms / 1000, attack: ms < dur ? at(mv, ms).attack : null }, st);
        expect(dist(r.head, prev.head)).toBeLessThan(6);
        expect(dist(r.hip, prev.hip)).toBeLessThan(5);
        prev = r;
      }
    }
  });

  it("se acerca lo justo para tocar al rival y nada si no hay nadie", () => {
    const p = at("yoko", 107);
    expect(lungeFor(p, [p])).toBe(0);
    expect(lungeFor(p, [p, doll({ id: 2, x: 20 })])).toBe(0);
    expect(lungeFor(p, [p, doll({ id: 2, x: 43 })])).toBeCloseTo(5, 5);
    const near = solveRig({ ...p, lunge: 5 }, null);
    expect(reach(near)).toBeCloseTo(reach(solveRig(p, null)) + 5, 3);
  });
});

describe("qué golpe se ve", () => {
  const p = (o: object) => ({ grounded: true, vx: 0, vy: 0, mv: "tsuki" as MoveId, chainT: 0, ...o });
  it("quieto encadena; corriendo y en el aire tienen el suyo", () => {
    expect(pickMove(p({}), "kick")).toBe("yoko");
    expect(pickMove(p({ mv: "yoko", chainT: 300 }), "kick")).toBe("mawashi");
    expect(pickMove(p({ mv: "yoko", chainT: 0 }), "kick")).toBe("yoko");
    expect(pickMove(p({ mv: "barrida", chainT: 300 }), "kick")).toBe("yoko");
    expect(pickMove(p({ vx: 4 }), "kick")).toBe("tobi");
    expect(pickMove(p({ grounded: false, vy: -5 }), "kick")).toBe("tornado");
    expect(pickMove(p({ grounded: false, vy: 5 }), "kick")).toBe("picada");
    expect(pickMove(p({ grounded: false }), "punch")).toBe("airslash");
  });
});
