import { createBrush, hashUserId, type Brush } from "./brush";
import {
  MAX_POINTS_PER_USER,
  PALETTE,
  Q,
  SAMPLE_HZ,
  type Batch,
} from "./protocol";

export type Frame = {
  ribbons: number[][][]; // [colour 0..7][ribbon][x,y,z, x,y,z, ...] world units, symmetry copies included
  widths: number[][][]; // [colour 0..7][ribbon][w0,w1, ...] calligraphic width 0.2..1.0 parallel to ribbons
  births: number[][][]; // [colour 0..7][ribbon][t0,t1, ...] second each point was drawn, on the tick clock (nowMs / 1000); COLD_BIRTH for history
  changed: boolean[]; // per colour: did its data change since the last tick
  count: number; // real unique users seen in last 6 s
  live: number; // ribbons being drawn right now (users and bots, symmetry copies included)
  energy: number; // 0..1 smoothed recent activity
  pulsePos: [number, number, number];
  pulseN: number;
  pulseColor: number;
};

export type Sculpture = {
  ingest(batch: Batch, opts?: { instant?: boolean }): void;
  ping(u: string): void;
  setSymmetry(n: 1 | 3): void;
  getSymmetry(): 1 | 3;
  setDemoCount(n: number | null): void;
  tick(nowMs: number): Frame;
};

type RibbonTrack = {
  key: string; // `${u}:${c}` so one user can paint multiple colors without recoloring past strokes
  u: string;
  c: number;
  pts: number[]; // flat [x,y,z, ...] world units
  ws: number[]; // parallel width per point (<= 0 marks a pen-up break before this point)
  bs: number[]; // parallel birth second per point (COLD_BIRTH for history)
  queuePts: number[]; // flat [x,y,z, ...] awaiting playback
  queueWs: number[]; // parallel widths awaiting playback
  seenSeq: Set<number>;
  minSeq: number;
  maxSeq: number;
  lastActiveAt: number;
  lastEmitAt: number; // tick ms of the last point released onto the ribbon (0 = never)
  emitCarry: number;
};

type BotRibbon = {
  u: string;
  c: number;
  brush: Brush;
  pts: number[];
  ws: number[];
  bs: number[];
  nextPt: { x: number; y: number; z: number; w: number };
  emitCarry: number;
  simT: number;
  f1: number;
  f2: number;
  f3: number;
  p1: number;
  p2: number;
  p3: number;
};

const NUM_COLORS = PALETTE.length;
const ACTIVE_WINDOW_MS = 6000;
const LIVE_WINDOW_MS = 2000;
const COS120 = -0.5;
const SIN120 = Math.sqrt(3) / 2;
const COS240 = -0.5;
const SIN240 = -Math.sqrt(3) / 2;
const MAX_STEP_SQ = 0.34 * 0.34;

/** Birth second given to points loaded from history: long cooled, so they render as resting strokes. */
export const COLD_BIRTH = -1e5;

function rotateY(src: number[], cosA: number, sinA: number): number[] {
  const out = new Array<number>(src.length);
  for (let i = 0; i < src.length; i += 3) {
    const x = src[i];
    const y = src[i + 1];
    const z = src[i + 2];
    out[i] = x * cosA + z * sinA;
    out[i + 1] = y;
    out[i + 2] = -x * sinA + z * cosA;
  }
  return out;
}

type PreparedSegment = {
  pts: number[];
  ws: number[];
  bs: number[];
};

/**
 * Split a track into clean continuous ribbon segments on:
 * - explicit pen-up breaks (ws[idx] === 0 sentinel from finger draw)
 * - large spatial jumps (> 0.34 world units across reloads / dropped batches)
 * Then apply two gentle interior smoothing passes so fast hand flicks read as silky calligraphy.
 */
