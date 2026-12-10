"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { clamp, createBrush, hashUserId, tiltToInput, type Brush } from "@/lib/brush";
import { createStrokeSender, type StrokeSender } from "@/lib/feed";
import {
  PALETTE,
  PALETTE_NAMES,
  Q,
  SAMPLE_HZ,
  type Batch,
} from "@/lib/protocol";

type PermissionAPI = {
  requestPermission?: () => Promise<PermissionState | "granted" | "denied">;
};

type Identity = {
  u: string;
  c: number;
};

type LocalPoint = {
  x: number;
  y: number;
  z: number;
  w: number; // 0.12..1.0 velocity-driven stroke width
  c: number;
  tMs: number;
  breakBefore?: boolean;
};

type Spark = {
  x: number;
  y: number;
  vx: number;
  vy: number;
  size: number;
  life: number;
  maxLife: number;
  color: string;
};

type Ripple = {
  id: number;
  x: number;
  y: number;
};

const STORAGE_UID = "supaglow_u";
const STORAGE_COLOR = "supaglow_c";
const STORAGE_SEQ = "supaglow_q";
const FINGER_WIRE_HZ = 24;

function loadIdentity(): Identity {
  let u = "";
  let c = -1;
  try {
    u = window.localStorage.getItem(STORAGE_UID) ?? "";
    const storedC = window.localStorage.getItem(STORAGE_COLOR);
    if (storedC !== null) {
      const parsed = Number.parseInt(storedC, 10);
      if (Number.isInteger(parsed) && parsed >= 0 && parsed < PALETTE.length) {
        c = parsed;
      }
    }
  } catch {
    // Webviews / private browsing may block localStorage
  }

  if (!u || u.length > 16) {
    const raw =
      typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
        ? crypto.randomUUID()
        : `${Math.random().toString(36).slice(2, 10)}${Date.now().toString(36)}`;
    u = raw.replace(/-/g, "").slice(0, 8);
    try {
      window.localStorage.setItem(STORAGE_UID, u);
    } catch {}
  }

  if (c < 0) {
    c = hashUserId(u) % PALETTE.length;
    try {
      window.localStorage.setItem(STORAGE_COLOR, String(c));
    } catch {}
  }

  return { u, c };
}

function loadNextSeq(): number {
  try {
    const raw = window.localStorage.getItem(STORAGE_SEQ);
    const parsed = raw ? Number.parseInt(raw, 10) : 0;
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
  } catch {
    return 0;
  }
}

function saveSeq(q: number) {
  try {
    window.localStorage.setItem(STORAGE_SEQ, String(q));
  } catch {}
}

/**
 * Draw a single continuous, seam-free variable-width ribbon polygon on a 2D canvas.
 * Subdivides long spans with Catmull-Rom interpolation so fast swipes curve like butter,
 * and caps both ends with exact semicircles so there are zero dotted overlaps or kinks.
 */
function fillTaperedRibbon(
  ctx: CanvasRenderingContext2D,
  rawXs: number[],
  rawYs: number[],
  rawHalfWidths: number[],
) {
  const m = rawXs.length;
  if (m < 2) return;

  // Catmull-Rom smooth subdivision for spans > 7 px so fast curves stay round
  const xs: number[] = [];
  const ys: number[] = [];
  const halfWidths: number[] = [];

  for (let i = 0; i < m - 1; i++) {
    const i0 = Math.max(0, i - 1);
    const i1 = i;
    const i2 = i + 1;
    const i3 = Math.min(m - 1, i + 2);

    const x0 = rawXs[i0], y0 = rawYs[i0];
    const x1 = rawXs[i1], y1 = rawYs[i1];
    const x2 = rawXs[i2], y2 = rawYs[i2];
    const x3 = rawXs[i3], y3 = rawYs[i3];
    const w1 = rawHalfWidths[i1];
    const w2 = rawHalfWidths[i2];

    const dist = Math.hypot(x2 - x1, y2 - y1);
    const sub = dist > 7 ? Math.min(5, Math.ceil(dist / 6)) : 1;
    const steps = i === m - 2 ? sub + 1 : sub;

    for (let s = 0; s < steps; s++) {
      const t = s / sub;
      if (s === 0) {
        xs.push(x1);
        ys.push(y1);
        halfWidths.push(w1);
      } else if (s === sub) {
        xs.push(x2);
        ys.push(y2);
        halfWidths.push(w2);
      } else {
        const t2 = t * t;
        const t3 = t2 * t;
        const cx =
          0.5 *
          (2 * x1 +
            (-x0 + x2) * t +
            (2 * x0 - 5 * x1 + 4 * x2 - x3) * t2 +
            (-x0 + 3 * x1 - 3 * x2 + x3) * t3);
        const cy =
          0.5 *
          (2 * y1 +
            (-y0 + y2) * t +
            (2 * y0 - 5 * y1 + 4 * y2 - y3) * t2 +
            (-y0 + 3 * y1 - 3 * y2 + y3) * t3);
        xs.push(cx);
        ys.push(cy);
        halfWidths.push(w1 + (w2 - w1) * t);
      }
    }
  }

  const n = xs.length;
  if (n < 2) return;

  const leftX = new Float32Array(n);
  const leftY = new Float32Array(n);
  const rightX = new Float32Array(n);
  const rightY = new Float32Array(n);

  let lastTx = 1;
  let lastTy = 0;
  for (let i = 0; i < n; i++) {
    const prev = i > 0 ? i - 1 : i;
    const next = i < n - 1 ? i + 1 : i;
    let tx = xs[next] - xs[prev];
    let ty = ys[next] - ys[prev];
    const len = Math.hypot(tx, ty);
    if (len > 1e-4) {
      tx /= len;
      ty /= len;
      lastTx = tx;
      lastTy = ty;
    } else {
      tx = lastTx;
      ty = lastTy;
    }
    const nx = -ty;
    const ny = tx;
    const hw = halfWidths[i];
    leftX[i] = xs[i] + nx * hw;
    leftY[i] = ys[i] + ny * hw;
    rightX[i] = xs[i] - nx * hw;
    rightY[i] = ys[i] - ny * hw;
  }

  const tipHw = Math.max(0.5, halfWidths[n - 1]);
  const tipAngle = Math.atan2(leftY[n - 1] - ys[n - 1], leftX[n - 1] - xs[n - 1]);
  const tailHw = Math.max(0.5, halfWidths[0]);
  const tailAngle = Math.atan2(rightY[0] - ys[0], rightX[0] - xs[0]);

  ctx.beginPath();
  ctx.moveTo(leftX[0], leftY[0]);
  for (let i = 1; i < n; i++) {
    ctx.lineTo(leftX[i], leftY[i]);
  }
  // Exact semicircle cap around the head from left edge -> front -> right edge
  ctx.arc(xs[n - 1], ys[n - 1], tipHw, tipAngle, tipAngle - Math.PI, true);
  for (let i = n - 2; i >= 0; i--) {
    ctx.lineTo(rightX[i], rightY[i]);
  }
  // Exact semicircle cap around the tail from right edge -> back -> left edge
  ctx.arc(xs[0], ys[0], tailHw, tailAngle, tailAngle - Math.PI, true);
  ctx.closePath();
  ctx.fill();
}

