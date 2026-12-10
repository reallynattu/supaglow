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
  const [inputMode, setInputMode] = useState<"tilt" | "drag">("tilt");
  const [ripples, setRipples] = useState<Ripple[]>([]);

  const previewCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const brushRef = useRef<Brush | null>(null);
  const senderRef = useRef<StrokeSender | null>(null);
  const wakeLockRef = useRef<WakeLockSentinel | null>(null);
  const wantAwakeRef = useRef(false);

  const startedRef = useRef(false);
  const identityRef = useRef<Identity>({ u: "", c: 0 });
  const seqRef = useRef(0);

  // Sensor & touch state (mutated at 60Hz without React re-renders)
  const sensorInputRef = useRef({ x: 0, y: 0 });
  const touchInputRef = useRef({ x: 0, y: 0, activeUntil: 0, dragging: false });
  const gotSensorRef = useRef(false);
  const neutralBetaRef = useRef<number | null>(null);
  const calibSamplesRef = useRef<number[]>([]);
  const calibStartRef = useRef<number>(0);

  // Sampling & local trail buffer
  const pendingWireRef = useRef<number[]>([]);
  const localTrailRef = useRef<LocalPoint[]>([]);
  const pointerDownInfoRef = useRef<{ x: number; y: number; t: number } | null>(null);
  const rippleSeqRef = useRef(0);

  // Initialize user id, color, seq, and harden mobile viewport gestures
  useEffect(() => {
    let active = true;
    const id = loadIdentity();
    identityRef.current = id;
    seqRef.current = loadNextSeq();
    brushRef.current = createBrush(id.u);
    senderRef.current = createStrokeSender();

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

  // Handle orientation listener, visibility pause/resume, sampling loop, 2D trail, and batched flush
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

      const now = performance.now();
      if (!gotSensorRef.current) {
        gotSensorRef.current = true;
        calibStartRef.current = now;
        calibSamplesRef.current = [e.beta];
        setInputMode("tilt");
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

    // 1.2 s sensor watchdog -> show "Drag to steer" if no sensor events arrive
    watchdogTimer = window.setTimeout(() => {
      if (!gotSensorRef.current) {
        setInputMode("drag");
      }
    }, 1200);

    let lastFrameMs = performance.now();
    let sampleAccum = 0;
    const sampleInterval = 1 / SAMPLE_HZ;

    function drawPreview() {
      const canvas = previewCanvasRef.current;
      if (!canvas) return;
      const ctx = canvas.getContext("2d");
      if (!ctx) return;

      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const cssW = canvas.clientWidth || 240;
      const cssH = canvas.clientHeight || 240;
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
      const radius = Math.min(cssW, cssH) * 0.42;
      const color = PALETTE[identityRef.current.c];

      // Subtle sphere guide ring
      ctx.strokeStyle = "rgba(255,255,255,0.1)";
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.arc(cx, cy, radius, 0, Math.PI * 2);
      ctx.stroke();

      const trail = localTrailRef.current;
      if (trail.length >= 2) {
        ctx.lineCap = "round";
        ctx.lineJoin = "round";

        for (let i = 1; i < trail.length; i++) {
          const prev = trail[i - 1];
          const curr = trail[i];
          const t = i / (trail.length - 1);

          // Perspective-hinted 2D projection of the 3D shell
          const pScale = 1 / (1.85 - prev.z * 0.45);
          const cScale = 1 / (1.85 - curr.z * 0.45);
          const x0 = cx + prev.x * radius * 1.45 * pScale;
          const y0 = cy - prev.y * radius * 1.45 * pScale;
          const x1 = cx + curr.x * radius * 1.45 * cScale;
          const y1 = cy - curr.y * radius * 1.45 * cScale;

          ctx.strokeStyle = color;
          ctx.globalAlpha = 0.08 + 0.92 * t * t;
          ctx.lineWidth = 1.2 + t * 4.2;
          ctx.beginPath();
          ctx.moveTo(x0, y0);
          ctx.lineTo(x1, y1);
          ctx.stroke();
        }

        // Bright incandescent head
        const head = trail[trail.length - 1];
        const hScale = 1 / (1.85 - head.z * 0.45);
        const hx = cx + head.x * radius * 1.45 * hScale;
        const hy = cy - head.y * radius * 1.45 * hScale;

        ctx.globalAlpha = 0.35;
        ctx.fillStyle = color;
        ctx.beginPath();
        ctx.arc(hx, hy, 11, 0, Math.PI * 2);
        ctx.fill();

        ctx.globalAlpha = 1;
        ctx.fillStyle = "#ffffff";
        ctx.beginPath();
        ctx.arc(hx, hy, 4, 0, Math.PI * 2);
        ctx.fill();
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

      // Touch-drag steering always runs alongside tilt and takes priority while dragging / briefly after
      const useTouch =
        touchInputRef.current.dragging || nowMs < touchInputRef.current.activeUntil;
      const xIn = useTouch ? touchInputRef.current.x : sensorInputRef.current.x;
      const yIn = useTouch ? touchInputRef.current.y : sensorInputRef.current.y;

      sampleAccum += dt;
      while (sampleAccum >= sampleInterval) {
        sampleAccum -= sampleInterval;
        const qPt = brush.stepQuantized(xIn, yIn, sampleInterval);
        pendingWireRef.current.push(qPt[0], qPt[1], qPt[2], qPt[3]);
        if (pendingWireRef.current.length > 400) {
          pendingWireRef.current.splice(0, pendingWireRef.current.length - 400);
        }

        localTrailRef.current.push({
          x: qPt[0] / Q,
          y: qPt[1] / Q,
          z: qPt[2] / Q,
        });
        if (localTrailRef.current.length > 100) {
          localTrailRef.current.shift();
        }
      }

      drawPreview();
    }

    function scheduleNextFlush() {
      if (stopped) return;
      const delay = senderRef.current?.getBatchMs() ?? 500;
      flushTimer = window.setTimeout(async () => {
        if (stopped) return;
        if (!document.hidden && pendingWireRef.current.length >= 4 && senderRef.current) {
          const wire = pendingWireRef.current.splice(0, 400);
          seqRef.current += 1;
          saveSeq(seqRef.current);
          const batch: Batch = {
            u: identityRef.current.u,
            c: identityRef.current.c,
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

    Promise.all([pOri, pMot]).then(([oriResult]) => {
      if (oriResult !== "granted") {
        setInputMode("drag");
      }
      setStarted(true);
    });
  }

  function updateTouchFromPointer(clientX: number, clientY: number) {
    const w = window.innerWidth || 1;
    const h = window.innerHeight || 1;
    const half = Math.min(w, h) * 0.42;
    touchInputRef.current.x = clamp((clientX - w / 2) / half, -1, 1);
    touchInputRef.current.y = clamp(-(clientY - h / 2) / half, -1, 1);
    touchInputRef.current.activeUntil = performance.now() + 1200;
  }

  function triggerPing(clientX: number, clientY: number) {
    if (!startedRef.current || !senderRef.current || !identityRef.current.u) return;
    void senderRef.current.sendPing(identityRef.current.u);
    try {
      navigator.vibrate?.(30);
    } catch {}
    const id = ++rippleSeqRef.current;
    setRipples((prev) => [...prev.slice(-3), { id, x: clientX, y: clientY }]);
    window.setTimeout(() => {
      setRipples((prev) => prev.filter((r) => r.id !== id));
    }, 750);
  }

  function handlePointerDown(e: React.PointerEvent<HTMLDivElement>) {
    if (!started) return;
    touchInputRef.current.dragging = true;
    pointerDownInfoRef.current = { x: e.clientX, y: e.clientY, t: performance.now() };
    updateTouchFromPointer(e.clientX, e.clientY);
  }

  function handlePointerMove(e: React.PointerEvent<HTMLDivElement>) {
    if (!started || !touchInputRef.current.dragging) return;
    updateTouchFromPointer(e.clientX, e.clientY);
  }

  function handlePointerUp(e: React.PointerEvent<HTMLDivElement>) {
    if (!started) return;
    touchInputRef.current.dragging = false;
    touchInputRef.current.activeUntil = performance.now() + 900;

    const down = pointerDownInfoRef.current;
    pointerDownInfoRef.current = null;
    if (down) {
      const dist = Math.hypot(e.clientX - down.x, e.clientY - down.y);
      const elapsed = performance.now() - down.t;
      if (dist < 16 && elapsed < 350) {
        triggerPing(e.clientX, e.clientY);
      }
    }
  }

  const colorHex = PALETTE[identity.c];
  const colorName = PALETTE_NAMES[identity.c];

  return (
    <div
      className="fixed inset-0 h-[100dvh] w-full overflow-hidden select-none touch-none overscroll-none"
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
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerCancel={() => {
        touchInputRef.current.dragging = false;
      }}
    >
      {/* Tap pulse ripples */}
      {ripples.map((r) => (
        <span
          key={r.id}
          className="pointer-events-none fixed h-28 w-28 rounded-full border-4 border-[#05070C]/60 animate-pulse-ring"
          style={{ left: r.x, top: r.y }}
        />
      ))}

      {!started ? (
        <button
          type="button"
          onClick={handleStartTap}
          className="flex h-full w-full flex-col items-center justify-between px-8 py-14 text-center active:scale-[0.99] transition-transform"
        >
          <div className="text-xs font-semibold uppercase tracking-[0.28em] opacity-75">
            Supaglow
          </div>

          <div className="flex flex-col items-center gap-5">
            <span className="inline-flex h-16 w-16 items-center justify-center rounded-full bg-[#05070C] text-white shadow-2xl">
              <span
                className="h-5 w-5 rounded-full"
                style={{
                  backgroundColor: colorHex,
                  boxShadow: `0 0 24px ${colorHex}`,
                }}
              />
            </span>
            <h1 className="text-4xl font-semibold tracking-tight sm:text-5xl">
              Start drawing
            </h1>
            <p className="max-w-xs text-base font-medium opacity-80">
              You are {colorName}. Tap anywhere to enable motion and join the room.
            </p>
          </div>

          <div className="rounded-full bg-[#05070C] px-8 py-4 text-base font-semibold tracking-wide text-white shadow-xl">
            Start drawing
          </div>
        </button>
      ) : (
        <div className="flex h-full w-full flex-col items-center justify-between px-6 py-10 text-center">
          <div className="flex flex-col items-center gap-2">
            <span className="text-[11px] font-semibold uppercase tracking-[0.28em] opacity-70">
              Supaglow
            </span>
            <h1 className="text-2xl font-semibold tracking-tight sm:text-3xl">
              {inputMode === "tilt" ? "Tilt to steer." : "Drag to steer."} You are{" "}
              {colorName}.
            </h1>
          </div>

          {/* Local instant 2D preview of user's last 100 points */}
          <div className="relative flex items-center justify-center">
            <div className="h-64 w-64 rounded-full bg-[#05070C] p-3 shadow-2xl ring-2 ring-[#05070C]/20 sm:h-72 sm:w-72">
              <canvas
                ref={previewCanvasRef}
                className="h-full w-full rounded-full block"
              />
            </div>
          </div>

          <div className="flex flex-col items-center gap-1.5">
            <p className="text-sm font-medium opacity-80">
              Tap anywhere to pulse your light on screen
            </p>
            <p className="text-xs font-medium opacity-60">
              {inputMode === "tilt"
                ? "Drag also steers · Keep screen on"
                : "Slide your finger to steer your ribbon"}
            </p>
          </div>
        </div>
      )}
    </div>
  );
}
