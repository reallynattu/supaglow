"use client";

import { useEffect, useRef, useState } from "react";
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
  w: number;
  c: number;
  breakBefore?: boolean;
};

type Ripple = {
  id: number;
  x: number;
  y: number;
};

const STORAGE_UID = "supaglow_u";
const STORAGE_COLOR = "supaglow_c";
const STORAGE_SEQ = "supaglow_q";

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

export default function DrawPage() {
  const [identity, setIdentity] = useState<Identity>({ u: "", c: 0 });
  const [started, setStarted] = useState(false);
  const [controlMode, setControlMode] = useState<"draw" | "tilt">("tilt");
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
  const controlModeRef = useRef<"draw" | "tilt">("tilt");
  const identityRef = useRef<Identity>({ u: "", c: 0 });
  const seqRef = useRef(0);

  // Tilt sensor state
  const sensorInputRef = useRef({ x: 0, y: 0 });
  const liveVectorRef = useRef({ x: 0, y: 0 });
  const gotSensorRef = useRef(false);
  const lastBetaRef = useRef<number | null>(null);
  const neutralBetaRef = useRef<number | null>(null);
  const calibSamplesRef = useRef<number[]>([]);
  const calibStartRef = useRef<number>(0);

  // Direct 3D finger sculpting state (inside orb)
  const fingerRef = useRef({
    down: false,
    nx: 0,
    ny: 0,
    smoothNx: 0,
    smoothNy: 0,
    prevNx: 0,
    prevNy: 0,
    speed: 0,
    needsBreak: true,
    localNeedsBreak: true,
    turntableAngle: 0,
    lastEmitX: 0,
    lastEmitY: 0,
    lastEmitZ: 0,
    hasLastEmit: false,
  });

  const orbPulseAtRef = useRef<number>(0);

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

  function flushNowIfPending() {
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
  }

  // Handle orientation listener, visibility pause/resume, sampling loop, live 3D orb preview, and batched flush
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

    window.addEventListener("deviceorientation", onOrientation, true);

    // 1.2 s sensor watchdog -> automatically switch to direct Draw mode if no motion sensors arrive
    watchdogTimer = window.setTimeout(() => {
      if (!gotSensorRef.current) {
        setSensorAvailable(false);
        setControlMode("draw");
      }
    }, 1200);

    let lastFrameMs = performance.now();
    let sampleAccum = 0;
    const sampleInterval = 1 / SAMPLE_HZ;

    function pushLocalPreviewPoint(
      x: number,
      y: number,
      z: number,
      w: number,
      c: number,
      breakBefore: boolean,
    ) {
      localTrailRef.current.push({
        x,
        y,
        z,
        w: breakBefore ? 0.45 : w,
        c,
        breakBefore,
      });
      if (localTrailRef.current.length > 420) {
        localTrailRef.current.shift();
      }
    }

    function pushWirePoint(
      x: number,
      y: number,
      z: number,
      w: number,
      breakBefore: boolean,
      addLocal = true,
    ) {
      const c = identityRef.current.c;
      // If user just changed color, flush previous color batch before switching pendingColorRef
      if (pendingWireRef.current.length >= 4 && pendingColorRef.current !== c) {
        flushNowIfPending();
      }
      pendingColorRef.current = c;

      const qx = clamp(Math.round(x * Q), -Q, Q);
      const qy = clamp(Math.round(y * Q), -Q, Q);
      const qz = clamp(Math.round(z * Q), -Q, Q);
      // w = 0 encodes an explicit pen-up/pen-down segment break for clean multi-stroke drawing
      const qw = breakBefore ? 0 : clamp(Math.round(w * Q), 160, Q);

      pendingWireRef.current.push(qx, qy, qz, qw);
      if (pendingWireRef.current.length > 400) {
        pendingWireRef.current.splice(0, pendingWireRef.current.length - 400);
      }

      if (addLocal) {
        pushLocalPreviewPoint(qx / Q, qy / Q, qz / Q, qw / Q, c, breakBefore);
      }
    }

    function drawPreview(nowMs: number) {
      const canvas = previewCanvasRef.current;
      if (!canvas) return;
      const ctx = canvas.getContext("2d");
      if (!ctx) return;

      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const cssW = canvas.clientWidth || 280;
      const cssH = canvas.clientHeight || 280;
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

      // Subtle 3D globe latitude / longitude guides
      ctx.strokeStyle = "rgba(255,255,255,0.08)";
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.arc(cx, cy, radius, 0, Math.PI * 2);
      ctx.stroke();

      ctx.beginPath();
      ctx.ellipse(cx, cy, radius, radius * 0.32, 0, 0, Math.PI * 2);
      ctx.stroke();

      ctx.beginPath();
      ctx.ellipse(cx, cy, radius * 0.32, radius, 0, 0, Math.PI * 2);
      ctx.stroke();

      // Inverse of turntable rotation (+turntableAngle): keeps strokes locked directly under your finger
      const cosA = Math.cos(f.turntableAngle);
      const sinA = Math.sin(f.turntableAngle);

      // Render multi-color 3D-projected trails with smooth quadratic splines and calligraphic width
      const trail = localTrailRef.current;
      if (trail.length >= 2) {
        ctx.lineCap = "round";
        ctx.lineJoin = "round";

        // Project every trail point into the orb's 2D view space
        const projX = new Float32Array(trail.length);
        const projY = new Float32Array(trail.length);
        const projZ = new Float32Array(trail.length);
        for (let i = 0; i < trail.length; i++) {
          const pt = trail[i];
          const vx3 = pt.x * cosA - pt.z * sinA;
          const vz3 = pt.x * sinA + pt.z * cosA;
          const scale = 1 / (1.88 - vz3 * 0.48);
          projX[i] = cx + vx3 * radius * 1.48 * scale;
          projY[i] = cy - pt.y * radius * 1.48 * scale;
          projZ[i] = vz3;
        }

        for (let i = 1; i < trail.length; i++) {
          const prev = trail[i - 1];
          const curr = trail[i];
          if (curr.breakBefore || prev.c !== curr.c) continue;

          const t = i / (trail.length - 1);
          const depthAlpha = clamp(0.32 + (projZ[i] + 1) * 0.4, 0.16, 1);

          // Midpoint quadratic Bezier between adjacent segments eliminates polygon kinks
          const hasPrev = i >= 2 && !prev.breakBefore && trail[i - 2].c === curr.c;
          const hasNext = i + 1 < trail.length && !trail[i + 1].breakBefore && trail[i + 1].c === curr.c;
          const startX = hasPrev ? (projX[i - 2] + projX[i - 1]) * 0.5 : projX[i - 1];
          const startY = hasPrev ? (projY[i - 2] + projY[i - 1]) * 0.5 : projY[i - 1];
          const endX = hasNext ? (projX[i - 1] + projX[i]) * 0.5 : projX[i];
          const endY = hasNext ? (projY[i - 1] + projY[i]) * 0.5 : projY[i];

          ctx.strokeStyle = PALETTE[curr.c];
          ctx.globalAlpha = (0.08 + 0.92 * t * t) * depthAlpha;
          ctx.lineWidth = (1.3 + curr.w * 4.6) * (0.45 + 0.55 * t);
          ctx.beginPath();
          ctx.moveTo(startX, startY);
          ctx.quadraticCurveTo(projX[i - 1], projY[i - 1], endX, endY);
          ctx.stroke();
        }

        // Bright incandescent comet head at latest point
        const lastIdx = trail.length - 1;
        const head = trail[lastIdx];
        const hx = projX[lastIdx];
        const hy = projY[lastIdx];
        const headColor = PALETTE[head.c];

        ctx.globalAlpha = 0.38;
        ctx.fillStyle = headColor;
        ctx.beginPath();
        ctx.arc(hx, hy, 12, 0, Math.PI * 2);
        ctx.fill();

        ctx.globalAlpha = 1;
        ctx.fillStyle = "#ffffff";
        ctx.beginPath();
        ctx.arc(hx, hy, 4.2, 0, Math.PI * 2);
        ctx.fill();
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
        ctx.arc(stickX, stickY, 9 + mag * 4, 0, Math.PI * 2);
        ctx.stroke();
      }

      // Live finger halo when sculpting directly inside the orb
      if (f.down) {
        const fx = cx + f.smoothNx * radius;
        const fy = cy - f.smoothNy * radius;
        ctx.globalAlpha = 0.45;
        ctx.strokeStyle = color;
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.arc(fx, fy, 16 + f.speed * 8, 0, Math.PI * 2);
        ctx.stroke();
      } else if (controlModeRef.current === "draw" && trail.length < 3) {
        // Gentle inviting figure-8 ghost preview before the first touch in Draw mode
        const gt = nowMs * 0.0022;
        const gx = cx + Math.sin(gt) * radius * 0.46;
        const gy = cy + Math.sin(gt * 2) * radius * 0.24;
        ctx.globalAlpha = 0.35;
        ctx.strokeStyle = color;
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.arc(gx, gy, 10, 0, Math.PI * 2);
        ctx.stroke();
        ctx.globalAlpha = 0.75;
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
        ctx.globalAlpha = (1 - pulseAge) * 0.85;
        ctx.lineWidth = 2.5 * (1 - pulseAge) + 0.5;
        ctx.beginPath();
        ctx.arc(cx, cy, 12 + eased * radius * 0.92, 0, Math.PI * 2);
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
      // Gentle turntable rotation wraps 2D finger gestures organically around the 3D sphere
      f.turntableAngle += dt * 0.24;

      if (f.down) {
        // Smooth finger tracking eliminates touch jitter while staying ultra responsive
        const follow = 1 - Math.exp(-dt * 26);
        f.smoothNx += (f.nx - f.smoothNx) * follow;
        f.smoothNy += (f.ny - f.smoothNy) * follow;

        const moveDist = Math.hypot(f.smoothNx - f.prevNx, f.smoothNy - f.prevNy);
        const instSpeed = clamp(moveDist / Math.max(dt, 0.008) / 2.2, 0, 1);
        f.speed += (instSpeed - f.speed) * (1 - Math.exp(-dt * 12));
        f.prevNx = f.smoothNx;
        f.prevNy = f.smoothNy;

        // Capture silky 60 Hz preview points directly under your fingertip
        const rShell = brush.getRadius(f.speed * 0.08);
        const lx = f.smoothNx * rShell;
        const ly = f.smoothNy * rShell;
        const lz = Math.sqrt(Math.max(0.02, rShell * rShell - lx * lx - ly * ly));
        const cosA = Math.cos(f.turntableAngle);
        const sinA = Math.sin(f.turntableAngle);
        const wx = lx * cosA + lz * sinA;
        const wy = ly;
        const wz = -lx * sinA + lz * cosA;
        const w = clamp(0.26 + 0.74 * f.speed, 0.24, 1);

        const lastLocal = localTrailRef.current[localTrailRef.current.length - 1];
        const distLocal = lastLocal
          ? Math.hypot(wx - lastLocal.x, wy - lastLocal.y, wz - lastLocal.z)
          : 1;
        if (f.localNeedsBreak || distLocal > 0.01) {
          pushLocalPreviewPoint(wx, wy, wz, w, identityRef.current.c, f.localNeedsBreak);
          f.localNeedsBreak = false;
        }
      }

      liveVectorRef.current.x +=
        (sensorInputRef.current.x - liveVectorRef.current.x) * Math.min(1, dt * 14);
      liveVectorRef.current.y +=
        (sensorInputRef.current.y - liveVectorRef.current.y) * Math.min(1, dt * 14);

      sampleAccum += dt;
      while (sampleAccum >= sampleInterval) {
        sampleAccum -= sampleInterval;

        if (f.down) {
          // Direct 3D spherical-hemisphere sculpting from finger coordinates
          const rShell = brush.getRadius(f.speed * 0.08);
          const lx = f.smoothNx * rShell;
          const ly = f.smoothNy * rShell;
          const lzSq = Math.max(0.02, rShell * rShell - lx * lx - ly * ly);
          const lz = Math.sqrt(lzSq);

          const cosA = Math.cos(f.turntableAngle);
          const sinA = Math.sin(f.turntableAngle);
          const wx = lx * cosA + lz * sinA;
          const wy = ly;
          const wz = -lx * sinA + lz * cosA;

          const moved3D = f.hasLastEmit
            ? Math.hypot(wx - f.lastEmitX, wy - f.lastEmitY, wz - f.lastEmitZ)
            : 1;

          // Emit to wire at 15 Hz whenever finger moved enough to carve a curve
          if (f.needsBreak || moved3D > 0.012) {
            const w = clamp(0.26 + 0.74 * f.speed, 0.24, 1);
            pushWirePoint(wx, wy, wz, w, f.needsBreak, false);
            f.needsBreak = false;
            f.lastEmitX = wx;
            f.lastEmitY = wy;
            f.lastEmitZ = wz;
            f.hasLastEmit = true;
            brush.setFromPoint(wx, wy, wz);
          }
        } else if (controlModeRef.current === "tilt") {
          // Smooth 3D spherical-momentum wand when in Tilt mode
          const pt = brush.step(
            sensorInputRef.current.x,
            sensorInputRef.current.y,
            sampleInterval,
          );
          pushWirePoint(pt.x, pt.y, pt.z, pt.w, false, true);
        }
        // In Draw mode when finger is lifted: stay cleanly paused so strokes stay crisp!
      }

      drawPreview(nowMs);
    }

    function scheduleNextFlush() {
      if (stopped) return;
      const baseDelay = senderRef.current?.getBatchMs() ?? 500;
      // Snappier initial flush on fresh strokes, while respecting 429 backoff whenever rate-limited
      const delay =
        baseDelay > 500
          ? baseDelay
          : urgentFlushRef.current
            ? 180
            : 320;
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
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [started]);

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

    Promise.all([pOri, pMot]).then(([oriResult]) => {
      if (oriResult !== "granted") {
        setControlMode("draw");
      }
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

  function updateFingerFromPointer(clientX: number, clientY: number, snap = false) {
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
    f.nx = nx;
    f.ny = ny;
    if (snap) {
      f.smoothNx = nx;
      f.smoothNy = ny;
      f.prevNx = nx;
      f.prevNy = ny;
      f.speed = 0.25;
    }
  }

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
    updateFingerFromPointer(e.clientX, e.clientY, true);
  }

  function handleOrbPointerMove(e: React.PointerEvent<HTMLDivElement>) {
    if (!started || !fingerRef.current.down) return;
    updateFingerFromPointer(e.clientX, e.clientY, false);
  }

  function handleOrbPointerUp() {
    if (!started) return;
    const f = fingerRef.current;
    f.down = false;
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
              <p>Sketch inside the orb or tilt your phone to sculpt ribbons</p>
              <p>Tap Pulse anytime to flash your trail on the big screen</p>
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

          {/* Center tactile 3D orb: direct 3D finger sculpting + multi-color trail preview */}
          <div className="flex flex-col items-center gap-3.5">
            <div
              ref={orbWrapRef}
              onPointerDown={handleOrbPointerDown}
              onPointerMove={handleOrbPointerMove}
              onPointerUp={handleOrbPointerUp}
              onPointerCancel={handleOrbPointerUp}
              className="relative h-72 w-72 cursor-crosshair rounded-full bg-[#05070C] p-2.5 shadow-[0_24px_60px_rgba(5,7,12,0.45)] ring-2 ring-[#05070C]/20 sm:h-80 sm:w-80"
            >
              <canvas
                ref={previewCanvasRef}
                className="block h-full w-full rounded-full"
              />
            </div>

            <p className="max-w-xs text-xs font-medium opacity-75">
              {controlMode === "tilt"
                ? "Tilt your phone to glide — or sketch right inside the orb"
                : hasTouchedOrb
                  ? "Lift and touch anywhere on the orb for a new ribbon"
                  : "Sketch curves, loops, or spirals inside the orb"}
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
