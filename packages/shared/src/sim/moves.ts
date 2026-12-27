import type { AttackKind } from "../balance";
import type { Player } from "./types";

/* Qué golpe se ve. Todos los de un mismo botón pegan igual (alcance, daño y momento): cambia la
   figura. Lo elige la simulación, no el dibujo, para que online todas las pantallas muestren el
   mismo.

   Patada: quieto encadena yoko geri (lateral), mawashi geri (circular), ushiro (talón girando) y
   barrida; corriendo es voladora; en el aire, tornado subiendo y picada cayendo.
   Piña: puño hundido, palma ascendente y mano cuchillo; en el aire, corte. */
export const MOVE_IDS = [
  "tsuki", "shotei", "shuto", "airslash",
  "yoko", "mawashi", "ushiro", "barrida", "tobi", "tornado", "picada",
] as const;
export type MoveId = (typeof MOVE_IDS)[number];

/** Dónde queda la punta del golpe al pegar, desde los pies del que pega (px). Sale del dibujo
    (client/render/rig.ts) y un test los mantiene iguales; acá sirve para poner el impacto. */
export const STRIKE: Record<MoveId, { x: number; y: number }> = {
  tsuki: { x: 33, y: -38 }, shotei: { x: 24, y: -56 }, shuto: { x: 34, y: -33 }, airslash: { x: 34, y: -32 },
  yoko: { x: 33, y: -31 }, mawashi: { x: 32, y: -37 }, ushiro: { x: 36, y: -31 }, barrida: { x: 34, y: -5 },
  tobi: { x: 41, y: -37 }, tornado: { x: 38, y: -31 }, picada: { x: 26, y: -8 },
};

const CHAIN: Record<AttackKind, MoveId[]> = {
  punch: ["tsuki", "shotei", "shuto"],
  kick: ["yoko", "mawashi", "ushiro", "barrida"],
};
/** Tiempo desde que arranca un golpe para que el siguiente siga la cadena (ms). */
export const CHAIN_MS: Record<AttackKind, number> = { punch: 520, kick: 850 };

export function pickMove(p: Pick<Player, "grounded" | "vx" | "vy" | "mv" | "chainT">, type: AttackKind): MoveId {
  if (!p.grounded) return type === "punch" ? "airslash" : p.vy < 0 ? "tornado" : "picada";
  if (type === "kick" && p.vx !== 0) return "tobi";
  const chain = CHAIN[type];
  const i = p.chainT > 0 ? chain.indexOf(p.mv) : -1;
  return chain[(i + 1) % chain.length];
}
