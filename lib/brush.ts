import { Q } from "./protocol";

export type BrushPoint = {
  x: number;
  y: number;
  z: number;
  w: number;
};

export type Brush = {
  step(xIn: number, yIn: number, dt: number): BrushPoint;
  stepQuantized(xIn: number, yIn: number, dt: number): [number, number, number, number];
  resetClock(): void;
};

const DEAD_ZONE = 0.08;

export function clamp(v: number, min: number, max: number): number {
  return v < min ? min : v > max ? max : v;
}

export function hashUserId(id: string): number {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < id.length; i++) {
    h ^= id.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
}

export function applyDeadZone(v: number, deadZone = DEAD_ZONE): number {
  const c = clamp(v, -1, 1);
  const abs = Math.abs(c);
  if (abs < deadZone) return 0;
  return (Math.sign(c) * (abs - deadZone)) / (1 - deadZone);
}

/**
 * Convert raw DeviceOrientation beta/gamma degrees to normalized brush inputs (-1..1).
 * Uses beta and gamma only; neutralBeta is the calibrated holding pitch.
 */
export function tiltToInput(
  beta: number,
  gamma: number,
  neutralBeta: number,
): { xIn: number; yIn: number } {
  const xIn = clamp(gamma / 35, -1, 1);
  const yIn = clamp((beta - neutralBeta) / 35, -1, 1);
  return { xIn, yIn };
}

/**
 * Shared 3D spherical-shell brush used by phones, desktop mouse, and demo bots.
 *
 * Ribbons live on a breathing spherical shell inside the unit ball (radius 1, y up):
 * - lon += (0.25 + xIn * 1.6) * dt   (a still phone draws a ring)
 * - lat eases toward yIn * 1.2 rad
 * - r = base + 0.08 * sin(t * 0.3 + phase), base in 0.55..0.95 from user id hash
 * - w = 0.3 + 0.7 * |input|
 */
export function createBrush(userId: string): Brush {
  const h1 = hashUserId(userId);
  const h2 = hashUserId(userId + ":phase");
  const h3 = hashUserId(userId + ":lon");

  const base = 0.55 + (h1 / 0xffffffff) * 0.4; // 0.55..0.95
  const phase = (h2 / 0xffffffff) * Math.PI * 2;
  let lon = (h3 / 0xffffffff) * Math.PI * 2;
  let lat = (((h1 ^ h2) >>> 0) / 0xffffffff - 0.5) * 0.9;
  let t = 0;

  function step(rawX: number, rawY: number, rawDt: number): BrushPoint {
    const dt = clamp(rawDt, 0, 0.1);
    t += dt;

    const xVal = applyDeadZone(rawX);
    const yVal = applyDeadZone(rawY);

    lon += (0.25 + xVal * 1.6) * dt;
    const targetLat = yVal * 1.2;
    const latEase = 1 - Math.exp(-dt * 4.5);
    lat += (targetLat - lat) * latEase;

    const r = Math.min(0.995, base + 0.08 * Math.sin(t * 0.3 + phase));
    const cosLat = Math.cos(lat);
    const x = r * cosLat * Math.cos(lon);
    const y = r * Math.sin(lat);
    const z = r * cosLat * Math.sin(lon);

    const mag = Math.min(1, Math.hypot(xVal, yVal));
    const w = clamp(0.3 + 0.7 * mag, 0, 1);

    return { x, y, z, w };
  }

  function stepQuantized(
    rawX: number,
    rawY: number,
    rawDt: number,
  ): [number, number, number, number] {
    const pt = step(rawX, rawY, rawDt);
    return [
      clamp(Math.round(pt.x * Q), -Q, Q),
      clamp(Math.round(pt.y * Q), -Q, Q),
      clamp(Math.round(pt.z * Q), -Q, Q),
      clamp(Math.round(pt.w * Q), 0, Q),
    ];
  }

  function resetClock() {
    // Keeps current shell position continuous across background/foreground transitions
  }

  return { step, stepQuantized, resetClock };
}
