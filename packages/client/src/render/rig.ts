/* Esqueleto del muñeco (V2): calcula dónde está cada articulación en un cuadro, a partir del estado
   de juego. No dibuja nada — los renderers (Pixi y el canvas del menú) lo consumen.

   El muñeco es un ninja: guardia baja y ancha, carrera con los brazos atrás y golpes de karate. Cada
   golpe tiene sus tres tiempos (carga, impacto y vuelta) y la figura la elige la simulación
   (shared/sim/moves.ts). El impacto del dibujo cae justo cuando la sim hace el daño.

   Cómo se busca que el movimiento sea fluido y no "cuadrado":
   - Ciclos (carrera) con splines Catmull-Rom: la velocidad es continua al pasar por cada pose
     clave. Con un easing de entrada/salida por tramo el miembro frenaba a cero en cada pose y el
     movimiento se veía a tirones, como stop-motion.
   - Golpes con curvas de GSAP por tramo: ahí sí se quiere el cambio brusco de velocidad.
   - Resortes amortiguados por articulación (seguimiento con inercia): los brazos llegan un poco
     tarde y se pasan apenas, la cabeza bambolea, el torso se acomoda. Cada acción tiene su
     rigidez: el miembro que pega es muy rígido (golpe seco), el resto más suelto.
   - Poses en ángulos ABSOLUTOS por segmento (0 = colgando, +90 = hacia donde mira, 180 = arriba),
     rodillas y codos que nunca se doblan al revés, y contacto con el piso automático (la cadera
     sale de la pierna de apoyo). */

import { ATTACKS, STRIKE, type MoveId } from "@lss/shared";
import type { RenderPlayer } from "./art/stickman";
import { ease } from "./ease";

export type Pt = { x: number; y: number };
export type Expr = "open" | "blink" | "focus" | "hurt" | "ko";

export interface Rig {
  hip: Pt; shoulder: Pt; neck: Pt; head: Pt; headR: number; headLean: number;
  /** A = miembro de atrás (se dibuja más oscuro, detrás del torso); B = el de adelante. El que pega
      siempre se entrega como B, para que se vea pleno. */
  kneeA: Pt; footA: Pt; kneeB: Pt; footB: Pt;
  elbowA: Pt; handA: Pt; elbowB: Pt; handB: Pt;
  /** Punta y talón del pie que patea, si la figura los orienta (si no, los pone el pintor). */
  toeB?: Pt; heelB?: Pt;
  /** Cintura: la columna tiene dos tramos (pelvis→cintura→pecho), así se curva en vez de rotar
      entera como un palo. */
  waist: Pt;
  /** Curvatura extra por inercia (px hacia adelante en la cintura). */
  bend: number;
  facing: number;
  expr: Expr;
  /** Punta del golpe en curso y de dónde sale (para la estela y las chispas), o null. */
  strike: { tip: Pt; root: Pt; kind: "punch" | "kick"; progress: number } | null;
  /** 0..1 mientras el cuerpo está en una voltereta/mortal (para efectos). */
  spin: number;
  /** Paso de carrera recién apoyado este cuadro (para el polvito). */
  footstep: Pt | null;
  /** Altura del centro de la cabeza sin contar giros (el cartel no da vueltas con el mortal). */
  tagY: number;
}

export interface RigState {
  /** Resortes: valores actuales y velocidades (legA×2, legB×2, armA×2, armB×2, lean, head, curl, rx, ry). */
  a?: number[]; v?: number[];
  /** Acercamiento del golpe en curso; queda fijo desde el impacto (el rival ya sale volando). */
  lunge?: number;
  lastMs?: number; prevJumps?: number; flipV0?: number; tumble?: number;
  prevFacing?: number; turnT?: number; turnFrom?: number; lastWalk?: number;
}

type Seg = [number, number];
/** Ángulos en grados. Los miembros A son los de atrás y los B los de adelante. */
interface Pose {
  legA: Seg; legB: Seg; armA: Seg; armB: Seg;
  /** Inclinación general del torso. */
  lean: number;
  /** Cuánto más se inclina el pecho que la pelvis (+ encorvado hacia adelante, − arqueado). */
  curl: number;
  /** Avance y altura del cuerpo (px): un golpe con peso lleva el cuerpo hacia el rival. */
  rx: number; ry: number;
  /** Giro sobre el eje vertical (patadas girando): 180 = de espaldas. */
  yaw: number;
  /** Cuánto apoya cada pierna (1 = la cadera sale de ahí). */
  wA: number; wB: number;
  /** 0 = pegado al piso, 1 = despegado (voladora). */
  air: number;
  /** Mawashi: cuánto barre la canilla en horizontal (hz) y qué tan doblada va en ese barrido (phi). */
  hz: number; phi: number;
  /** Pie que patea: 90 dedos arriba, 0 en punta (empeine), −80 de talón. */
  foot: number;
}
type Key = { t: number; p: Partial<Pose>; ease?: string };
type Track = { t: number; pose: Pose; ease: string }[];

const DEG = Math.PI / 180;
/** Cuánto tiene que cambiar vy desde el doble salto para completar el mortal (~290 ms de subida). */
const FLIP_DV = 16;
export const THIGH = 13, SHIN = 14, UARM = 10.5, FARM = 11, TORSO = 19, NECK = 5, HEAD_R = 8.2;
const clamp = (v: number, lo: number, hi: number) => (v < lo ? lo : v > hi ? hi : v);
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;

