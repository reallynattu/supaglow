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
  changed: boolean[]; // per colour: did its data change since the last tick
  count: number; // real users seen in last 6 s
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

type UserRibbon = {
  u: string;
  c: number;
  pts: number[]; // flat [x,y,z, ...] world units
  queue: number[]; // flat [x,y,z, ...] awaiting playback
  seenSeq: Set<number>;
  minSeq: number;
  maxSeq: number;
  lastActiveAt: number;
  emitCarry: number;
};

type BotRibbon = {
  u: string;
  c: number;
  brush: Brush;
  pts: number[];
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
const COS120 = -0.5;
const SIN120 = Math.sqrt(3) / 2;
const COS240 = -0.5;
const SIN240 = -Math.sqrt(3) / 2;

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

const MAX_STEP_SQ = 0.35 * 0.35;

/**
 * Split a user's point stream wherever a reload or dropped batch caused a large spatial jump,
 * and apply a single lightweight interior smoothing pass so fast phone flicks read as silky curves.
 */
function prepareUserSegments(pts: number[]): number[][] {
  const segments: number[][] = [];
  let start = 0;

  for (let i = 3; i < pts.length; i += 3) {
    const dx = pts[i] - pts[i - 3];
    const dy = pts[i + 1] - pts[i - 2];
    const dz = pts[i + 2] - pts[i - 1];
    if (dx * dx + dy * dy + dz * dz > MAX_STEP_SQ) {
      if (i - start >= 6) {
        segments.push(smoothSegment(pts, start, i));
      }
      start = i;
    }
  }
  if (pts.length - start >= 6) {
    segments.push(smoothSegment(pts, start, pts.length));
  }
  return segments;
}

function smoothSegment(src: number[], start: number, end: number): number[] {
  const len = end - start;
  const out = new Array<number>(len);
  // Preserve tail and live head endpoints exactly
  out[0] = src[start];
  out[1] = src[start + 1];
  out[2] = src[start + 2];
  out[len - 3] = src[end - 3];
  out[len - 2] = src[end - 2];
  out[len - 1] = src[end - 1];

  for (let j = 3; j < len - 3; j += 3) {
    const k = start + j;
    out[j] = 0.22 * src[k - 3] + 0.56 * src[k] + 0.22 * src[k + 3];
    out[j + 1] = 0.22 * src[k - 2] + 0.56 * src[k + 1] + 0.22 * src[k + 4];
    out[j + 2] = 0.22 * src[k - 1] + 0.56 * src[k + 2] + 0.22 * src[k + 5];
  }
  return out;
}

function sampleBotSteering(bot: BotRibbon, t: number): { xIn: number; yIn: number } {
  // Keep angular motion smooth and forward-flowing so bots weave graceful curves without cusps
  const xIn =
    0.32 +
    0.38 * Math.sin(t * bot.f1 + bot.p1) +
    0.22 * Math.cos(t * bot.f2 + bot.p2);
  const yIn =
    0.58 * Math.sin(t * bot.f2 * 0.72 + bot.p3) +
    0.26 * Math.sin(t * bot.f3 + bot.p1);
  return { xIn, yIn };
}

function createBot(index: number, prewarmSteps: number): BotRibbon {
  const u = `~bot${index}`;
  const h = hashUserId(u);
  const c = index % NUM_COLORS;
  const brush = createBrush(u);

  const bot: BotRibbon = {
    u,
    c,
    brush,
    pts: [],
    emitCarry: 0,
    simT: 0,
    f1: 0.14 + ((h & 0xff) / 255) * 0.14,
    f2: 0.19 + (((h >>> 8) & 0xff) / 255) * 0.16,
    f3: 0.08 + (((h >>> 16) & 0xff) / 255) * 0.11,
    p1: ((h & 0xfff) / 0xfff) * Math.PI * 2,
    p2: (((h >>> 12) & 0xfff) / 0xfff) * Math.PI * 2,
    p3: (((h >>> 20) & 0xfff) / 0xfff) * Math.PI * 2,
  };

  // Settle initial latitude smoothly before recording so frame 0 has zero startup kink
  const dt = 1 / SAMPLE_HZ;
  for (let i = 0; i < 45; i++) {
    bot.simT += dt;
    const { xIn, yIn } = sampleBotSteering(bot, bot.simT);
    bot.brush.step(xIn, yIn, dt);
  }

  // Prewarm visible trail so the sculpture is rich and moving on frame 0
  for (let i = 0; i < prewarmSteps; i++) {
    bot.simT += dt;
    const { xIn, yIn } = sampleBotSteering(bot, bot.simT);
    const pt = bot.brush.step(xIn, yIn, dt);
    bot.pts.push(pt.x, pt.y, pt.z);
  }
  if (bot.pts.length > MAX_POINTS_PER_USER * 3) {
    bot.pts.splice(0, bot.pts.length - MAX_POINTS_PER_USER * 3);
  }
  return bot;
}

export function createSculpture(opts?: { demoCount?: number | null }): Sculpture {
  const users = new Map<string, UserRibbon>();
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

  function syncBotPool(desiredCount: number) {
    const target = Math.max(0, Math.min(120, Math.floor(desiredCount)));
    if (bots.length < target) {
      const prewarm = target > 12 ? 90 : 150;
      for (let i = bots.length; i < target; i++) {
        const b = createBot(i, prewarm);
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

    let user = users.get(batch.u);
    if (!user) {
      user = {
        u: batch.u,
        c,
        pts: [],
        queue: [],
        seenSeq: new Set<number>(),
        minSeq: batch.q,
        maxSeq: batch.q,
        lastActiveAt: instant ? 0 : performance.now(),
        emitCarry: 0,
      };
      users.set(batch.u, user);
    }

    if (user.seenSeq.has(batch.q)) return;
    user.seenSeq.add(batch.q);

    // Keep seenSeq bounded in very long sessions
    if (user.seenSeq.size > 4000) {
      const oldest = user.seenSeq.values().next().value;
      if (oldest !== undefined) user.seenSeq.delete(oldest);
    }

    const colorChanged = user.c !== c;
    if (colorChanged) {
      dirtyColor[user.c] = true;
      user.c = c;
    }

    const decoded: number[] = [];
    for (let i = 0; i + 3 < batch.p.length; i += 4) {
      const x = batch.p[i] / Q;
      const y = batch.p[i + 1] / Q;
      const z = batch.p[i + 2] / Q;
      if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z)) {
        decoded.push(x, y, z);
      }
    }
    if (decoded.length === 0) return;

    if (instant) {
      if (user.pts.length > 0 && batch.q < user.minSeq) {
        // Older history arrived after newer live points: prepend safely
        user.pts = decoded.concat(user.pts);
      } else {
        for (let i = 0; i < decoded.length; i++) {
          user.pts.push(decoded[i]);
        }
      }
      const maxFloats = MAX_POINTS_PER_USER * 3;
      if (user.pts.length > maxFloats) {
        user.pts.splice(0, user.pts.length - maxFloats);
      }
      dirtyColor[user.c] = true;
    } else {
      for (let i = 0; i < decoded.length; i++) {
        user.queue.push(decoded[i]);
      }
      user.lastActiveAt = lastTickMs > 0 ? lastTickMs : performance.now();
    }

    if (batch.q < user.minSeq) user.minSeq = batch.q;
    if (batch.q > user.maxSeq) user.maxSeq = batch.q;
  }

  function ping(u: string) {
    const user = users.get(u);
    if (user && user.pts.length >= 3) {
      const n = user.pts.length;
      pulsePos = [user.pts[n - 3], user.pts[n - 2], user.pts[n - 1]];
      pulseColor = user.c;
    } else {
      pulsePos = [0, 0, 0];
      pulseColor = hashUserId(u) % NUM_COLORS;
    }
    pulseN += 1;
    energy = Math.min(1, energy + 0.18);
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

    let activeCount = 0;
    let releasedPoints = 0;
    const maxFloats = MAX_POINTS_PER_USER * 3;

    // 1. Advance playback queues for real users
    for (const user of users.values()) {
      const isRecent =
        user.lastActiveAt > 0 && nowMs - user.lastActiveAt <= ACTIVE_WINDOW_MS;
      if (isRecent) activeCount += 1;

      const queuedPts = user.queue.length / 3;
      if (queuedPts <= 0) continue;

      // Release at SAMPLE_HZ; speed up smoothly when >2 batches (~15 points) wait
      let rate = SAMPLE_HZ;
      if (queuedPts > 15) {
        rate = SAMPLE_HZ * Math.min(6, 1 + (queuedPts - 15) / 15);
      }

      // If huge backlog accumulated (e.g., tab resumed), flush surplus straight in
      let countToRelease = 0;
      if (queuedPts > 120) {
        countToRelease = Math.floor(queuedPts - 30);
        user.emitCarry = 0;
      } else {
        user.emitCarry += rate * dt;
        countToRelease = Math.min(Math.floor(user.emitCarry), queuedPts);
        user.emitCarry -= countToRelease;
      }

      if (countToRelease > 0) {
        const floatCount = countToRelease * 3;
        const chunk = user.queue.splice(0, floatCount);
        for (let i = 0; i < chunk.length; i++) {
          user.pts.push(chunk[i]);
        }
        if (user.pts.length > maxFloats) {
          user.pts.splice(0, user.pts.length - maxFloats);
        }
        dirtyColor[user.c] = true;
        releasedPoints += countToRelease;
      }
    }

    // 2. Demo bots: 5 when count is 0, or forcedDemoCount if ?demo=N is set
    const botsActive = forcedDemoCount !== null ? forcedDemoCount > 0 : activeCount === 0;
    if (forcedDemoCount !== null) {
      syncBotPool(forcedDemoCount);
    } else if (activeCount === 0) {
      syncBotPool(5);
    }

    const botStepDt = 1 / SAMPLE_HZ;

    for (let i = 0; i < bots.length; i++) {
      const bot = bots[i];
      if (botsActive) {
        bot.emitCarry += SAMPLE_HZ * dt;
        const steps = Math.min(4, Math.floor(bot.emitCarry));
        bot.emitCarry -= steps;
        for (let s = 0; s < steps; s++) {
          bot.simT += botStepDt;
          const { xIn, yIn } = sampleBotSteering(bot, bot.simT);
          const pt = bot.brush.step(xIn, yIn, botStepDt);
          bot.pts.push(pt.x, pt.y, pt.z);
        }
        if (steps > 0) {
          const cap = bots.length > 15 ? 240 * 3 : maxFloats;
          if (bot.pts.length > cap) {
            bot.pts.splice(0, bot.pts.length - cap);
          }
          dirtyColor[bot.c] = true;
          releasedPoints += steps;
        }
      } else if (bot.pts.length > 0) {
        // Real users arrived: gently dissolve idle bot trails so there's no sudden cut
        bot.pts.splice(0, Math.min(bot.pts.length, 9));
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

    // 4. Rebuild ONLY colours whose data changed (fresh array reference for cables VarGetArray_v2)
    const changed = new Array<boolean>(NUM_COLORS).fill(false);

    for (let c = 0; c < NUM_COLORS; c++) {
      if (!dirtyColor[c]) continue;
      dirtyColor[c] = false;
      changed[c] = true;

      const colorRibbons: number[][] = [];

      for (const user of users.values()) {
        if (user.c !== c || user.pts.length < 6) continue;
        const segments = prepareUserSegments(user.pts);
        for (let s = 0; s < segments.length; s++) {
          const seg = segments[s];
          colorRibbons.push(seg);
          if (symmetry === 3) {
            colorRibbons.push(rotateY(seg, COS120, SIN120));
            colorRibbons.push(rotateY(seg, COS240, SIN240));
          }
        }
      }

      for (let i = 0; i < bots.length; i++) {
        const bot = bots[i];
        if (bot.c !== c || bot.pts.length < 6) continue;
        colorRibbons.push(bot.pts.slice());
        if (symmetry === 3) {
          colorRibbons.push(rotateY(bot.pts, COS120, SIN120));
          colorRibbons.push(rotateY(bot.pts, COS240, SIN240));
        }
      }

      cachedRibbons[c] = colorRibbons;
    }

    return {
      ribbons: cachedRibbons,
      changed,
      count: activeCount,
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
