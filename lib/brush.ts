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
  setFromPoint(x: number, y: number, z: number): void;
  getRadius(tOffset?: number): number;
  resetClock(): void;
};

const DEAD_ZONE = 0.06;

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
  const norm = (abs - deadZone) / (1 - deadZone);
  // Gentle quadratic-blended response curve: delicate control near center, sweeping power at full tilt
  return Math.sign(c) * (0.45 * norm + 0.55 * norm * norm);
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
  const xIn = clamp(gamma / 32, -1, 1);
  // Tilting phone nose up (beta > neutral) steers upward; nose down steers downward
  const yIn = clamp((beta - neutralBeta) / 30, -1, 1);
  return { xIn, yIn };
}

/**
 * Shared 3D spherical-shell brush used by phones and demo bots.
 *
 * Uses smooth 2nd-order angular momentum on a breathing spherical shell inside the unit ball:
 * - Natural inclined orbit when resting (graceful diagonal halo instead of flat equator ring)
 * - Smoothly damped horizontal & vertical angular velocity so turns carve fluid arcs with zero cusps
 * - Expressive calligraphic width `w` (0.22..1.0) driven by gesture energy and speed
 */
export function createBrush(userId: string): Brush {
  const h1 = hashUserId(userId);
  const h2 = hashUserId(userId + ":phase");
  const h3 = hashUserId(userId + ":lon");
  const h4 = hashUserId(userId + ":tilt");

  const base = 0.58 + (h1 / 0xffffffff) * 0.34; // 0.58..0.92
  const phase = (h2 / 0xffffffff) * Math.PI * 2;
  const orbitTilt = 0.28 + (h4 / 0xffffffff) * 0.42; // inclined idle orbital plane
  const orbitDir = (h1 & 1) === 0 ? 1 : -1;

  let lon = (h3 / 0xffffffff) * Math.PI * 2;
  let lat = Math.sin(lon + phase) * orbitTilt * 0.7;
  let velLon = 0.34 * orbitDir;
  let velLat = 0;
  let smoothW = 0.45;
  let t = 0;

  function getRadius(extraSwell = 0): number {
    const breath = 0.065 * Math.sin(t * 0.38 + phase);
    return clamp(base + breath + extraSwell, 0.42, 0.99);
  }

  function step(rawX: number, rawY: number, rawDt: number): BrushPoint {
    const dt = clamp(rawDt, 0, 0.1);
    t += dt;

    const xVal = applyDeadZone(rawX);
    const yVal = applyDeadZone(rawY);
    const mag = Math.min(1, Math.hypot(xVal, yVal));

    // Target longitude velocity: graceful natural drift blended with expressive steering
    const idleLonVel = 0.32 * orbitDir;
    const targetVelLon = idleLonVel * (1 - 0.65 * mag) + xVal * 1.95;

    // Target latitude velocity: smooth pull toward tilted vertical gesture + inclined orbit wave when idle
    const idleLatTarget = Math.sin(lon * 0.9 + phase) * orbitTilt;
    const desiredLat =
      mag > 0.02
        ? clamp(yVal * 1.24, -1.24, 1.24)
        : idleLatTarget;
    const targetVelLat = clamp((desiredLat - lat) * (2.6 + mag * 2.2), -2.4, 2.4);

    // 2nd-order velocity damping produces silky calligraphic arcs with zero sharp V-kinks
    const velEase = 1 - Math.exp(-dt * 6.8);
    velLon += (targetVelLon - velLon) * velEase;
    velLat += (targetVelLat - velLat) * velEase;

    lon += velLon * dt;
    lat = clamp(lat + velLat * dt, -1.26, 1.26);

    // Subtle outward bloom on bold sweeping gestures
    const angularSpeed = Math.hypot(velLon * Math.cos(lat), velLat);
    const speedNorm = clamp(angularSpeed / 1.9, 0, 1);
    const r = getRadius(speedNorm * 0.08);

    const cosLat = Math.cos(lat);
    const x = r * cosLat * Math.cos(lon);
    const y = r * Math.sin(lat);
    const z = r * cosLat * Math.sin(lon);

    // Wide dynamic calligraphic width (0.12..1.0): hair-thin when slow, bold thick ribbon on fast sweeps
    const targetW = clamp(0.12 + 0.88 * Math.pow(speedNorm, 0.85), 0.12, 1.0);
    const wEase = targetW > smoothW ? 1 - Math.exp(-dt * 14) : 1 - Math.exp(-dt * 5.5);
    smoothW += (targetW - smoothW) * wEase;

    return { x, y, z, w: smoothW };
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
      clamp(Math.round(pt.w * Q), 100, Q),
    ];
  }

  function setFromPoint(x: number, y: number, z: number) {
    const r = Math.hypot(x, y, z);
    if (r < 1e-4) return;
    lat = clamp(Math.asin(clamp(y / r, -1, 1)), -1.26, 1.26);
    lon = Math.atan2(z, x);
  }

  function resetClock() {
    // Keeps current shell position continuous across background/foreground transitions
  }

  return { step, stepQuantized, setFromPoint, getRadius, resetClock };
}