const SEGS = ["legA", "legB", "armA", "armB"] as const;
const NUMS = ["lean", "curl", "rx", "ry", "yaw", "wA", "wB", "air", "hz", "phi", "foot"] as const;
function lerpPose(a: Pose, b: Pose, t: number): Pose {
  const o = { ...a };
  for (const k of SEGS) o[k] = [lerp(a[k][0], b[k][0], t), lerp(a[k][1], b[k][1], t)];
  for (const k of NUMS) o[k] = lerp(a[k], b[k], t);
  return o;
}

/** Completa un track: cada key hereda lo que no define de la anterior. */
function track(base: Pose, keys: Key[]): Track {
  let cur = base;
  return keys.map((k) => { cur = { ...cur, ...k.p }; return { t: k.t, pose: cur, ease: k.ease || "sine.inOut" }; });
}

function sample(tr: Track, t: number): Pose {
  t = clamp(t, 0, 1);
  for (let i = 0; i < tr.length - 1; i++) {
    const a = tr[i], b = tr[i + 1];
    if (t >= a.t && t <= b.t) return lerpPose(a.pose, b.pose, ease(b.ease)(b.t === a.t ? 1 : (t - a.t) / (b.t - a.t)));
  }
  return tr[tr.length - 1].pose;
}

/** Catmull-Rom cíclico sobre poses clave equiespaciadas: pasa por cada una sin frenar. */
function cyc(keys: Seg[], t: number): Seg {
  const n = keys.length;
  const x = (((t % 1) + 1) % 1) * n;
  const i = Math.floor(x), u = x - i;
  const p0 = keys[(i - 1 + n) % n], p1 = keys[i % n], p2 = keys[(i + 1) % n], p3 = keys[(i + 2) % n];
  const cr = (a: number, b: number, c: number, d: number) =>
    0.5 * (2 * b + (-a + c) * u + (2 * a - 5 * b + 4 * c - d) * u * u + (-a + 3 * b - 3 * c + d) * u * u * u);
  return [cr(p0[0], p1[0], p2[0], p3[0]), cr(p0[1], p1[1], p2[1], p3[1])];
}

/** Ángulos de la pierna para que el pie quede en (x, y) desde la cadera. */
function reachLeg(x: number, y: number): Seg {
  const d = Math.min(THIGH + SHIN - 0.02, Math.hypot(x, y));
  const k = Math.acos(clamp((THIGH * THIGH + d * d - SHIN * SHIN) / (2 * THIGH * d), -1, 1)) / DEG;
  const th = Math.atan2(x, y) / DEG + k;
  return [th, Math.atan2(x - Math.sin(th * DEG) * THIGH, y - Math.cos(th * DEG) * THIGH) / DEG];
}

/* ---------------------------------------------------------------- poses base */
const FLAT = { rx: 0, ry: 0, yaw: 0, wA: 1, wB: 1, air: 0, hz: 0, phi: 0, foot: 90 };

/** Guardia: baja y ancha, una mano adelante y la otra en la cadera. */
const KAMAE: Pose = { ...FLAT, armA: [-58, 48], armB: [52, 108], legA: [-34, -58], legB: [48, -6], lean: 12, curl: 12 };
const KAMAE_AIR: Pose = { ...KAMAE, air: 1 };

/* Carrera en 8 poses (pierna de adelante): contacto, carga, empuje, despegue, recogida con el talón
   arriba, rodilla al frente, estirada y bajada al contacto. La otra pierna va media vuelta corrida. */
const RUN_LEG: Seg[] = [[38, 20], [14, -10], [-20, -34], [-40, -72], [-6, -112], [52, -40], [68, 14], [54, 30]];
const AIR_UP: Pose = { ...FLAT, air: 1, legB: [96, -46], legA: [-16, -82], armA: [-70, -44], armB: [-44, -16], lean: 16, curl: 10 };
const AIR_DOWN: Pose = { ...FLAT, air: 1, legB: [68, -34], legA: [-44, -92], armA: [-142, -120], armB: [116, 140], lean: 10, curl: -6 };
const TUCK: Pose = { ...FLAT, air: 1, legA: [110, -52], legB: [98, -62], armA: [70, 150], armB: [50, 140], lean: 10, curl: 50 };
/** Caída desde alto: rodilla flexionada y mano al piso. */
const LAND: Pose = { ...FLAT, legB: [98, -22], legA: [-54, -80], armB: [8, 22], armA: [-150, -128], lean: 52, curl: 18 };
/* Golpe recibido de frente: el torso se va para atrás, los brazos quedan colgando hacia el que pegó
   y los pies patinan. Si el golpe vino por la espalda, el mismo cuerpo se dobla hacia adelante. */
const HURT: Pose = { ...FLAT, legA: [-26, -36], legB: [24, 10], armA: [44, 84], armB: [72, 112], lean: -16, curl: -26 };

/* ---------------------------------------------------------------- golpes */
interface Move {
  kind: "punch" | "kick";
  /** Miembro que pega. */
  limb: "A" | "B";
  /** Punto del track en que llega el golpe (la sim lo hace coincidir con el daño). */
  impact: number;
  track: Track;
}
/** Yoko geri: el talón va en línea recta de la rodilla cargada al blanco, como un pistón. */
const piston = (q: number) => reachLeg(lerp(3.9, 26.8, q), lerp(5.2, -3, q));