function prepareTrackSegments(pts: number[], ws: number[], bs: number[]): PreparedSegment[] {
  const nPts = Math.min(Math.floor(pts.length / 3), ws.length);
  if (nPts < 2) return [];

  const segments: PreparedSegment[] = [];
  let startIdx = 0;

  for (let i = 1; i < nPts; i++) {
    const isBreak = ws[i] <= 0.001;
    let isJump = false;
    if (!isBreak) {
      const i3 = i * 3;
      const dx = pts[i3] - pts[i3 - 3];
      const dy = pts[i3 + 1] - pts[i3 - 2];
      const dz = pts[i3 + 2] - pts[i3 - 1];
      isJump = dx * dx + dy * dy + dz * dz > MAX_STEP_SQ;
    }

    if (isBreak || isJump) {
      if (i - startIdx >= 2) {
        segments.push(smoothSegment(pts, ws, bs, startIdx, i));
      }
      startIdx = i;
    }
  }

  if (nPts - startIdx >= 2) {
    segments.push(smoothSegment(pts, ws, bs, startIdx, nPts));
  }

  return segments;
}

function smoothSegment(
  srcPts: number[],
  srcWs: number[],
  srcBs: number[],
  startIdx: number,
  endIdx: number,
): PreparedSegment {
  const count = endIdx - startIdx;
  const outPts = new Array<number>(count * 3);
  const outWs = new Array<number>(count);
  const outBs = new Array<number>(count);
  for (let i = 0; i < count; i++) {
    outBs[i] = srcBs[startIdx + i] ?? COLD_BIRTH;
  }

  const s3 = startIdx * 3;
  const e3 = (endIdx - 1) * 3;

  // Preserve tail and live head endpoints exactly
  outPts[0] = srcPts[s3];
  outPts[1] = srcPts[s3 + 1];
  outPts[2] = srcPts[s3 + 2];
  outPts[(count - 1) * 3] = srcPts[e3];
  outPts[(count - 1) * 3 + 1] = srcPts[e3 + 1];
  outPts[(count - 1) * 3 + 2] = srcPts[e3 + 2];

  // Start point may have w === 0 break sentinel: normalize it to match its neighbor
  const w0 = srcWs[startIdx] > 0.001 ? srcWs[startIdx] : (srcWs[startIdx + 1] || 0.35);
  outWs[0] = Math.max(0.1, Math.min(1, w0));
  outWs[count - 1] = Math.max(0.1, Math.min(1, srcWs[endIdx - 1] || 0.45));

  for (let i = 1; i < count - 1; i++) {
    const k = (startIdx + i) * 3;
    const j = i * 3;
    outPts[j] = 0.2 * srcPts[k - 3] + 0.6 * srcPts[k] + 0.2 * srcPts[k + 3];
    outPts[j + 1] = 0.2 * srcPts[k - 2] + 0.6 * srcPts[k + 1] + 0.2 * srcPts[k + 4];
    outPts[j + 2] = 0.2 * srcPts[k - 1] + 0.6 * srcPts[k + 2] + 0.2 * srcPts[k + 5];

    const wi = srcWs[startIdx + i];
    const wPrev = srcWs[startIdx + i - 1] > 0.001 ? srcWs[startIdx + i - 1] : wi;
    const wNext = srcWs[startIdx + i + 1] > 0.001 ? srcWs[startIdx + i + 1] : wi;
    const wSmooth = 0.2 * wPrev + 0.6 * (wi > 0.001 ? wi : 0.35) + 0.2 * wNext;
    outWs[i] = Math.max(0.1, Math.min(1, wSmooth));
  }

  // Second pass in place: takes the tremor out of tilt-drawn strokes without rounding off deliberate turns
  let px = outPts[0];
  let py = outPts[1];
  let pz = outPts[2];
  for (let i = 1; i < count - 1; i++) {
    const j = i * 3;
    const cx = outPts[j];
    const cy = outPts[j + 1];
    const cz = outPts[j + 2];
    outPts[j] = 0.2 * px + 0.6 * cx + 0.2 * outPts[j + 3];
    outPts[j + 1] = 0.2 * py + 0.6 * cy + 0.2 * outPts[j + 4];
    outPts[j + 2] = 0.2 * pz + 0.6 * cz + 0.2 * outPts[j + 5];
    px = cx;
    py = cy;
    pz = cz;
  }

  return { pts: outPts, ws: outWs, bs: outBs };
}

