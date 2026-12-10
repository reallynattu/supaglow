export const TOPIC = 'glow';
export const EVENT = 'pts';           // payload: Batch
export const EVENT_PING = 'ping';     // payload: { u }, sent the moment a user taps their phone
export const EVENT_JOIN = 'join';     // payload: { u, c }, sent the moment a phone opens /draw
export const Q = 1000;                // wire ints = Math.round(value * Q)
export const SAMPLE_HZ = 15;
export const BATCH_MS = 500;          // double on HTTP 429 (max 4000), halve back after 20 clean sends
export const MAX_POINTS_PER_USER = 600;
export const PALETTE = [
  '#19E3FF',
  '#FF3D9A',
  '#FFB020',
  '#9B6BFF',
  '#B8FF3D',
  '#FF6A3D',
  '#3D8BFF',
  '#3DFFC0',
] as const;

export const PALETTE_NAMES = [
  'Cyan',
  'Magenta',
  'Amber',
  'Violet',
  'Lime',
  'Coral',
  'Cobalt',
  'Mint',
] as const;

export type BatchSource = 'phone' | 'mouse' | 'curl';

export type Batch = {
  u: string;      // first 8 chars of crypto.randomUUID(), kept in localStorage
  c: number;      // palette index 0..7
  q: number;      // sequence number, +1 per batch, per user
  p: number[];    // flat [x,y,z,w, ...]; x,y,z in -1000..1000 (ball of radius 1, y up), w = width 0..1000
                  // (w is stored for later; the cables material has one width, so the renderer ignores it for now)
  s?: BatchSource;
};

export type PingPayload = {
  u: string;
};

export type JoinPayload = {
  u: string;
  c: number;
};

export function isValidBatch(value: unknown): value is Batch {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  if (typeof v.u !== 'string' || v.u.length === 0 || v.u.length > 16) return false;
  if (typeof v.c !== 'number' || !Number.isInteger(v.c) || v.c < 0 || v.c > 7) return false;
  if (typeof v.q !== 'number' || !Number.isInteger(v.q)) return false;
  if (!Array.isArray(v.p) || v.p.length === 0 || v.p.length > 400 || v.p.length % 4 !== 0) {
    return false;
  }
  for (let i = 0; i < v.p.length; i++) {
    if (typeof v.p[i] !== 'number' || !Number.isFinite(v.p[i])) return false;
  }
  return true;
}