const MOVES: Record<MoveId, Move> = {
  /* Puño hundido: zancada larga y puño recto, con el otro puño en la cadera. */
  tsuki: { kind: "punch", limb: "B", impact: 0.36, track: track(KAMAE, [
    { t: 0, p: {} },
    { t: 0.14, p: { armB: [-34, 70], armA: [20, 96], lean: 4, curl: 2, rx: -2 }, ease: "power2.out" },
    { t: 0.36, p: { armB: [91, 91], armA: [-74, 24], legB: [62, 0], legA: [-50, -58], lean: 24, curl: 12, rx: 4 }, ease: "expo.out" },
    { t: 0.6, p: { armB: [88, 90], rx: 5 }, ease: "sine.out" },
    { t: 1, p: KAMAE, ease: "power2.inOut" },
  ]) },
  /* Palma ascendente: con la mano de atrás, de abajo hacia arriba. */
  shotei: { kind: "punch", limb: "A", impact: 0.36, track: track(KAMAE, [
    { t: 0, p: {} },
    { t: 0.14, p: { armA: [-40, 20], armB: [40, 130], legB: [72, -30], legA: [-20, -78], lean: 26, curl: 26, rx: 1 }, ease: "power2.out" },
    { t: 0.36, p: { armA: [118, 132], armB: [-52, 40], legB: [34, -2], legA: [-34, -40], lean: 6, curl: -16, rx: 5 }, ease: "expo.out" },
    { t: 0.6, p: { armA: [126, 142], lean: 2 }, ease: "sine.out" },
    { t: 1, p: KAMAE, ease: "power2.inOut" },
  ]) },
  /* Mano cuchillo: corte desde arriba de la cabeza. */
  shuto: { kind: "punch", limb: "B", impact: 0.38, track: track(KAMAE, [
    { t: 0, p: {} },
    { t: 0.16, p: { armB: [168, 212], armA: [44, 120], lean: -8, curl: -16, rx: 0, legB: [40, -8], legA: [-24, -44] }, ease: "power2.out" },
    { t: 0.38, p: { armB: [80, 84], armA: [-80, 10], legB: [64, -4], legA: [-50, -62], lean: 28, curl: 24, rx: 4 }, ease: "expo.out" },
    { t: 0.6, p: { armB: [62, 70], lean: 31 }, ease: "sine.out" },
    { t: 1, p: KAMAE, ease: "power2.inOut" },
  ]) },
  /* El mismo corte en el aire, con las piernas recogidas. */
  airslash: { kind: "punch", limb: "B", impact: 0.38, track: track(KAMAE_AIR, [
    { t: 0, p: {} },
    { t: 0.16, p: { armB: [172, 215], armA: [60, 130], lean: -10, curl: -24, legB: [76, -50], legA: [-30, -100] }, ease: "power2.out" },
    { t: 0.38, p: { armB: [70, 76], armA: [-110, -80], legB: [88, -40], legA: [-52, -104], lean: 36, curl: 30, rx: 3 }, ease: "expo.out" },
    { t: 0.62, p: { armB: [48, 56] }, ease: "sine.out" },
    { t: 1, p: { armB: [60, 100], armA: [-90, -60], lean: 14, curl: 4, rx: 0 }, ease: "power2.inOut" },
  ]) },
  /* Yoko geri kekomi: rodilla arriba de la cadera con el cuerpo derecho, el talón sale recto con los
     dedos hacia abajo, torso a 33° y el brazo de guardia sobre la pierna. Recoge antes de bajar. */
  yoko: { kind: "kick", limb: "B", impact: 0.38, track: track(KAMAE, [
    { t: 0, p: {} },
    { t: 0.13, p: { legB: [124, -30], legA: [15, -25], armA: [8, 136], armB: [34, 142], lean: 3, curl: 12, rx: 0, wB: 0, foot: 40 }, ease: "power2.out" },
    { t: 0.26, p: { legB: [128, -22], legA: [17, -27], lean: -2, curl: 9, foot: 10 }, ease: "sine.inOut" },
    { t: 0.32, p: { legB: piston(0.5), legA: [4, -18], lean: -16, curl: 2, rx: 2.5, foot: -80 }, ease: "power2.in" },
    { t: 0.38, p: { legB: piston(1), legA: [-6, -9], armA: [4, 128], armB: [64, 90], lean: -33, curl: 10, rx: 5 }, ease: "power2.out" },
    { t: 0.57, p: { lean: -32, rx: 5.5 }, ease: "sine.out" },
    { t: 0.77, p: { legB: [128, -26], legA: [10, -22], armB: [34, 136], lean: -6, curl: 8, rx: 3, foot: 20 }, ease: "power2.inOut" },
    { t: 1, p: KAMAE, ease: "power1.inOut" },
  ]) },
  /* Mawashi geri: la rodilla apunta al rival con el talón contra el glúteo, gira la cadera y la
     canilla entra de costado como un látigo. Pega el empeine, torso a 39° y un brazo atrás. */
  mawashi: { kind: "kick", limb: "B", impact: 0.38, track: track(KAMAE, [
    { t: 0, p: {} },
    { t: 0.13, p: { legB: [112, -38], legA: [12, -22], armA: [24, 142], armB: [30, 128], lean: -6, curl: 4, rx: 0, wB: 0, foot: 30, phi: 140 }, ease: "power2.out" },
    { t: 0.26, p: { legB: [112, -36], legA: [8, -18], armB: [4, 70], lean: -22, curl: -2, rx: 1, foot: 8, phi: 128, hz: 0.7 }, ease: "sine.inOut" },
    { t: 0.31, p: { hz: 1, phi: 84, lean: -31 }, ease: "none" },
    { t: 0.38, p: { legB: [111, 110], legA: [-4, -7], armA: [34, 146], armB: [-66, -40], lean: -40, curl: -6, rx: 3, phi: 0 }, ease: "power1.out" },
    { t: 0.57, p: { legB: [108, 106], lean: -38, rx: 3.5 }, ease: "sine.out" },
    { t: 0.77, p: { legB: [110, -34], legA: [8, -20], armB: [10, 90], lean: -14, curl: 4, rx: 2, hz: 0.2, phi: 130, foot: 20 }, ease: "power2.inOut" },
    { t: 1, p: KAMAE, ease: "power1.inOut" },
  ]) },
  /* Ushiro geri: da la espalda un instante y sale el talón de la otra pierna. */
  ushiro: { kind: "kick", limb: "A", impact: 0.32, track: track(KAMAE, [
    { t: 0, p: {} },
    { t: 0.12, p: { yaw: 130, legA: [44, -60], legB: [16, -26], armA: [46, 140], armB: [40, 138], lean: 14, curl: 16, rx: 5, wA: 0 }, ease: "power1.in" },
    { t: 0.2, p: { yaw: 232, legA: [88, 74], legB: [-14, -30], lean: -20, curl: 0, rx: 8 }, ease: "none" },
    { t: 0.32, p: { yaw: 360, legA: [105, 103], legB: [-24, -32], armA: [-58, -24], armB: [-98, -76], lean: -46, curl: -10, rx: 10 }, ease: "power3.out" },
    { t: 0.5, p: { legA: [92, 86], lean: -42, rx: 12 }, ease: "sine.out" },
    { t: 0.72, p: { legA: [34, -62], legB: [10, -30], lean: 0, curl: 8, rx: 7, armA: [-30, 60], armB: [20, 100] }, ease: "power2.in" },
    { t: 1, p: { ...KAMAE, yaw: 360 }, ease: "power2.out" },
  ]) },
  /* Barrida: mano al piso y pierna a ras del suelo. */
  barrida: { kind: "kick", limb: "B", impact: 0.3, track: track(KAMAE, [
    { t: 0, p: {} },
    { t: 0.14, p: { legB: [78, -60], legA: [66, -70], armA: [-20, 10], armB: [60, 130], lean: 10, curl: 24, rx: 2, wB: 0, yaw: -40 }, ease: "power2.out" },
    { t: 0.3, p: { legB: [78, 75], legA: [70, -66], armA: [-22, -4], armB: [44, 134], lean: -46, curl: 12, rx: 7, yaw: 0 }, ease: "expo.out" },
    { t: 0.52, p: { legB: [75, 71], rx: 9, lean: -44 }, ease: "sine.out" },
    { t: 0.74, p: { legB: [88, -30], legA: [40, -60], lean: 8, curl: 22, rx: 5, armA: [-30, 30] }, ease: "power2.in" },
    { t: 1, p: KAMAE, ease: "power2.out" },
  ]) },
  /* Voladora: corriendo, despega y va con todo el cuerpo. */
  tobi: { kind: "kick", limb: "B", impact: 0.28, track: track(KAMAE, [
    { t: 0, p: {} },
    { t: 0.13, p: { legB: [108, -34], legA: [20, -74], armA: [40, 130], armB: [24, 120], lean: 24, curl: 20, rx: 3, ry: 3, air: 1, yaw: -20 }, ease: "power2.out" },
    { t: 0.28, p: { legB: [95, 93], legA: [60, -92], armA: [-116, -96], armB: [36, 146], lean: -52, curl: -8, rx: 11, ry: 12, yaw: 0, foot: -60 }, ease: "expo.out" },
    { t: 0.56, p: { legB: [90, 87], rx: 13, ry: 10, lean: -46 }, ease: "sine.out" },
    { t: 0.8, p: { legB: [62, -4], legA: [-6, -60], lean: 8, curl: 8, rx: 7, ry: 1, air: 0.6, armA: [-90, -60], armB: [30, 100], foot: 60 }, ease: "power1.in" },
    { t: 1, p: KAMAE, ease: "power2.out" },
  ]) },
  /* Tornado: subiendo, vuelta entera con la pierna afuera. */
  tornado: { kind: "kick", limb: "A", impact: 0.34, track: track(KAMAE_AIR, [
    { t: 0, p: {} },
    { t: 0.13, p: { yaw: 140, legA: [60, -70], legB: [86, -50], armA: [60, 150], armB: [50, 150], lean: 10, curl: 24 }, ease: "power1.in" },
    { t: 0.21, p: { yaw: 235, legA: [88, 76], legB: [88, -66], lean: -12, curl: 0, rx: 4 }, ease: "none" },
    { t: 0.34, p: { yaw: 360, legA: [104, 102], legB: [84, -72], armA: [-60, -30], armB: [-104, -82], lean: -32, curl: -14, rx: 7, ry: 2, foot: 10 }, ease: "power3.out" },
    { t: 0.54, p: { yaw: 400, legA: [92, 86], rx: 8 }, ease: "sine.out" },
    { t: 0.8, p: { yaw: 360, legA: [20, -70], legB: [60, -40], lean: 6, curl: 8, rx: 3, foot: 60 }, ease: "power2.in" },
    { t: 1, p: { legA: [-40, -88], legB: [64, -30], armA: [-130, -110], armB: [110, 132], lean: 10, rx: 0, ry: 0 }, ease: "power2.out" },
  ]) },
  /* Picada: cayendo, cuerpo y pierna en una sola diagonal. */
  picada: { kind: "kick", limb: "B", impact: 0.26, track: track(KAMAE_AIR, [
    { t: 0, p: {} },
    { t: 0.12, p: { legB: [112, -40], legA: [90, -60], armA: [50, 130], armB: [60, 150], lean: 18, curl: 34 }, ease: "power2.out" },
    { t: 0.26, p: { legB: [50, 48], legA: [112, -46], armA: [-116, -96], armB: [-82, -50], lean: -42, curl: -8, rx: 5, ry: 3, foot: -60 }, ease: "expo.out" },
    { t: 0.76, p: { legB: [49, 46], rx: 6 }, ease: "none" },
    { t: 1, p: { legA: [-20, -80], legB: [50, -20], armA: [-130, -110], armB: [110, 132], lean: 10, curl: 0, rx: 0, ry: 0, foot: 60 }, ease: "power2.out" },
  ]) },
};