function sampleBotSteering(bot: BotRibbon, t: number): { xIn: number; yIn: number } {
  const xIn =
    0.26 +
    0.42 * Math.sin(t * bot.f1 + bot.p1) +
    0.24 * Math.cos(t * bot.f2 + bot.p2);
  const yIn =
    0.62 * Math.sin(t * bot.f2 * 0.72 + bot.p3) +
    0.28 * Math.sin(t * bot.f3 + bot.p1);
  return { xIn, yIn };
}

function createBot(index: number, prewarmSteps: number, nowSec: number): BotRibbon {
  const u = `~bot${index}`;
  const h = hashUserId(u);
  const c = index % NUM_COLORS;
  const brush = createBrush(u);

  const bot: BotRibbon = {
    u,
    c,
    brush,
    pts: [],
    ws: [],
    bs: [],
    nextPt: { x: 0, y: 0, z: 0, w: 0.45 },
    emitCarry: 0,
    simT: 0,
    f1: 0.14 + ((h & 0xff) / 255) * 0.14,
    f2: 0.19 + (((h >>> 8) & 0xff) / 255) * 0.16,
    f3: 0.08 + (((h >>> 16) & 0xff) / 255) * 0.11,
    p1: ((h & 0xfff) / 0xfff) * Math.PI * 2,
    p2: (((h >>> 12) & 0xfff) / 0xfff) * Math.PI * 2,
    p3: (((h >>> 20) & 0xfff) / 0xfff) * Math.PI * 2,
  };

  // Settle initial momentum smoothly before recording so frame 0 has zero startup kink
  const dt = 1 / SAMPLE_HZ;
  for (let i = 0; i < 45; i++) {
    bot.simT += dt;
    const { xIn, yIn } = sampleBotSteering(bot, bot.simT);
    bot.brush.step(xIn, yIn, dt);
  }

  for (let i = 0; i < prewarmSteps; i++) {
    bot.simT += dt;
    const { xIn, yIn } = sampleBotSteering(bot, bot.simT);
    const pt = bot.brush.step(xIn, yIn, dt);
    bot.pts.push(pt.x, pt.y, pt.z);
    bot.ws.push(pt.w);
    // Backdate the prewarmed trail so it has already cooled along its length
    bot.bs.push(nowSec - (prewarmSteps - 1 - i) * dt);
  }
  // Precompute 1-step lookahead for 60/120 FPS sub-point tip interpolation
  bot.simT += dt;
  const nextSteer = sampleBotSteering(bot, bot.simT);
  bot.nextPt = bot.brush.step(nextSteer.xIn, nextSteer.yIn, dt);

  if (bot.ws.length > MAX_POINTS_PER_USER) {
    const drop = bot.ws.length - MAX_POINTS_PER_USER;
    bot.pts.splice(0, drop * 3);
    bot.ws.splice(0, drop);
    bot.bs.splice(0, drop);
  }
  return bot;
}