export default function DrawPage() {
  const [identity, setIdentity] = useState<Identity>({ u: "", c: 0 });
  const [started, setStarted] = useState(false);
  const [controlMode, setControlMode] = useState<"draw" | "tilt">("draw");
  const [sensorAvailable, setSensorAvailable] = useState(false);
  const [centeredFeedback, setCenteredFeedback] = useState(false);
  const [hasTouchedOrb, setHasTouchedOrb] = useState(false);
  const [ripples, setRipples] = useState<Ripple[]>([]);

  const previewCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const orbWrapRef = useRef<HTMLDivElement | null>(null);
  const brushRef = useRef<Brush | null>(null);
  const senderRef = useRef<StrokeSender | null>(null);
  const wakeLockRef = useRef<WakeLockSentinel | null>(null);
  const wantAwakeRef = useRef(false);

  const startedRef = useRef(false);
  const controlModeRef = useRef<"draw" | "tilt">("draw");
  const identityRef = useRef<Identity>({ u: "", c: 0 });
  const seqRef = useRef(0);

  // Tilt sensor & snow-globe parallax state
  const sensorInputRef = useRef({ x: 0, y: 0 });
  const liveVectorRef = useRef({ x: 0, y: 0 });
  const gotSensorRef = useRef(false);
  const lastBetaRef = useRef<number | null>(null);
  const neutralBetaRef = useRef<number | null>(null);
  const calibSamplesRef = useRef<number[]>([]);
  const calibStartRef = useRef<number>(0);
  const lastShakeAtRef = useRef<number>(0);

  // High-frequency direct 3D finger sculpting state
  const fingerRef = useRef({
    down: false,
    liftedAt: 0,
    nx: 0,
    ny: 0,
    smoothNx: 0,
    smoothNy: 0,
    lastRawNx: 0,
    lastRawNy: 0,
    lastEventTs: 0,
    lastMovePerfMs: 0,
    lastWirePerfMs: 0,
    speed: 0, // smoothed 0..1 physical velocity
    displaySpeed: 0, // visual speed ring 0..1
    needsBreak: true,
    localNeedsBreak: true,
    turntableAngle: 0,
    lastEmitX: 0,
    lastEmitY: 0,
    lastEmitZ: 0,
    hasLastEmit: false,
    lastHapticAt: 0,
  });

  const orbPulseAtRef = useRef<number>(0);
  const sparksRef = useRef<Spark[]>([]);

  // Sampling & local multi-stroke trail buffer
  const pendingWireRef = useRef<number[]>([]);
  const pendingColorRef = useRef<number>(0);
  const urgentFlushRef = useRef<boolean>(false);
  const localTrailRef = useRef<LocalPoint[]>([]);
  const rippleSeqRef = useRef(0);

  useEffect(() => {
    controlModeRef.current = controlMode;
    if (controlMode === "draw") {
      fingerRef.current.needsBreak = true;
      fingerRef.current.localNeedsBreak = true;
    }
  }, [controlMode]);

  // Initialize user id, color, seq, signal QR auto-dismiss immediately on scan, and harden mobile gestures
  useEffect(() => {
    let active = true;
    const id = loadIdentity();
    identityRef.current = id;
    pendingColorRef.current = id.c;
    seqRef.current = loadNextSeq();
    brushRef.current = createBrush(id.u);
    const sender = createStrokeSender();
    senderRef.current = sender;

    // Fire immediately so the QR on /screen or / auto-dismisses the moment the phone scans it
    void sender.sendJoin(id.u, id.c);

    queueMicrotask(() => {
      if (active) setIdentity(id);
    });

    const preventGesture = (e: Event) => e.preventDefault();
    const preventContext = (e: Event) => e.preventDefault();
    document.addEventListener("gesturestart", preventGesture, { passive: false });
    document.addEventListener("contextmenu", preventContext);

    return () => {
      active = false;
      document.removeEventListener("gesturestart", preventGesture);
      document.removeEventListener("contextmenu", preventContext);
      senderRef.current?.destroy();
      senderRef.current = null;
      if (wakeLockRef.current) {
        wakeLockRef.current.release().catch(() => {});
        wakeLockRef.current = null;
      }
    };
  }, []);

  function acquireWakeLock() {
    wantAwakeRef.current = true;
    try {
      if ("wakeLock" in navigator && navigator.wakeLock?.request) {
        navigator.wakeLock
          .request("screen")
          .then((sentinel) => {
            wakeLockRef.current = sentinel;
          })
          .catch(() => {});
      }
    } catch {
      // Unsupported webview or low-battery refusal
    }
  }

  const flushNowIfPending = useCallback(() => {
    if (document.hidden || pendingWireRef.current.length < 4 || !senderRef.current) return;
    const wire = pendingWireRef.current.splice(0, 400);
    const batchColor = pendingColorRef.current;
    seqRef.current += 1;
    saveSeq(seqRef.current);
    const batch: Batch = {
      u: identityRef.current.u,
      c: batchColor,
      q: seqRef.current,
      p: wire,
      s: "phone",
    };
    void senderRef.current.sendBatch(batch);
  }, []);

  function triggerPing(clientX?: number, clientY?: number) {
    if (!startedRef.current || !senderRef.current || !identityRef.current.u) return;
    void senderRef.current.sendPing(identityRef.current.u);
    orbPulseAtRef.current = performance.now();
    try {
      navigator.vibrate?.(30);
    } catch {}

    const rx = clientX ?? window.innerWidth / 2;
    const ry = clientY ?? window.innerHeight / 2;
    const id = ++rippleSeqRef.current;
    setRipples((prev) => [...prev.slice(-3), { id, x: rx, y: ry }]);
    window.setTimeout(() => {
      setRipples((prev) => prev.filter((r) => r.id !== id));
    }, 750);
  }

  function projectFingerToWorld(nx: number, ny: number, speed: number) {
    const brush = brushRef.current;
    const rShell = brush ? brush.getRadius(speed * 0.1) : 0.82;
    const lx = nx * rShell;
    const ly = ny * rShell;
    const lz = Math.sqrt(Math.max(0.025, rShell * rShell - lx * lx - ly * ly));

    const angle = fingerRef.current.turntableAngle;
    const cosA = Math.cos(angle);
    const sinA = Math.sin(angle);
    return {
      wx: lx * cosA + lz * sinA,
      wy: ly,
      wz: -lx * sinA + lz * cosA,
    };
  }

  const pushLocalPreviewPoint = useCallback(
    (
      x: number,
      y: number,
      z: number,
      w: number,
      c: number,
      breakBefore: boolean,
    ) => {
      localTrailRef.current.push({
        x,
        y,
        z,
        w: breakBefore ? Math.max(0.14, w) : w,
        c,
        tMs: performance.now(),
        breakBefore,
      });
      if (localTrailRef.current.length > 520) {
        localTrailRef.current.shift();
      }
    },
    [],
  );

  const pushWirePoint = useCallback(
    (
      x: number,
      y: number,
      z: number,
      w: number,
      breakBefore: boolean,
      addLocal = true,
    ) => {
      const c = identityRef.current.c;
      if (pendingWireRef.current.length >= 4 && pendingColorRef.current !== c) {
        flushNowIfPending();
      }
      pendingColorRef.current = c;

      const qx = clamp(Math.round(x * Q), -Q, Q);
      const qy = clamp(Math.round(y * Q), -Q, Q);
      const qz = clamp(Math.round(z * Q), -Q, Q);
      // w = 0 encodes an explicit pen-up/pen-down break; normal widths span 100..1000 for 6x speed contrast
      const qw = breakBefore ? 0 : clamp(Math.round(w * Q), 100, Q);

      pendingWireRef.current.push(qx, qy, qz, qw);
      if (pendingWireRef.current.length > 400) {
        pendingWireRef.current.splice(0, pendingWireRef.current.length - 400);
      }

      if (addLocal) {
        pushLocalPreviewPoint(qx / Q, qy / Q, qz / Q, qw / Q, c, breakBefore);
      }
    },
    [flushNowIfPending, pushLocalPreviewPoint],
  );

  function spawnFingerSparks(nx: number, ny: number, speed: number) {
    if (speed < 0.28) return;
    const count = speed > 0.72 ? 3 : speed > 0.48 ? 2 : 1;
    const color = PALETTE[identityRef.current.c];
    for (let i = 0; i < count; i++) {
      const ang = Math.random() * Math.PI * 2;
      const spd = (0.18 + Math.random() * 0.55) * (0.4 + speed);
      sparksRef.current.push({
        x: nx,
        y: ny,
        vx: Math.cos(ang) * spd,
        vy: Math.sin(ang) * spd,
        size: 1.4 + Math.random() * 2.4 * speed,
        life: 0,
        maxLife: 0.32 + Math.random() * 0.34,
        color,
      });
    }
    if (sparksRef.current.length > 80) {
      sparksRef.current.splice(0, sparksRef.current.length - 80);
    }
  }

  // Handle orientation/shake listeners, visibility pause/resume, sampling loop, live 3D orb preview, and batched flush
  useEffect(() => {
    if (!started) return;
    startedRef.current = true;

    let stopped = false;
    let rafId = 0;
    let flushTimer: number | null = null;
    let watchdogTimer: number | null = null;

    const onOrientation = (e: DeviceOrientationEvent) => {
      if (
        e.beta === null ||
        e.gamma === null ||
        !Number.isFinite(e.beta) ||
        !Number.isFinite(e.gamma)
      ) {
        return;
      }

      lastBetaRef.current = e.beta;
      const now = performance.now();
      if (!gotSensorRef.current) {
        gotSensorRef.current = true;
        calibStartRef.current = now;
        calibSamplesRef.current = [e.beta];
        setSensorAvailable(true);
      }

      // Calibrate neutralBeta as the mean over the first 0.25 s of sensor events
      if (neutralBetaRef.current === null) {
        calibSamplesRef.current.push(e.beta);
        if (now - calibStartRef.current >= 250) {
          const sum = calibSamplesRef.current.reduce((a, b) => a + b, 0);
          neutralBetaRef.current = sum / calibSamplesRef.current.length;
        }
      }

      const neutral = neutralBetaRef.current ?? e.beta;
      const { xIn, yIn } = tiltToInput(e.beta, e.gamma, neutral);
      sensorInputRef.current.x = xIn;
      sensorInputRef.current.y = yIn;
    };

    // Shake phone to pulse light burst on the big screen
    const onMotion = (e: DeviceMotionEvent) => {
      const a = e.acceleration ?? e.accelerationIncludingGravity;
      if (!a || a.x === null || a.y === null || a.z === null) return;
      const mag = Math.hypot(a.x, a.y, a.z);
      const threshold = e.acceleration ? 16 : 26;
      const now = performance.now();
      if (mag > threshold && now - lastShakeAtRef.current > 1200) {
        lastShakeAtRef.current = now;
        triggerPing();
      }
    };

    window.addEventListener("deviceorientation", onOrientation, true);
    window.addEventListener("devicemotion", onMotion, true);

    watchdogTimer = window.setTimeout(() => {
      if (!gotSensorRef.current) {
        setSensorAvailable(false);
        setControlMode("draw");
      }
    }, 1200);

    let lastFrameMs = performance.now();
    let sampleAccum = 0;

    function drawPreview(nowMs: number, dt: number) {
      const canvas = previewCanvasRef.current;
      if (!canvas) return;
      const ctx = canvas.getContext("2d");
      if (!ctx) return;

      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const cssW = canvas.clientWidth || 288;
      const cssH = canvas.clientHeight || 288;
      const targetW = Math.round(cssW * dpr);
      const targetH = Math.round(cssH * dpr);
      if (canvas.width !== targetW || canvas.height !== targetH) {
        canvas.width = targetW;
        canvas.height = targetH;
      }

      ctx.save();
      ctx.scale(dpr, dpr);
      ctx.clearRect(0, 0, cssW, cssH);

      const cx = cssW / 2;
      const cy = cssH / 2;
      const radius = Math.min(cssW, cssH) * 0.43;
      const color = PALETTE[identityRef.current.c];
      const f = fingerRef.current;
      const vx = liveVectorRef.current.x;
      const vy = liveVectorRef.current.y;
      const mag = Math.min(1, Math.hypot(vx, vy));

      // Subtle 3D glass sphere wireframe + live speed perimeter halo
      ctx.strokeStyle = "rgba(255,255,255,0.08)";
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.arc(cx, cy, radius, 0, Math.PI * 2);
      ctx.stroke();

      ctx.beginPath();
      ctx.ellipse(cx, cy, radius, radius * 0.3, 0, 0, Math.PI * 2);
      ctx.stroke();

      ctx.beginPath();
      ctx.ellipse(cx, cy, radius * 0.3, radius, 0, 0, Math.PI * 2);
      ctx.stroke();

      // Dynamic velocity glow ring around orb rim — directly shows speed-to-thickness energy
      const ringSpeed = f.down ? f.displaySpeed : controlModeRef.current === "tilt" ? mag : f.displaySpeed;
      if (ringSpeed > 0.03) {
        ctx.save();
        ctx.strokeStyle = color;
        ctx.globalAlpha = 0.22 + 0.68 * ringSpeed;
        ctx.lineWidth = 1.5 + ringSpeed * 5.5;
        ctx.shadowColor = color;
        ctx.shadowBlur = 10 + ringSpeed * 18;
        ctx.beginPath();
        ctx.arc(cx, cy, radius + 3, 0, Math.PI * 2);
        ctx.stroke();
        ctx.restore();
      }

      // Snow-globe 3D parallax when finger is lifted; 100% locked steady under finger while drawing
      const parallaxYaw = !f.down && gotSensorRef.current ? vx * 0.26 : 0;
      const parallaxPitch = !f.down && gotSensorRef.current ? -vy * 0.22 : 0;
      const viewYaw = f.turntableAngle + parallaxYaw;
      const cosA = Math.cos(viewYaw);
      const sinA = Math.sin(viewYaw);
      const cosP = Math.cos(parallaxPitch);
      const sinP = Math.sin(parallaxPitch);

      // Render multi-color trails as continuous seam-free tapered ribbons with additive neon glow
      const trail = localTrailRef.current;
      if (trail.length >= 2) {
        // Split trail into continuous single-color stroke runs
        const runs: Array<{ color: string; pts: LocalPoint[] }> = [];
        let cur: LocalPoint[] = [trail[0]];
        for (let i = 1; i < trail.length; i++) {
          const pt = trail[i];
          if (pt.breakBefore || pt.c !== trail[i - 1].c) {
            if (cur.length >= 2) runs.push({ color: PALETTE[cur[0].c], pts: cur });
            cur = [pt];
          } else {
            cur.push(pt);
          }
        }
        if (cur.length >= 2) runs.push({ color: PALETTE[cur[0].c], pts: cur });

        ctx.save();
        ctx.globalCompositeOperation = "lighter";

        for (let r = 0; r < runs.length; r++) {
          const run = runs[r];
          const n = run.pts.length;
          const xs: number[] = new Array(n);
          const ys: number[] = new Array(n);
          const outerHW: number[] = new Array(n);
          const coreHW: number[] = new Array(n);
          let avgDepth = 0;

          for (let i = 0; i < n; i++) {
            const pt = run.pts[i];
            const rx = pt.x * cosA - pt.z * sinA;
            const rz0 = pt.x * sinA + pt.z * cosA;
            const ry = pt.y * cosP - rz0 * sinP;
            const rz = pt.y * sinP + rz0 * cosP;

            const scale = 1 / (1.88 - rz * 0.48);
            xs[i] = cx + rx * radius * 1.48 * scale;
            ys[i] = cy - ry * radius * 1.48 * scale;
            avgDepth += rz;

            // Dramatic velocity-to-width mapping: 1.6px fine silk -> 15px thick bold neon stroke
            const u = i / (n - 1);
            const endTaper =
              Math.min(1, i / Math.min(6, n * 0.4)) *
              (0.45 + 0.55 * Math.min(1, (n - 1 - i) / 3 + 0.3));
            const speedCurve = Math.pow(clamp(pt.w, 0.1, 1), 1.3);
            const halfW = (0.9 + 7.2 * speedCurve) * (0.35 + 0.65 * u) * endTaper;
            outerHW[i] = halfW * 2.15;
            coreHW[i] = halfW;
          }

          avgDepth /= n;
          const ageSec = (nowMs - run.pts[n - 1].tMs) / 1000;
          const freshness = Math.exp(-Math.max(0, ageSec - 2.5) / 8);
          const depthFactor = clamp(0.45 + (avgDepth + 1) * 0.32, 0.25, 1);

          // Pass 1: Soft wide colored outer bloom
          ctx.fillStyle = run.color;
          ctx.globalAlpha = 0.24 * freshness * depthFactor;
          fillTaperedRibbon(ctx, xs, ys, outerHW);

          // Pass 2: Saturated luminous ribbon body
          ctx.fillStyle = run.color;
          ctx.globalAlpha = 0.88 * freshness * depthFactor;
          fillTaperedRibbon(ctx, xs, ys, coreHW);

          // Pass 3: White-hot inner filament on fresh / fast strokes
          const innerHW = coreHW.map((hw) => hw * 0.36);
          ctx.fillStyle = "#ffffff";
          ctx.globalAlpha = 0.48 * freshness * depthFactor;
          fillTaperedRibbon(ctx, xs, ys, innerHW);
        }

        // Bright incandescent comet head at latest point
        const head = trail[trail.length - 1];
        const hx0 = head.x * cosA - head.z * sinA;
        const hz0 = head.x * sinA + head.z * cosA;
        const hy = head.y * cosP - hz0 * sinP;
        const hz = head.y * sinP + hz0 * cosP;
        const hScale = 1 / (1.88 - hz * 0.48);
        const hx = cx + hx0 * radius * 1.48 * hScale;
        const hyPx = cy - hy * radius * 1.48 * hScale;
        const headW = 4 + Math.pow(clamp(head.w, 0.1, 1), 1.2) * 8;

        ctx.globalAlpha = 0.45;
        ctx.fillStyle = PALETTE[head.c];
        ctx.beginPath();
        ctx.arc(hx, hyPx, headW * 1.8, 0, Math.PI * 2);
        ctx.fill();

        ctx.globalAlpha = 0.95;
        ctx.fillStyle = "#ffffff";
        ctx.beginPath();
        ctx.arc(hx, hyPx, Math.max(3, headW * 0.55), 0, Math.PI * 2);
        ctx.fill();

        // Update & draw interactive speed sparks
        const sparks = sparksRef.current;
        for (let i = sparks.length - 1; i >= 0; i--) {
          const sp = sparks[i];
          sp.life += dt;
          if (sp.life >= sp.maxLife) {
            sparks.splice(i, 1);
            continue;
          }
          sp.x += sp.vx * dt;
          sp.y += sp.vy * dt;
          sp.vx *= Math.exp(-dt * 2.5);
          sp.vy *= Math.exp(-dt * 2.5);
          const alpha = 1 - sp.life / sp.maxLife;
          const sx = cx + sp.x * radius;
          const sy = cy - sp.y * radius;
          ctx.globalAlpha = alpha * 0.9;
          ctx.fillStyle = sp.color;
          ctx.beginPath();
          ctx.arc(sx, sy, sp.size * alpha, 0, Math.PI * 2);
          ctx.fill();
        }

        ctx.restore();
      }

      // Tilt mode directional rim dots + live steering reticle
      if (controlModeRef.current === "tilt" && !f.down) {
        const dirs: Array<{ dx: number; dy: number; active: number }> = [
          { dx: 0, dy: -1, active: Math.max(0, vy) },
          { dx: 0, dy: 1, active: Math.max(0, -vy) },
          { dx: -1, dy: 0, active: Math.max(0, -vx) },
          { dx: 1, dy: 0, active: Math.max(0, vx) },
        ];
        for (const d of dirs) {
          const ax = cx + d.dx * (radius + 9);
          const ay = cy + d.dy * (radius + 9);
          ctx.fillStyle = d.active > 0.08 ? color : "rgba(255,255,255,0.22)";
          ctx.globalAlpha = d.active > 0.08 ? 0.5 + 0.5 * d.active : 0.35;
          ctx.beginPath();
          ctx.arc(ax, ay, 2.2 + d.active * 2.4, 0, Math.PI * 2);
          ctx.fill();
        }

        const stickX = cx + vx * radius * 0.68;
        const stickY = cy - vy * radius * 0.68;
        if (mag > 0.05) {
          ctx.strokeStyle = color;
          ctx.globalAlpha = 0.25 + 0.3 * mag;
          ctx.lineWidth = 1.5;
          ctx.setLineDash([4, 4]);
          ctx.beginPath();
          ctx.moveTo(cx, cy);
          ctx.lineTo(stickX, stickY);
          ctx.stroke();
          ctx.setLineDash([]);
        }

        ctx.globalAlpha = 0.22 + 0.38 * mag;
        ctx.strokeStyle = color;
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.arc(stickX, stickY, 9 + mag * 5, 0, Math.PI * 2);
        ctx.stroke();
      }

      // Live touch brush halo showing exact dynamic thickness under fingertip
      if (f.down) {
        const fx = cx + f.smoothNx * radius;
        const fy = cy - f.smoothNy * radius;
        const brushR = 8 + Math.pow(f.displaySpeed, 1.2) * 20;
        ctx.globalAlpha = 0.55;
        ctx.strokeStyle = color;
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.arc(fx, fy, brushR, 0, Math.PI * 2);
        ctx.stroke();
      } else if (controlModeRef.current === "draw" && trail.length < 3) {
        // Gentle inviting figure-8 ghost before first touch
        const gt = nowMs * 0.0022;
        const gx = cx + Math.sin(gt) * radius * 0.46;
        const gy = cy + Math.sin(gt * 2) * radius * 0.24;
        ctx.globalAlpha = 0.35;
        ctx.strokeStyle = color;
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.arc(gx, gy, 10, 0, Math.PI * 2);
        ctx.stroke();
        ctx.globalAlpha = 0.8;
        ctx.fillStyle = color;
        ctx.beginPath();
        ctx.arc(gx, gy, 3.2, 0, Math.PI * 2);
        ctx.fill();
      }

      ctx.globalAlpha = 1;

      // Pulse feedback shockwave ring inside the orb
      const pulseAge = (nowMs - orbPulseAtRef.current) / 650;
      if (pulseAge >= 0 && pulseAge < 1) {
        const eased = 1 - Math.pow(1 - pulseAge, 3);
        ctx.strokeStyle = "#ffffff";
        ctx.globalAlpha = (1 - pulseAge) * 0.9;
        ctx.lineWidth = 3 * (1 - pulseAge) + 0.5;
        ctx.beginPath();
        ctx.arc(cx, cy, 12 + eased * radius * 0.94, 0, Math.PI * 2);
        ctx.stroke();
      }

      ctx.restore();
    }

    function stepLoop(nowMs: number) {
      if (stopped) return;
      rafId = window.requestAnimationFrame(stepLoop);

      if (document.hidden) {
        lastFrameMs = nowMs;
        return;
      }

      const dt = Math.min(0.05, Math.max(0.001, (nowMs - lastFrameMs) / 1000));
      lastFrameMs = nowMs;

      const brush = brushRef.current;
      if (!brush) return;

      const f = fingerRef.current;

      // Keep orb rock-steady while sculpting; gently revolve in 3D after lifting finger so fresh faces rotate in
      if (!f.down && nowMs - f.liftedAt > 350) {
        f.turntableAngle += dt * 0.36;
      }

      if (f.down) {
        // Decay velocity naturally if finger holds still on the glass
        if (performance.now() - f.lastMovePerfMs > 40) {
          f.speed *= Math.exp(-dt * 10);
        }
        f.displaySpeed += (f.speed - f.displaySpeed) * (1 - Math.exp(-dt * 14));
      } else {
        f.speed *= Math.exp(-dt * 8);
        f.displaySpeed *= Math.exp(-dt * 6);
      }

      liveVectorRef.current.x +=
        (sensorInputRef.current.x - liveVectorRef.current.x) * Math.min(1, dt * 14);
      liveVectorRef.current.y +=
        (sensorInputRef.current.y - liveVectorRef.current.y) * Math.min(1, dt * 14);

      const sampleInterval = 1 / SAMPLE_HZ;
      sampleAccum += dt;
      while (sampleAccum >= sampleInterval) {
        sampleAccum -= sampleInterval;

        if (!f.down && controlModeRef.current === "tilt") {
          const pt = brush.step(
            sensorInputRef.current.x,
            sensorInputRef.current.y,
            sampleInterval,
          );
          pushWirePoint(pt.x, pt.y, pt.z, pt.w, false, true);
        }
      }

      drawPreview(nowMs, dt);
    }

    function scheduleNextFlush() {
      if (stopped) return;
      const baseDelay = senderRef.current?.getBatchMs() ?? 500;
      const delay =
        baseDelay > 500
          ? baseDelay
          : urgentFlushRef.current
            ? 140
            : 220;
      urgentFlushRef.current = false;

      flushTimer = window.setTimeout(async () => {
        if (stopped) return;
        if (!document.hidden && pendingWireRef.current.length >= 4 && senderRef.current) {
          const wire = pendingWireRef.current.splice(0, 400);
          const batchColor = pendingColorRef.current;
          seqRef.current += 1;
          saveSeq(seqRef.current);
          const batch: Batch = {
            u: identityRef.current.u,
            c: batchColor,
            q: seqRef.current,
            p: wire,
            s: "phone",
          };
          await senderRef.current.sendBatch(batch);
        }
        scheduleNextFlush();
      }, delay);
    }

    const onVisibility = () => {
      if (document.visibilityState === "visible") {
        lastFrameMs = performance.now();
        if (wantAwakeRef.current) {
          acquireWakeLock();
        }
      }
    };

    document.addEventListener("visibilitychange", onVisibility);

    rafId = window.requestAnimationFrame(stepLoop);
    scheduleNextFlush();

    return () => {
      stopped = true;
      window.cancelAnimationFrame(rafId);
      if (flushTimer !== null) window.clearTimeout(flushTimer);
      if (watchdogTimer !== null) window.clearTimeout(watchdogTimer);
      window.removeEventListener("deviceorientation", onOrientation, true);
      window.removeEventListener("devicemotion", onMotion, true);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [started, pushWirePoint]);

  // First statements inside tap MUST be synchronous permission requests + wake lock before any await
  function handleStartTap() {
    const oriEvt = window.DeviceOrientationEvent as unknown as PermissionAPI | undefined;
    const motEvt = window.DeviceMotionEvent as unknown as PermissionAPI | undefined;

    const pOri =
      oriEvt && typeof oriEvt.requestPermission === "function"
        ? oriEvt.requestPermission().catch(() => "denied")
        : Promise.resolve("granted");

    const pMot =
      motEvt && typeof motEvt.requestPermission === "function"
        ? motEvt.requestPermission().catch(() => "denied")
        : Promise.resolve("granted");

    acquireWakeLock();

    if (senderRef.current && identityRef.current.u) {
      void senderRef.current.sendJoin(identityRef.current.u, identityRef.current.c);
    }

    Promise.all([pOri, pMot]).then(() => {
      // Default to direct 3D Draw on orb (instant & tactile), with Tilt 1 tap away if sensors available
      setControlMode("draw");
      setStarted(true);
    });
  }

  function handleSelectColor(nextColor: number) {
    if (nextColor === identityRef.current.c) return;
    flushNowIfPending();
    const updated = { ...identityRef.current, c: nextColor };
    identityRef.current = updated;
    pendingColorRef.current = nextColor;
    fingerRef.current.needsBreak = true;
    fingerRef.current.localNeedsBreak = true;
    setIdentity(updated);
    try {
      window.localStorage.setItem(STORAGE_COLOR, String(nextColor));
      navigator.vibrate?.(12);
    } catch {}
  }

  function ingestPointerSample(clientX: number, clientY: number, timeStampMs: number, snap: boolean) {
    const rect = orbWrapRef.current?.getBoundingClientRect();
    const cx = rect ? rect.left + rect.width / 2 : window.innerWidth / 2;
    const cy = rect ? rect.top + rect.height / 2 : window.innerHeight / 2;
    const radius = rect ? rect.width * 0.43 : Math.min(window.innerWidth, window.innerHeight) * 0.36;

    let nx = (clientX - cx) / radius;
    let ny = -(clientY - cy) / radius;
    const dist = Math.hypot(nx, ny);
    if (dist > 0.96) {
      nx = (nx / dist) * 0.96;
      ny = (ny / dist) * 0.96;
    }

    const f = fingerRef.current;
    const perfNow = performance.now();
    const evtTs = timeStampMs > 0 ? timeStampMs : perfNow;

    if (snap) {
      f.nx = nx;
      f.ny = ny;
      f.smoothNx = nx;
      f.smoothNy = ny;
      f.lastRawNx = nx;
      f.lastRawNy = ny;
      f.lastEventTs = evtTs;
      f.lastMovePerfMs = perfNow;
      f.lastWirePerfMs = perfNow;
      f.speed = 0.14;
      const { wx, wy, wz } = projectFingerToWorld(nx, ny, f.speed);
      pushLocalPreviewPoint(wx, wy, wz, 0.14, identityRef.current.c, true);
      f.localNeedsBreak = false;
      pushWirePoint(wx, wy, wz, 0.14, true, false);
      f.needsBreak = false;
      f.lastEmitX = wx;
      f.lastEmitY = wy;
      f.lastEmitZ = wz;
      f.hasLastEmit = true;
      brushRef.current?.setFromPoint(wx, wy, wz);
      return;
    }

    const dtSec = clamp((evtTs - f.lastEventTs) / 1000, 0.004, 0.08);
    const stepDist = Math.hypot(nx - f.lastRawNx, ny - f.lastRawNy);
    // Physical velocity in orb-radii / sec: ~0.4 = slow detail, ~3.0+ = blazing fast swipe
    const velocity = stepDist / dtSec;
    const instSpeed = clamp((velocity - 0.18) / 2.7, 0, 1);

    // Fast attack on flicks, gentle taper on slowdown
    const speedBlend = instSpeed > f.speed ? 0.42 : 0.18;
    f.speed = clamp(f.speed + (instSpeed - f.speed) * speedBlend, 0, 1);

    // Velocity-adaptive smoothing: silky when slow, ultra-snappy zero-lag when fast
    const posBlend = 0.38 + 0.52 * f.speed;
    f.smoothNx += (nx - f.smoothNx) * posBlend;
    f.smoothNy += (ny - f.smoothNy) * posBlend;
    f.nx = nx;
    f.ny = ny;
    f.lastRawNx = nx;
    f.lastRawNy = ny;
    f.lastEventTs = evtTs;
    f.lastMovePerfMs = perfNow;

    // Tactile micro-haptic pulse when hitting peak swipe speed
    if (f.speed > 0.78 && perfNow - f.lastHapticAt > 180) {
      f.lastHapticAt = perfNow;
      try {
        navigator.vibrate?.(8);
      } catch {}
    }

    const { wx, wy, wz } = projectFingerToWorld(f.smoothNx, f.smoothNy, f.speed);
    const w = clamp(0.12 + 0.88 * f.speed, 0.12, 1);

    const lastLocal = localTrailRef.current[localTrailRef.current.length - 1];
    const dLocal = lastLocal
      ? Math.hypot(wx - lastLocal.x, wy - lastLocal.y, wz - lastLocal.z)
      : 1;

    if (f.localNeedsBreak || dLocal > 0.008) {
      pushLocalPreviewPoint(wx, wy, wz, w, identityRef.current.c, f.localNeedsBreak);
      f.localNeedsBreak = false;
      spawnFingerSparks(f.smoothNx, f.smoothNy, f.speed);
    }

    // Stream wire points directly from pointer motion (captures fast flick peaks with zero timer aliasing)
    const movedWire3D = f.hasLastEmit
      ? Math.hypot(wx - f.lastEmitX, wy - f.lastEmitY, wz - f.lastEmitZ)
      : 1;
    const wireElapsedMs = perfNow - f.lastWirePerfMs;
    if (
      f.needsBreak ||
      (movedWire3D > 0.016 && (wireElapsedMs >= 1000 / FINGER_WIRE_HZ || movedWire3D > 0.055))
    ) {
      pushWirePoint(wx, wy, wz, w, f.needsBreak, false);
      f.needsBreak = false;
      f.lastWirePerfMs = perfNow;
      f.lastEmitX = wx;
      f.lastEmitY = wy;
      f.lastEmitZ = wz;
      f.hasLastEmit = true;
      brushRef.current?.setFromPoint(wx, wy, wz);
    }
  }

  function handleRecenter() {
    if (lastBetaRef.current !== null) {
      neutralBetaRef.current = lastBetaRef.current;
    } else {
      neutralBetaRef.current = null;
    }
    sensorInputRef.current.x = 0;
    sensorInputRef.current.y = 0;
    try {
      navigator.vibrate?.(15);
    } catch {}
    setCenteredFeedback(true);
    window.setTimeout(() => setCenteredFeedback(false), 1200);
  }

  function handleOrbPointerDown(e: React.PointerEvent<HTMLDivElement>) {
    if (!started) return;
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // Synthetic events or certain mobile webviews may reject pointer capture
    }
    const f = fingerRef.current;
    f.down = true;
    f.needsBreak = true;
    f.localNeedsBreak = true;
    urgentFlushRef.current = true;
    if (!hasTouchedOrb) setHasTouchedOrb(true);
    ingestPointerSample(e.clientX, e.clientY, e.timeStamp || performance.now(), true);
  }

  function handleOrbPointerMove(e: React.PointerEvent<HTMLDivElement>) {
    if (!started || !fingerRef.current.down) return;
    const nativeEvt = e.nativeEvent as PointerEvent;
    const coalesced =
      typeof nativeEvt.getCoalescedEvents === "function"
        ? nativeEvt.getCoalescedEvents()
        : null;

    if (coalesced && coalesced.length > 0) {
      for (let i = 0; i < coalesced.length; i++) {
        const pt = coalesced[i];
        ingestPointerSample(pt.clientX, pt.clientY, pt.timeStamp || performance.now(), false);
      }
    } else {
      ingestPointerSample(e.clientX, e.clientY, e.timeStamp || performance.now(), false);
    }
  }

  function handleOrbPointerUp() {
    if (!started) return;
    const f = fingerRef.current;
    if (f.down) {
      // Emit the exact final finger tip position before lifting so fast flick tails never clip
      const { wx, wy, wz } = projectFingerToWorld(f.smoothNx, f.smoothNy, f.speed);
      const movedWire3D = f.hasLastEmit
        ? Math.hypot(wx - f.lastEmitX, wy - f.lastEmitY, wz - f.lastEmitZ)
        : 0;
      if (movedWire3D > 0.008) {
        const w = clamp(0.12 + 0.88 * f.speed, 0.12, 1);
        pushWirePoint(wx, wy, wz, w, f.needsBreak, false);
        f.lastEmitX = wx;
        f.lastEmitY = wy;
        f.lastEmitZ = wz;
      }
    }
    f.down = false;
    f.liftedAt = performance.now();
    f.needsBreak = true;
    f.localNeedsBreak = true;
    // Flush finished finger stroke immediately so it lands cleanly on the big screen
    flushNowIfPending();
  }

  const colorHex = PALETTE[identity.c];
  const colorName = PALETTE_NAMES[identity.c];

  return (
    <div
      className="fixed inset-0 h-[100dvh] w-full overflow-hidden select-none touch-none overscroll-none transition-colors duration-300"
      style={{
        backgroundColor: colorHex,
        color: "#05070C",
        WebkitUserSelect: "none",
        WebkitTouchCallout: "none",
        WebkitTapHighlightColor: "transparent",
        paddingTop: "env(safe-area-inset-top)",
        paddingBottom: "env(safe-area-inset-bottom)",
        paddingLeft: "env(safe-area-inset-left)",
        paddingRight: "env(safe-area-inset-right)",
      }}
    >
      {/* Tap pulse ripples */}
      {ripples.map((r) => (
        <span
          key={r.id}
          className="pointer-events-none fixed z-30 h-28 w-28 rounded-full border-4 border-[#05070C]/60 animate-pulse-ring"
          style={{ left: r.x, top: r.y }}
        />
      ))}

      {!started ? (
        <button
          type="button"
          onClick={handleStartTap}
          className="flex h-full w-full cursor-pointer flex-col items-center justify-between px-8 py-12 text-center transition-transform active:scale-[0.99]"
        >
          <div className="text-xs font-semibold uppercase tracking-[0.28em] opacity-75">
            Supaglow
          </div>

          <div className="flex flex-col items-center gap-5">
            <span className="inline-flex h-20 w-20 items-center justify-center rounded-full bg-[#05070C] shadow-2xl">
              <span
                className="h-6 w-6 rounded-full"
                style={{
                  backgroundColor: colorHex,
                  boxShadow: `0 0 28px ${colorHex}`,
                }}
              />
            </span>
            <div className="space-y-2">
              <p className="text-xs font-semibold uppercase tracking-[0.22em] opacity-70">
                You are {colorName}
              </p>
              <h1 className="text-4xl font-semibold tracking-tight sm:text-5xl">
                Draw in 3D light
              </h1>
            </div>
            <div className="flex flex-col gap-1.5 text-sm font-medium opacity-80">
              <p>Move slowly for fine silk · swipe fast for bold neon</p>
              <p>Shake or tap Pulse to flash on the big screen</p>
            </div>
          </div>

          <div className="rounded-full bg-[#05070C] px-9 py-4 text-base font-semibold tracking-wide text-white shadow-xl">
            Join sculpture
          </div>
        </button>
      ) : (
        <div className="flex h-full w-full flex-col items-center justify-between px-5 py-6 text-center">
          {/* Top header: color identity + live status + Draw/Tilt toggle */}
          <header className="flex w-full max-w-sm items-center justify-between gap-3">
            <div className="flex flex-col items-start text-left">
              <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-[0.24em] opacity-75">
                <span className="h-2 w-2 rounded-full bg-[#05070C] animate-pulse" />
                Live · {colorName}
              </div>
              <h1 className="text-xl font-semibold tracking-tight">
                {controlMode === "tilt" ? "Tilt or draw" : "Draw on orb"}
              </h1>
            </div>

            {sensorAvailable && (
              <div className="inline-flex rounded-full bg-[#05070C]/15 p-1 text-xs font-semibold">
                <button
                  type="button"
                  onClick={() => setControlMode("draw")}
                  className={`cursor-pointer rounded-full px-3.5 py-1 transition ${
                    controlMode === "draw"
                      ? "bg-[#05070C] text-white shadow-sm"
                      : "text-[#05070C]/75"
                  }`}
                >
                  Draw
                </button>
                <button
                  type="button"
                  onClick={() => setControlMode("tilt")}
                  className={`cursor-pointer rounded-full px-3.5 py-1 transition ${
                    controlMode === "tilt"
                      ? "bg-[#05070C] text-white shadow-sm"
                      : "text-[#05070C]/75"
                  }`}
                >
                  Tilt
                </button>
              </div>
            )}
          </header>

          {/* Center tactile 3D orb: zero-lag finger sculpting + velocity-reactive glowing ribbons + sparks */}
          <div className="flex flex-col items-center gap-3.5">
            <div
              ref={orbWrapRef}
              onPointerDown={handleOrbPointerDown}
              onPointerMove={handleOrbPointerMove}
              onPointerUp={handleOrbPointerUp}
              onPointerCancel={handleOrbPointerUp}
              className="relative h-76 w-76 cursor-crosshair rounded-full bg-[#05070C] p-2.5 shadow-[0_24px_60px_rgba(5,7,12,0.48)] ring-2 ring-[#05070C]/20 sm:h-84 sm:w-84"
            >
              <canvas
                ref={previewCanvasRef}
                className="block h-full w-full rounded-full"
              />
            </div>

            <p className="max-w-xs text-xs font-medium opacity-75">
              {controlMode === "tilt"
                ? "Tilt faster for thicker ribbons — or sketch on the orb"
                : hasTouchedOrb
                  ? "Slow = fine silk · fast swipe = thick bold neon"
                  : "Sketch on the orb — faster swipes paint thicker light"}
            </p>
          </div>

          {/* Bottom controls: live 8-colour palette bar + Pulse light / Re-center */}
          <div className="flex w-full max-w-sm flex-col items-center gap-3 pb-1">
            {/* Live colour switcher */}
            <div
              className="inline-flex items-center gap-2 rounded-full bg-[#05070C]/85 px-3.5 py-2 shadow-lg backdrop-blur-md"
              role="radiogroup"
              aria-label="Choose ribbon colour"
            >
              {PALETTE.map((hex, idx) => {
                const active = idx === identity.c;
                return (
                  <button
                    key={hex}
                    type="button"
                    aria-label={PALETTE_NAMES[idx]}
                    aria-checked={active}
                    role="radio"
                    onClick={() => handleSelectColor(idx)}
                    className={`h-6 w-6 cursor-pointer rounded-full transition-transform ${
                      active
                        ? "scale-115 ring-2 ring-white ring-offset-2 ring-offset-[#05070C]"
                        : "opacity-75 hover:scale-105 hover:opacity-100"
                    }`}
                    style={{
                      backgroundColor: hex,
                      boxShadow: active ? `0 0 12px ${hex}` : "none",
                    }}
                  />
                );
              })}
            </div>

            {/* Action dock */}
            <div className="flex w-full items-center justify-center gap-2.5">
              {controlMode === "tilt" && sensorAvailable && (
                <button
                  type="button"
                  onClick={handleRecenter}
                  className="inline-flex h-12 cursor-pointer items-center justify-center rounded-full border-2 border-[#05070C]/25 bg-[#05070C]/10 px-5 text-sm font-semibold tracking-wide text-[#05070C] transition active:scale-95"
                >
                  {centeredFeedback ? "Centered ✓" : "Re-center"}
                </button>
              )}

              <button
                type="button"
                onClick={(e) => triggerPing(e.clientX, e.clientY)}
                className="inline-flex h-12 flex-1 cursor-pointer items-center justify-center gap-2.5 rounded-full bg-[#05070C] px-7 text-sm font-semibold tracking-wide text-white shadow-xl transition active:scale-95"
              >
                <span
                  className="h-2.5 w-2.5 rounded-full"
                  style={{
                    backgroundColor: colorHex,
                    boxShadow: `0 0 12px ${colorHex}`,
                  }}
                />
                Pulse light
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