function moveOf(p: RenderPlayer): Move | null {
  const a = p.attack;
  if (!a) return null;
  const m = a.mv && MOVES[a.mv];
  if (m && m.kind === a.type) return m;
  return MOVES[a.type === "kick" ? (p.grounded ? "yoko" : p.vy < 0 ? "tornado" : "picada") : p.grounded ? "tsuki" : "airslash"];
}

/** Punto del track: el impacto de cada figura cae en el momento en que la simulación pega. */
function moveTime(m: Move, a: NonNullable<RenderPlayer["attack"]>): number {
  const dur = a.dur || ATTACKS[m.kind].dur;
  const u = clamp(1 - a.t / dur, 0, 1), hit = ATTACKS[m.kind].startup / dur;
  return u < hit ? (u / hit) * m.impact : m.impact + ((u - hit) / (1 - hit)) * (1 - m.impact);
}

/** Cuánto tiene que acercarse el cuerpo para que el golpe toque al rival más cercano que tiene
    adelante. Solo lo que falta: si no hay nadie a tiro, el golpe sale al aire sin moverse. */
export function lungeFor(p: RenderPlayer, others: RenderPlayer[]): number {
  if (!p.attack) return 0;
  let dx = Infinity;
  for (const o of others) {
    if (o.id === p.id || !o.alive || Math.abs(o.y - p.y - 10) >= 60) continue;
    const d = (o.x - p.x) * p.facing;
    if (d > -6 && d < ATTACKS[p.attack.type].reach + 4) dx = Math.min(dx, d);
  }
  const mv = p.attack.mv ?? (p.attack.type === "kick" ? "yoko" : "tsuki");
  return dx === Infinity ? 0 : clamp(dx - 5 - STRIKE[mv].x, 0, 10);
}