export function createSculpture(opts?: { demoCount?: number | null }): Sculpture {
  const tracks = new Map<string, RibbonTrack>();
  const latestTrackByUser = new Map<string, RibbonTrack>();
  let symmetry: 1 | 3 = 3;
  let forcedDemoCount: number | null =
    opts?.demoCount !== undefined ? opts.demoCount : null;

  const bots: BotRibbon[] = [];
  let lastTickMs = 0;
  let energy = 0.25;
  let pulsePos: [number, number, number] = [0, 0, 0];
  let pulseN = 0;
  let pulseColor = 0;

  const dirtyColor = new Array<boolean>(NUM_COLORS).fill(true);
  const cachedRibbons: number[][][] = Array.from({ length: NUM_COLORS }, () => []);
  const cachedWidths: number[][][] = Array.from({ length: NUM_COLORS }, () => []);
  const cachedBirths: number[][][] = Array.from({ length: NUM_COLORS }, () => []);

  function syncBotPool(desiredCount: number) {
    const target = Math.max(0, Math.min(120, Math.floor(desiredCount)));
    if (bots.length < target) {
      const prewarm = target > 12 ? 90 : 150;
      for (let i = bots.length; i < target; i++) {
        const nowSec = (lastTickMs > 0 ? lastTickMs : performance.now()) / 1000;
        const b = createBot(i, prewarm, nowSec);
        bots.push(b);
        dirtyColor[b.c] = true;
      }
    } else if (bots.length > target) {
      while (bots.length > target) {
        const removed = bots.pop();
        if (removed) dirtyColor[removed.c] = true;
      }
    }
  }

  // Initialize idle or forced bots immediately so frame 0 is populated
  syncBotPool(forcedDemoCount !== null ? forcedDemoCount : 5);

  function ingest(batch: Batch, ingestOpts?: { instant?: boolean }) {
    if (!batch || typeof batch.u !== "string" || !Array.isArray(batch.p)) return;
    if (batch.p.length < 4) return;

    const c = Math.max(0, Math.min(NUM_COLORS - 1, Math.floor(batch.c)));
    const instant = Boolean(ingestOpts?.instant);
    const key = `${batch.u}:${c}`;

    let track = tracks.get(key);
    if (!track) {
      track = {
        key,
        u: batch.u,
        c,
        pts: [],
        ws: [],
        bs: [],
        queuePts: [],
        queueWs: [],
        seenSeq: new Set<number>(),
        minSeq: batch.q,
        maxSeq: batch.q,
        lastActiveAt: instant ? 0 : performance.now(),
        lastEmitAt: 0,
        emitCarry: 0,
      };
      tracks.set(key, track);
    }

    if (track.seenSeq.has(batch.q)) return;
    track.seenSeq.add(batch.q);

    if (track.seenSeq.size > 4000) {
      const oldest = track.seenSeq.values().next().value;
      if (oldest !== undefined) track.seenSeq.delete(oldest);
    }

    const decodedPts: number[] = [];
    const decodedWs: number[] = [];
    for (let i = 0; i + 3 < batch.p.length; i += 4) {
      const x = batch.p[i] / Q;
      const y = batch.p[i + 1] / Q;
      const z = batch.p[i + 2] / Q;
      const w = batch.p[i + 3] / Q;
      if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z)) {
        decodedPts.push(x, y, z);
        // Preserve w === 0 sentinel for clean pen-up/pen-down segment breaks
        decodedWs.push(Number.isFinite(w) ? Math.max(0, Math.min(1, w)) : 0.5);
      }
    }
    if (decodedWs.length === 0) return;

    latestTrackByUser.set(batch.u, track);

    if (instant) {
      const coldBs = new Array<number>(decodedWs.length).fill(COLD_BIRTH);
      if (track.ws.length > 0 && batch.q < track.minSeq) {
        track.pts = decodedPts.concat(track.pts);
        track.ws = decodedWs.concat(track.ws);
        track.bs = coldBs.concat(track.bs);
      } else {
        for (let i = 0; i < decodedPts.length; i++) {
          track.pts.push(decodedPts[i]);
        }
        for (let i = 0; i < decodedWs.length; i++) {
          track.ws.push(decodedWs[i]);
          track.bs.push(COLD_BIRTH);
        }
      }
      if (track.ws.length > MAX_POINTS_PER_USER) {
        const drop = track.ws.length - MAX_POINTS_PER_USER;
        track.pts.splice(0, drop * 3);
        track.ws.splice(0, drop);
        track.bs.splice(0, drop);
      }
      dirtyColor[track.c] = true;
    } else {
      for (let i = 0; i < decodedPts.length; i++) {
        track.queuePts.push(decodedPts[i]);
      }
      for (let i = 0; i < decodedWs.length; i++) {
        track.queueWs.push(decodedWs[i]);
      }
      track.lastActiveAt = lastTickMs > 0 ? lastTickMs : performance.now();
    }

    if (batch.q < track.minSeq) track.minSeq = batch.q;
    if (batch.q > track.maxSeq) track.maxSeq = batch.q;
  }

  function ping(u: string) {
    const track = latestTrackByUser.get(u);
    if (track && track.pts.length >= 3) {
      const n = track.pts.length;
      pulsePos = [track.pts[n - 3], track.pts[n - 2], track.pts[n - 1]];
      pulseColor = track.c;
    } else {
      pulsePos = [0, 0, 0];
      pulseColor = hashUserId(u) % NUM_COLORS;
    }
    pulseN += 1;
    energy = Math.min(1, energy + 0.22);
  }

  function setSymmetry(n: 1 | 3) {
    if (symmetry === n) return;
    symmetry = n;
    dirtyColor.fill(true);
  }

  function getSymmetry(): 1 | 3 {
    return symmetry;
  }

  function setDemoCount(n: number | null) {
    forcedDemoCount = n;
    if (n !== null) {
      syncBotPool(n);
    }
  }

  function tick(nowMs: number): Frame {
    if (lastTickMs === 0) lastTickMs = nowMs;
    const dt = Math.min(0.05, Math.max(0.001, (nowMs - lastTickMs) / 1000));
    lastTickMs = nowMs;

    const nowSec = nowMs / 1000;

    const activeUsers = new Set<string>();
    let releasedPoints = 0;
    let liveDrawers = 0;

    // 1. Advance playback queues for real user tracks (brisk & liquid responsive)
    for (const track of tracks.values()) {
      const isRecent =
        track.lastActiveAt > 0 && nowMs - track.lastActiveAt <= ACTIVE_WINDOW_MS;
      if (isRecent) activeUsers.add(track.u);

      if (track.lastEmitAt > 0 && nowMs - track.lastEmitAt <= LIVE_WINDOW_MS) liveDrawers += 1;

      const queuedPts = track.queueWs.length;
      if (queuedPts <= 0) continue;

      // Adaptive pacing: glide smoothly without starving between batches, match 24 Hz live
      // finger drawing cleanly, and catch up briskly if > 10 points are buffered
      let rate = SAMPLE_HZ * 1.45;
      if (queuedPts <= 4) {
        rate = SAMPLE_HZ * 0.95;
      } else if (queuedPts > 10) {
        rate = SAMPLE_HZ * Math.min(6, 1.5 + (queuedPts - 10) / 6);
      }

      let countToRelease = 0;
      if (queuedPts > 120) {
        countToRelease = Math.floor(queuedPts - 24);
        track.emitCarry = 0;
      } else {
        track.emitCarry += rate * dt;
        countToRelease = Math.min(Math.floor(track.emitCarry), queuedPts);
        track.emitCarry -= countToRelease;
      }

      if (countToRelease > 0) {
        const ptChunk = track.queuePts.splice(0, countToRelease * 3);
        const wChunk = track.queueWs.splice(0, countToRelease);
        for (let i = 0; i < ptChunk.length; i++) {
          track.pts.push(ptChunk[i]);
        }
        for (let i = 0; i < wChunk.length; i++) {
          track.ws.push(wChunk[i]);
          track.bs.push(nowSec);
        }
        if (track.ws.length > MAX_POINTS_PER_USER) {
          const drop = track.ws.length - MAX_POINTS_PER_USER;
          track.pts.splice(0, drop * 3);
          track.ws.splice(0, drop);
          track.bs.splice(0, drop);
        }
        dirtyColor[track.c] = true;
        track.lastEmitAt = nowMs;
        releasedPoints += countToRelease;
      } else if (track.queueWs.length > 0 && track.pts.length >= 3) {
        // Sub-point 60/120 FPS tip interpolation keeps the live head gliding smoothly every frame
        dirtyColor[track.c] = true;
      }
    }

    const activeCount = activeUsers.size;

    // 2. Demo bots: 5 when count is 0, or forcedDemoCount if ?demo=N is set
    const botsActive = forcedDemoCount !== null ? forcedDemoCount > 0 : activeCount === 0;
    if (forcedDemoCount !== null) {
      syncBotPool(forcedDemoCount);
    } else if (activeCount === 0) {
      syncBotPool(5);
    }

    const botStepDt = 1 / SAMPLE_HZ;
    if (botsActive) liveDrawers += bots.length;
    const smoothBotTips = botsActive && bots.length <= 15;

    for (let i = 0; i < bots.length; i++) {
      const bot = bots[i];
      if (botsActive) {
        bot.emitCarry += SAMPLE_HZ * dt;
        const steps = Math.min(4, Math.floor(bot.emitCarry));
        bot.emitCarry -= steps;
        for (let s = 0; s < steps; s++) {
          const committed = bot.nextPt;
          bot.pts.push(committed.x, committed.y, committed.z);
          bot.ws.push(committed.w);
          bot.bs.push(nowSec - (steps - 1 - s) * botStepDt);
          bot.simT += botStepDt;
          const { xIn, yIn } = sampleBotSteering(bot, bot.simT);
          bot.nextPt = bot.brush.step(xIn, yIn, botStepDt);
        }
        if (steps > 0) {
          const cap = bots.length > 15 ? 240 : MAX_POINTS_PER_USER;
          if (bot.ws.length > cap) {
            const drop = bot.ws.length - cap;
            bot.pts.splice(0, drop * 3);
            bot.ws.splice(0, drop);
            bot.bs.splice(0, drop);
          }
          dirtyColor[bot.c] = true;
          releasedPoints += steps;
        } else if (smoothBotTips && bot.ws.length >= 2) {
          // 60/120 FPS sub-point tip interpolation eliminates 15 FPS comet stepping
          dirtyColor[bot.c] = true;
        }
      } else if (bot.ws.length > 0) {
        const drop = Math.min(bot.ws.length, 3);
        bot.pts.splice(0, drop * 3);
        bot.ws.splice(0, drop);
        bot.bs.splice(0, drop);
        dirtyColor[bot.c] = true;
      }
    }

    // 3. Smooth energy metric (0..1)
    const instantActivity = Math.min(
      1,
      (releasedPoints / (dt * 90)) * 0.65 + Math.min(1, activeCount / 20) * 0.35,
    );
    const smoothK = 1 - Math.exp(-dt * 2.5);
    energy += (instantActivity - energy) * smoothK;

    // 4. Rebuild ONLY colours whose data changed (fresh array refs for cables VarGetArray_v2)
    const changed = new Array<boolean>(NUM_COLORS).fill(false);

    for (let c = 0; c < NUM_COLORS; c++) {
      if (!dirtyColor[c]) continue;
      dirtyColor[c] = false;
      changed[c] = true;

      const colorRibbons: number[][] = [];
      const colorWidths: number[][] = [];
      const colorBirths: number[][] = [];

      for (const track of tracks.values()) {
        if (track.c !== c || track.ws.length < 2) continue;
        const segments = prepareTrackSegments(track.pts, track.ws, track.bs);

        // Append a smooth 60/120 FPS sub-point tip interpolated toward the next queued point
        if (
          segments.length > 0 &&
          track.queueWs.length > 0 &&
          track.queueWs[0] > 0.001 &&
          track.emitCarry > 0.04
        ) {
          const lastSeg = segments[segments.length - 1];
          const n3 = lastSeg.pts.length;
          const lx = lastSeg.pts[n3 - 3];
          const ly = lastSeg.pts[n3 - 2];
          const lz = lastSeg.pts[n3 - 1];
          const nx = track.queuePts[0];
          const ny = track.queuePts[1];
          const nz = track.queuePts[2];
          const d2 = (nx - lx) * (nx - lx) + (ny - ly) * (ny - ly) + (nz - lz) * (nz - lz);
          if (d2 > 1e-6 && d2 <= MAX_STEP_SQ) {
            const frac = Math.min(0.98, track.emitCarry);
            let ix = lx + (nx - lx) * frac;
            let iy = ly + (ny - ly) * frac;
            let iz = lz + (nz - lz) * frac;
            // Hold interpolated tip onto the spherical shell
            const rL = Math.hypot(lx, ly, lz);
            const rN = Math.hypot(nx, ny, nz);
            const rI = Math.hypot(ix, iy, iz);
            if (rI > 0.05) {
              const scale = (rL + (rN - rL) * frac) / rI;
              ix *= scale;
              iy *= scale;
              iz *= scale;
            }
            const lw = lastSeg.ws[lastSeg.ws.length - 1];
            const nw = Math.max(0.1, Math.min(1, track.queueWs[0]));
            lastSeg.pts.push(ix, iy, iz);
            lastSeg.ws.push(lw + (nw - lw) * frac);
            lastSeg.bs.push(nowSec);
          }
        }

        for (let s = 0; s < segments.length; s++) {
          const seg = segments[s];
          colorRibbons.push(seg.pts);
          colorWidths.push(seg.ws);
          colorBirths.push(seg.bs);
          if (symmetry === 3) {
            colorRibbons.push(rotateY(seg.pts, COS120, SIN120));
            colorWidths.push(seg.ws);
            colorBirths.push(seg.bs);
            colorRibbons.push(rotateY(seg.pts, COS240, SIN240));
            colorWidths.push(seg.ws);
            colorBirths.push(seg.bs);
          }
        }
      }

      for (let i = 0; i < bots.length; i++) {
        const bot = bots[i];
        if (bot.c !== c || bot.ws.length < 2) continue;
        const copyPts = bot.pts.slice();
        const copyWs = bot.ws.slice();
        const copyBs = bot.bs.slice();

        // Append smooth 60/120 FPS sub-point tip for demo bots so idle sculpture never steps at 15 FPS
        if (smoothBotTips && bot.emitCarry > 0.04) {
          const n3 = copyPts.length;
          const lx = copyPts[n3 - 3];
          const ly = copyPts[n3 - 2];
          const lz = copyPts[n3 - 1];
          const frac = Math.min(0.98, bot.emitCarry);
          let ix = lx + (bot.nextPt.x - lx) * frac;
          let iy = ly + (bot.nextPt.y - ly) * frac;
          let iz = lz + (bot.nextPt.z - lz) * frac;
          const rL = Math.hypot(lx, ly, lz);
          const rN = Math.hypot(bot.nextPt.x, bot.nextPt.y, bot.nextPt.z);
          const rI = Math.hypot(ix, iy, iz);
          if (rI > 0.05) {
            const scale = (rL + (rN - rL) * frac) / rI;
            ix *= scale;
            iy *= scale;
            iz *= scale;
          }
          const lw = copyWs[copyWs.length - 1];
          copyPts.push(ix, iy, iz);
          copyWs.push(lw + (bot.nextPt.w - lw) * frac);
          copyBs.push(nowSec);
        }

        colorRibbons.push(copyPts);
        colorWidths.push(copyWs);
        colorBirths.push(copyBs);
        if (symmetry === 3) {
          colorRibbons.push(rotateY(copyPts, COS120, SIN120));
          colorWidths.push(copyWs);
          colorBirths.push(copyBs);
          colorRibbons.push(rotateY(copyPts, COS240, SIN240));
          colorWidths.push(copyWs);
          colorBirths.push(copyBs);
        }
      }

      cachedRibbons[c] = colorRibbons;
      cachedWidths[c] = colorWidths;
      cachedBirths[c] = colorBirths;
    }

    return {
      ribbons: cachedRibbons,
      widths: cachedWidths,
      births: cachedBirths,
      changed,
      count: activeCount,
      live: liveDrawers * symmetry,
      energy: Math.max(0, Math.min(1, energy)),
      pulsePos,
      pulseN,
      pulseColor,
    };
  }

  return {
    ingest,
    ping,
    setSymmetry,
    getSymmetry,
    setDemoCount,
    tick,
  };
}