/* ---------------------------------------------------------------- resortes */
/* [frecuencia natural (rad/s), amortiguación]. Menos de 1 de amortiguación = se pasa un poco y
   vuelve (brazos, cabeza); cerca de 1 = llega justo (piernas, para no perder el piso). */
type Spring = [number, number];
interface SpringSet { leg: Spring; arm: Spring; lean: Spring; head: Spring; strike?: Spring }
const SPRINGS: Record<string, SpringSet> = {
  idle: { leg: [26, 0.9], arm: [18, 0.6], lean: [14, 0.65], head: [14, 0.42] },
  run: { leg: [50, 0.85], arm: [20, 0.5], lean: [16, 0.6], head: [18, 0.4] },
  air: { leg: [26, 0.66], arm: [18, 0.5], lean: [14, 0.6], head: [14, 0.4] },
  flip: { leg: [45, 0.8], arm: [30, 0.7], lean: [30, 0.8], head: [30, 0.7] },
  punch: { leg: [60, 0.85], arm: [50, 0.7], lean: [55, 0.7], head: [26, 0.5], strike: [130, 0.78] },
  kick: { leg: [80, 0.85], arm: [42, 0.6], lean: [55, 0.72], head: [24, 0.5], strike: [125, 0.78] },
  hurt: { leg: [60, 0.6], arm: [40, 0.38], lean: [55, 0.45], head: [26, 0.3] },
  tumble: { leg: [30, 0.5], arm: [22, 0.4], lean: [20, 0.5], head: [20, 0.4] },
  land: { leg: [70, 0.85], arm: [50, 0.6], lean: [45, 0.7], head: [22, 0.4] },
};
const SHIFT_X: Spring = [60, 0.9], SHIFT_Y: Spring = [45, 0.9];

function stepSprings(st: RigState, target: number[], fam: string, move: Move | null, dtMs: number) {
  if (!st.a || !st.v || st.a.length !== target.length) { st.a = target.slice(); st.v = target.map(() => 0); return; }
  const s = SPRINGS[fam] || SPRINGS.idle, a = st.a, v = st.v;
  const params: Spring[] = [s.leg, s.leg, s.leg, s.leg, s.arm, s.arm, s.arm, s.arm, s.lean, s.head, s.lean, SHIFT_X, SHIFT_Y];
  if (move && s.strike) {
    const i = (move.kind === "punch" ? 4 : 0) + (move.limb === "B" ? 2 : 0);
    params[i] = params[i + 1] = s.strike;
  }
  let left = dtMs / 1000;
  while (left > 1e-6) {
    const h = Math.min(left, 0.004);
    left -= h;
    for (let i = 0; i < a.length; i++) {
      const [w, z] = params[i];
      v[i] += (w * w * (target[i] - a[i]) - 2 * z * w * v[i]) * h;
      a[i] += v[i] * h;
    }
  }
}

/* ---------------------------------------------------------------- resolución */
/* Articulaciones de verdad: la rodilla solo se dobla hacia adelante (la canilla nunca puede quedar
   más adelantada que el muslo) y el codo solo hacia el otro lado. Se aplica al resolver, así ninguna
   pose, rebote o mezcla entre poses puede quebrar una pierna al revés. */
function limb(o: Pt, a: Seg, l1: number, l2: number, knee: boolean): [Pt, Pt] {
  const lower = knee ? Math.min(a[1], a[0]) : Math.max(a[1], a[0]);
  const j = { x: o.x + Math.sin(a[0] * DEG) * l1, y: o.y + Math.cos(a[0] * DEG) * l1 };
  return [j, { x: j.x + Math.sin(lower * DEG) * l2, y: j.y + Math.cos(lower * DEG) * l2 }];
}

function legDrop(s: Seg): number {
  return Math.cos(s[0] * DEG) * THIGH + Math.cos(Math.min(s[1], s[0]) * DEG) * SHIN;
}

/** Máximo suave: la cadera pasa de una pierna de apoyo a la otra sin quiebre (a lo sumo k/2 px de más). */
const smax = (a: number, b: number, k = 1.5) => (a + b + Math.sqrt((a - b) * (a - b) + k * k)) / 2;

const NO_STATE: RigState = {};

/** `st` = null resuelve la pose exacta de ese instante, sin inercia (para la estela). */
export function solveRig(p: RenderPlayer, st: RigState | null, low = false): Rig {
  const S = st || NO_STATE;
  // los resortes van siempre (también en calidad Liviana): cuestan casi nada y son lo que hace
  // fluido el movimiento; Liviana solo apaga detalles de dibujo
  const nowMs = (p.idleT || 0) * 1000;
  const dt = S.lastMs != null ? clamp(nowMs - S.lastMs, 0, 60) : 16.667;
  if (st) st.lastMs = nowMs;

  const M = moveOf(p);
  const u = M ? moveTime(M, p.attack!) : 0;
  // a distancia larga el golpe conecta igual: el cuerpo se acerca lo que falta para tocarlo
  if (st) { if (!M) st.lunge = 0; else if (u <= M.impact) st.lunge = p.lunge || 0; }
  const near = M ? ((st ? st.lunge : p.lunge) || 0) * ease("sine.inOut")(u < M.impact ? clamp((u / M.impact - 0.3) / 0.7, 0, 1) : clamp((1 - u) / 0.45, 0, 1)) : 0;
  const running = p.grounded && p.vx !== 0;
  const held = (p.frz || 0) > 0;
  const kb = p.kbx || 0;
  // reacción al golpe: entra de una (cuadro 1 = pose de impacto) y se suelta en los últimos 100 ms
  const hurtW = ease("power2.out")(clamp((p.hitStunT || 0) / 100, 0, 1));
  const launched = !p.grounded && !held && (p.hitStunT || 0) > 30;
  const pushDir = Math.abs(kb) > 0.3 ? Math.sign(kb) : (p.hitDir || 1);
  const fromFront = p.facing === -pushDir ? 1 : -1;

  if (st) {
    // mortal del doble salto: se detecta cuando se gasta el segundo salto en el aire y avanza con la
    // velocidad vertical (no con un reloj), así acompaña la física, la cámara lenta y el hitstop
    if (p.jumpsLeft != null && st.prevJumps != null && !p.grounded && st.prevJumps > 0 && p.jumpsLeft === 0) st.flipV0 = Math.min(p.vy, -6);
    st.prevJumps = p.jumpsLeft;
    if (st.flipV0 != null && M) {
      // un golpe corta el mortal: lo que faltaba girar se completa rápido, sin salto
      st.tumble = (st.tumble || 0) + p.facing * ease("power2.inOut")(clamp((p.vy - st.flipV0) / FLIP_DV, 0, 1)) * Math.PI * 2;
      st.flipV0 = undefined;
    }
    if (st.flipV0 != null && (p.grounded || launched || held || p.vy - st.flipV0 >= FLIP_DV)) st.flipV0 = undefined;
    // voltereta al salir despedido: gira más rápido cuanto más fuerte fue el golpe; al terminar
    // vuelve a la vuelta completa más cercana
    if (launched) st.tumble = (st.tumble || 0) + dt * (0.004 + 0.008 * Math.min(1, Math.abs(kb) / 10)) * pushDir;
    else if (st.tumble) {
      const target = Math.round(st.tumble / (Math.PI * 2)) * Math.PI * 2;
      st.tumble += (target - st.tumble) * (1 - Math.exp(-dt * (M ? 0.04 : 0.018)));
      if (Math.abs(target - st.tumble) < 0.02) st.tumble = 0;
    }
    // giro de papel al darse vuelta (no en pleno golpe)
    if (st.prevFacing != null && st.prevFacing !== p.facing && !p.attack && p.grounded) { st.turnT = 120; st.turnFrom = st.prevFacing; }
    st.prevFacing = p.facing;
    if (st.turnT) st.turnT = Math.max(0, st.turnT - dt);
  }
  const flipU = S.flipV0 != null ? clamp((p.vy - S.flipV0) / FLIP_DV, 0, 1) : 0;
  const turnU = S.turnT ? ease("sine.inOut")(1 - S.turnT / 120) : 1;
  const f = S.turnT && turnU < 0.5 ? (S.turnFrom ?? p.facing) : p.facing;

  // ---- pose objetivo según el estado
  let fam: string;
  let target: Pose;
  const w = p.walkCycle || 0;
  if (M) {
    fam = M.kind;
    target = sample(M.track, u);
    // las piñas no frenan la carrera: las piernas siguen y pega solo el torso
    if (M.kind === "punch" && running) target = { ...target, legB: cyc(RUN_LEG, w), legA: cyc(RUN_LEG, w + 0.5), lean: target.lean + 8 };
  } else if (launched) {
    fam = "tumble";
    const k = Math.sin(nowMs * 0.03);
    target = { ...FLAT, air: 1, legA: [40 + k * 20, -20], legB: [-30 - k * 20, -60], armA: [150 + k * 30, 200], armB: [-140 - k * 25, -110], lean: 0, curl: 14 + k * 10 };
  } else if (hurtW > 0.02 && (p.grounded || held)) {
    fam = "hurt";
    target = lerpPose(KAMAE, { ...HURT, lean: HURT.lean * fromFront, curl: HURT.curl * fromFront }, hurtW);
  } else if (flipU > 0) { fam = "flip"; target = lerpPose(TUCK, AIR_DOWN, ease("power2.in")(clamp((flipU - 0.7) / 0.3, 0, 1))); }
  else if (!p.grounded) { fam = "air"; target = lerpPose(AIR_UP, AIR_DOWN, ease("sine.inOut")((clamp(p.vy / 9, -1, 1) + 1) / 2)); }
  else if (running) {
    // la carrera empieza en la pose de contacto de la pierna de adelante (legB); torso al frente y
    // brazos hacia atrás, que tiemblan con cada zancada
    fam = "run";
    const s = Math.sin(w * Math.PI * 4), c = Math.cos(w * Math.PI * 4);
    target = { ...FLAT, legB: cyc(RUN_LEG, w), legA: cyc(RUN_LEG, w + 0.5), armA: [-106 + s * 4, -92 + s * 9], armB: [-86 - s * 4, -74 - s * 9], lean: 36 + c * 2, curl: 8 + c * 4 };
  } else {
    fam = "idle";
    // guardia viva: respiración lenta y un rebote apenas sobre las rodillas
    const t = p.idleT || 0;
    const b = low ? 0 : (Math.sin(t * 3.2) + 1) / 2;
    const br = low ? 0 : Math.sin(t * 1.3);
    target = {
      ...KAMAE,
      legA: [KAMAE.legA[0] - b * 3, KAMAE.legA[1] - b * 4], legB: [KAMAE.legB[0] + b * 4, KAMAE.legB[1] - b * 4],
      armA: [KAMAE.armA[0] + br * 3, KAMAE.armA[1] + br * 4], armB: [KAMAE.armB[0] - br * 3, KAMAE.armB[1] + br * 4],
      lean: KAMAE.lean + br * 1.5, curl: KAMAE.curl + b * 4,
    };
  }
  // flexión al aterrizar fuerte
  if (p.grounded && (p.squash || 0) > 0.05 && !M && !running && fam !== "hurt") { fam = "land"; target = lerpPose(target, LAND, clamp(p.squash * 2.4, 0, 1)); }
  // la cabeza sigue al pecho (corriendo mira al frente) y latiguea más al recibir
  const headT = (target.lean + target.curl * 0.5) * (running && !M ? 0.35 : 0.55) + (fam === "hurt" ? -16 * fromFront * hurtW : 0);

  // ---- resortes: el esqueleto sigue a la pose objetivo con inercia
  let pose = target, lean = target.lean, headLean = headT, curl = target.curl;
  if (st) {
    stepSprings(st, [...target.legA, ...target.legB, ...target.armA, ...target.armB, target.lean, headT, target.curl, target.rx, target.ry], fam, M, dt);
    const a = st.a!;
    pose = { ...target, legA: [a[0], a[1]], legB: [a[2], a[3]], armA: [a[4], a[5]], armB: [a[6], a[7]], rx: a[11], ry: a[12] };
    lean = a[8];
    headLean = a[9];
    // inercia de la columna: si el torso todavía no llegó a su inclinación, el pecho queda atrás
    curl = a[10] + clamp((target.lean - lean) * 0.5, -14, 14);
  }
  // la columna se curva hacia donde el torso "quiere" ir y todavía no llegó
  const bend = st ? clamp((target.lean - lean) * 0.12, -3, 3) : 0;

  // ---- esqueleto en coordenadas propias: origen en los pies, x hacia donde mira
  const feet = p.y;
  const dA = legDrop(pose.legA), dB = legDrop(pose.legB), hang = (THIGH + SHIN) * 0.86;
  const stand = smax(lerp(dB, dA, pose.wA), lerp(dA, dB, pose.wB));
  const hip = { x: 0, y: -lerp(stand, hang, p.grounded ? pose.air : 1) - pose.ry };
  // columna en dos tramos: la pelvis se inclina menos y el pecho más (curl), así se curva
  const lower = (lean - curl * 0.5) * DEG, upper = (lean + curl * 0.5) * DEG;
  const waist = { x: Math.sin(lower) * TORSO * 0.5, y: hip.y - Math.cos(lower) * TORSO * 0.5 };
  const shoulder = { x: waist.x + Math.sin(upper) * TORSO * 0.5, y: waist.y - Math.cos(upper) * TORSO * 0.5 };
  const hs = Math.sin(headLean * DEG), hc = Math.cos(headLean * DEG);
  const neck = { x: shoulder.x + hs * NECK, y: shoulder.y - hc * NECK };
  const head = { x: neck.x + hs * HEAD_R, y: neck.y - hc * HEAD_R };

  const [kneeA, footA] = limb(hip, pose.legA, THIGH, SHIN, true);
  const [kneeB, footB] = limb(hip, pose.legB, THIGH, SHIN, true);
  const [elbowA, handA] = limb(shoulder, pose.armA, UARM, FARM, false);
  const [elbowB, handB] = limb(shoulder, pose.armB, UARM, FARM, false);
  if (pose.hz > 0 && M?.kind === "kick") {
    // mawashi: la canilla sale del plano del dibujo y barre en horizontal (se ve en escorzo)
    const thigh = (M.limb === "A" ? pose.legA : pose.legB)[0] * DEG, knee = M.limb === "A" ? kneeA : kneeB, foot = M.limb === "A" ? footA : footB;
    const h = clamp(pose.hz, 0, 1), c = Math.cos(pose.phi * DEG), z = Math.sin(pose.phi * DEG);
    foot.x = lerp(foot.x, knee.x + Math.sin(thigh) * c * SHIN, h);
    foot.y = lerp(foot.y, knee.y + (Math.cos(thigh) * Math.max(0, c) + z * 0.5 + Math.max(0, -c) * 0.45) * SHIN, h);
  }

  // ---- transformaciones de cuerpo entero: squash/stretch, giros, mortal, voltereta
  let sx = 1, sy = 1;
  if (!low) {
    const sq = fam === "land" ? 0 : p.squash || 0;
    const antic = clamp((p.jumpAnticT || 0) / 90, 0, 1);
    const pop = antic * Math.sin(antic * Math.PI);
    // se estira un poco al subir rápido y al caer rápido (lee la velocidad, como en los dibujos)
    const stretch = !p.grounded && flipU === 0 && !M ? clamp((Math.abs(p.vy) - 4) / 16, 0, 1) * 0.07 : 0;
    sy = 1 - sq * 0.14 + pop * 0.14 + stretch;
    sx = 1 + sq * 0.12 - pop * 0.1 - stretch * 0.6;
  }
  if (S.turnT) sx *= Math.max(0.12, Math.abs(Math.cos(turnU * Math.PI)));
  // mortal hacia adelante (acelera y frena como una vuelta de verdad) + voltereta al salir despedido
  const rot = (flipU > 0 ? ease("power2.inOut")(flipU) * Math.PI * 2 : 0) + (S.tumble || 0) * f;
  const cr = Math.cos(rot), sr = Math.sin(rot), cy = Math.cos(pose.yaw * DEG), siy = Math.sin(pose.yaw * DEG);
  // clavado por una patada: tiembla en el lugar mientras dura el impacto
  const shake = held && !low ? Math.sin(nowMs * 0.38) * 1.7 : 0;
  /** Del esqueleto a la pantalla; `z` es la profundidad del miembro, para los giros del cuerpo. */
  const T = (q: Pt, z = 0, noRot = false): Pt => {
    let x = q.x * cy - z * siy, y = q.y + (q.x * siy + z * cy - z) * 0.2;
    if (rot && !noRot) { const dx = x - hip.x, dy = y - hip.y; x = hip.x + dx * cr - dy * sr; y = hip.y + dx * sr + dy * cr; }
    return { x: p.x + (x * sx + pose.rx + near) * f + shake, y: feet + y * sy };
  };
  const A = { knee: T(kneeA, -3), foot: T(footA, -3), elbow: T(elbowA, -3.5), hand: T(handA, -3.5) };
  const B = { knee: T(kneeB, 3), foot: T(footB, 3), elbow: T(elbowB, 3.5), hand: T(handB, 3.5) };

  // de espaldas, el miembro de atrás pasa a ser el de adelante; y el que pega siempre va adelante
  const back = cy < 0;
  const hitting = M && u > 0.1 && u < 0.8 ? (M.limb === "A" ? A : B) : null;
  const frontLeg = hitting && M!.kind === "kick" ? hitting : back ? A : B, backLeg = frontLeg === A ? B : A;
  const frontArm = hitting && M!.kind === "punch" ? hitting : back ? A : B, backArm = frontArm === A ? B : A;
  const hipT = T(hip), shoulderT = T(shoulder);

  // pie orientado: en punta para el empeine (mawashi), de talón para la lateral y la de atrás
  let toeB: Pt | undefined, heelB: Pt | undefined;
  if (hitting && M!.kind === "kick") {
    const k = hitting.knee, q = hitting.foot;
    const l = Math.hypot(q.x - k.x, q.y - k.y) || 1, ux = (q.x - k.x) / l, uy = (q.y - k.y) / l;
    const at = (deg: number, n: number): Pt => {
      const c = Math.cos(deg * DEG), s = Math.sin(deg * DEG);
      return { x: q.x + (c * ux + s * f * uy) * n, y: q.y + (c * uy - s * f * ux) * n };
    };
    toeB = at(pose.foot, 4.8);
    if (pose.foot < -20) heelB = at(pose.foot + 169, 2.2);
  }

  // ---- ojos
  let expr: Expr = "open";
  if (!p.alive) expr = "ko";
  else if (hurtW > 0.3 || launched) expr = "hurt";
  else if (p.attack) expr = "focus";
  else if (!low) {
    const ph = ((p.id || 0) * 0.37) % 1;
    if ((((p.idleT || 0) * 0.29 + ph) % 1) < 0.03) expr = "blink";
  }

  // ---- paso de carrera (para el polvito): contacto de cada pie
  let footstep: Pt | null = null;
  if (st && running) {
    const lw = st.lastWalk ?? w;
    if ((lw < 0.5 && w >= 0.5) || lw > w + 0.5) footstep = { x: p.x, y: feet };
    st.lastWalk = w;
  } else if (st) st.lastWalk = undefined;

  const strike = hitting && u < 0.75
    ? { tip: M!.kind === "kick" ? hitting.foot : hitting.hand, root: M!.kind === "kick" ? hipT : shoulderT, kind: M!.kind, progress: u } : null;

  return {
    hip: hipT, waist: T(waist), shoulder: shoulderT, neck: T(neck), head: T(head),
    kneeA: backLeg.knee, footA: backLeg.foot, kneeB: frontLeg.knee, footB: frontLeg.foot,
    elbowA: backArm.elbow, handA: backArm.hand, elbowB: frontArm.elbow, handB: frontArm.hand,
    toeB, heelB, headR: HEAD_R * (1 + (sx - 1) * 0.3),
    headLean: (headLean + rot / DEG) * (back ? -1 : 1), bend: bend * sx, facing: f * (back ? -1 : 1),
    expr, strike, spin: flipU > 0 ? flipU : launched ? 1 : 0, footstep, tagY: T(head, 0, true).y,
  };
}
