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
  const [controlMode, setControlMode] = useState<"tilt" | "drag">("tilt");
  const [sensorAvailable, setSensorAvailable] = useState(false);
  const [centeredFeedback, setCenteredFeedback] = useState(false);
  const [ripples, setRipples] = useState<Ripple[]>([]);

  const previewCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const orbWrapRef = useRef<HTMLDivElement | null>(null);
  const brushRef = useRef<Brush | null>(null);
  const senderRef = useRef<StrokeSender | null>(null);
  const wakeLockRef = useRef<WakeLockSentinel | null>(null);
  const wantAwakeRef = useRef(false);

  const startedRef = useRef(false);
  const controlModeRef = useRef<"tilt" | "drag">("tilt");
  const identityRef = useRef<Identity>({ u: "", c: 0 });
  const seqRef = useRef(0);

  // Sensor & touch steering state (mutated at 60Hz without React re-renders)
  const sensorInputRef = useRef({ x: 0, y: 0 });
  const touchInputRef = useRef({ x: 0, y: 0, activeUntil: 0, dragging: false });
  const liveVectorRef = useRef({ x: 0, y: 0 });
  const gotSensorRef = useRef(false);
  const lastBetaRef = useRef<number | null>(null);
  const neutralBetaRef = useRef<number | null>(null);
  const calibSamplesRef = useRef<number[]>([]);
  const calibStartRef = useRef<number>(0);
  const orbPulseAtRef = useRef<number>(0);

  // Sampling & local trail buffer
  const pendingWireRef = useRef<number[]>([]);
  const localTrailRef = useRef<LocalPoint[]>([]);
  const rippleSeqRef = useRef(0);

  useEffect(() => {
    controlModeRef.current = controlMode;
  }, [controlMode]);

  // Initialize user id, color, seq, signal QR auto-dismiss immediately on scan, and harden mobile gestures
  useEffect(() => {
    let active = true;
    const id = loadIdentity();
    identityRef.current = id;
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
        setControlMode("tilt");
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

    // 1.2 s sensor watchdog -> automatically switch to Drag mode if no motion sensor events arrive
    watchdogTimer = window.setTimeout(() => {
      if (!gotSensorRef.current) {
        setSensorAvailable(false);
        setControlMode("drag");
      }
    }, 1200);

    let lastFrameMs = performance.now();
    let sampleAccum = 0;
    const sampleInterval = 1 / SAMPLE_HZ;

    function drawPreview(nowMs: number) {
      const canvas = previewCanvasRef.current;
      if (!canvas) return;
      const ctx = canvas.getContext("2d");
      if (!ctx) return;

      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const cssW = canvas.clientWidth || 260;
      const cssH = canvas.clientHeight || 260;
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
      const vx = liveVectorRef.current.x;
      const vy = liveVectorRef.current.y;
      const mag = Math.min(1, Math.hypot(vx, vy));

      // Subtle 3D globe latitude / longitude wireframe so the orb reads as a 3D sculpture
      ctx.strokeStyle = "rgba(255,255,255,0.08)";
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.arc(cx, cy, radius, 0, Math.PI * 2);
      ctx.stroke();

      ctx.beginPath();
      ctx.ellipse(cx, cy, radius, radius * 0.34, 0, 0, Math.PI * 2);
      ctx.stroke();

      ctx.beginPath();
      ctx.ellipse(cx, cy, radius * 0.34, radius, 0, 0, Math.PI * 2);
      ctx.stroke();

      // Dynamic edge chevrons lighting up in the active steering direction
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
        ctx.globalAlpha = d.active > 0.08 ? 0.45 + 0.55 * d.active : 0.35;
        ctx.beginPath();
        ctx.arc(ax, ay, 2.2 + d.active * 2.2, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.globalAlpha = 1;

      // Live steering vector tether + bubble (shows exactly where tilt/finger is steering)
      const stickX = cx + vx * radius * 0.72;
      const stickY = cy - vy * radius * 0.72;

      if (mag > 0.04) {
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

      ctx.globalAlpha = 0.2 + 0.35 * mag;
      ctx.strokeStyle = color;
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.arc(stickX, stickY, 10 + mag * 4, 0, Math.PI * 2);
      ctx.stroke();

      ctx.globalAlpha = 0.7;
      ctx.fillStyle = color;
      ctx.beginPath();
      ctx.arc(stickX, stickY, 3, 0, Math.PI * 2);
      ctx.fill();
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
        ctx.globalAlpha = 1;
      }

      // 3D-projected glowing trail of the user's last 100 points
      const trail = localTrailRef.current;
      if (trail.length >= 2) {
        ctx.lineCap = "round";
        ctx.lineJoin = "round";

        for (let i = 1; i < trail.length; i++) {
          const prev = trail[i - 1];
          const curr = trail[i];
          const t = i / (trail.length - 1);

          const pScale = 1 / (1.85 - prev.z * 0.45);
          const cScale = 1 / (1.85 - curr.z * 0.45);
          const x0 = cx + prev.x * radius * 1.45 * pScale;
          const y0 = cy - prev.y * radius * 1.45 * pScale;
          const x1 = cx + curr.x * radius * 1.45 * cScale;
          const y1 = cy - curr.y * radius * 1.45 * cScale;

          ctx.strokeStyle = color;
          ctx.globalAlpha = 0.08 + 0.92 * t * t;
          ctx.lineWidth = 1.4 + t * 4.4;
          ctx.beginPath();
          ctx.moveTo(x0, y0);
          ctx.lineTo(x1, y1);
          ctx.stroke();
        }

        // Bright incandescent ribbon head
        const head = trail[trail.length - 1];
        const hScale = 1 / (1.85 - head.z * 0.45);
        const hx = cx + head.x * radius * 1.45 * hScale;
        const hy = cy - head.y * radius * 1.45 * hScale;

        ctx.globalAlpha = 0.35;
        ctx.fillStyle = color;
        ctx.beginPath();
        ctx.arc(hx, hy, 12, 0, Math.PI * 2);
        ctx.fill();

        ctx.globalAlpha = 1;
        ctx.fillStyle = "#ffffff";
        ctx.beginPath();
        ctx.arc(hx, hy, 4.2, 0, Math.PI * 2);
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

      // Touch drag always steers when active, or when user explicitly chose Drag mode
      const useTouch =
        controlModeRef.current === "drag" ||
        touchInputRef.current.dragging ||
        nowMs < touchInputRef.current.activeUntil;

      const rawX = useTouch ? touchInputRef.current.x : sensorInputRef.current.x;
      const rawY = useTouch ? touchInputRef.current.y : sensorInputRef.current.y;

      // Smoothly ease touch input back toward neutral after lifting finger in Drag mode
      if (!touchInputRef.current.dragging && nowMs >= touchInputRef.current.activeUntil) {
        const decay = Math.exp(-dt * 4);
        touchInputRef.current.x *= decay;
        touchInputRef.current.y *= decay;
      }

      liveVectorRef.current.x += (rawX - liveVectorRef.current.x) * Math.min(1, dt * 16);
      liveVectorRef.current.y += (rawY - liveVectorRef.current.y) * Math.min(1, dt * 16);

      sampleAccum += dt;
      while (sampleAccum >= sampleInterval) {
        sampleAccum -= sampleInterval;
        const qPt = brush.stepQuantized(rawX, rawY, sampleInterval);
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

      drawPreview(nowMs);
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

    if (senderRef.current && identityRef.current.u) {
      void senderRef.current.sendJoin(identityRef.current.u, identityRef.current.c);
    }

    Promise.all([pOri, pMot]).then(([oriResult]) => {
      if (oriResult !== "granted") {
        setControlMode("drag");
      }
      setStarted(true);
    });
  }

  function updateTouchFromPointer(clientX: number, clientY: number) {
    const rect = orbWrapRef.current?.getBoundingClientRect();
    const cx = rect ? rect.left + rect.width / 2 : window.innerWidth / 2;
    const cy = rect ? rect.top + rect.height / 2 : window.innerHeight / 2;
    const half = rect ? rect.width * 0.44 : Math.min(window.innerWidth, window.innerHeight) * 0.36;

    touchInputRef.current.x = clamp((clientX - cx) / half, -1, 1);
    touchInputRef.current.y = clamp(-(clientY - cy) / half, -1, 1);
    touchInputRef.current.activeUntil = performance.now() + 900;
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
    e.currentTarget.setPointerCapture(e.pointerId);
    touchInputRef.current.dragging = true;
    updateTouchFromPointer(e.clientX, e.clientY);
  }

  function handleOrbPointerMove(e: React.PointerEvent<HTMLDivElement>) {
    if (!started || !touchInputRef.current.dragging) return;
    updateTouchFromPointer(e.clientX, e.clientY);
  }

  function handleOrbPointerUp() {
    if (!started) return;
    touchInputRef.current.dragging = false;
    touchInputRef.current.activeUntil = performance.now() + 650;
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
                Hold &amp; tilt to draw
              </h1>
            </div>
            <div className="flex flex-col gap-1.5 text-sm font-medium opacity-80">
              <p>Tilt your phone or drag the orb to steer your light</p>
              <p>Tap Pulse anytime to flash on the big screen</p>
            </div>
          </div>

          <div className="rounded-full bg-[#05070C] px-9 py-4 text-base font-semibold tracking-wide text-white shadow-xl">
            Join sculpture
          </div>
        </button>
      ) : (
        <div className="flex h-full w-full flex-col items-center justify-between px-6 py-7 text-center">
          {/* Top header: color identity + live status + Tilt/Drag toggle */}
          <header className="flex w-full max-w-sm items-center justify-between gap-3">
            <div className="flex flex-col items-start text-left">
              <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-[0.24em] opacity-75">
                <span className="h-2 w-2 rounded-full bg-[#05070C] animate-pulse" />
                Live · {colorName}
              </div>
              <h1 className="text-xl font-semibold tracking-tight">
                {controlMode === "tilt" ? "Tilt to steer" : "Drag to steer"}
              </h1>
            </div>

            {sensorAvailable && (
              <div className="inline-flex rounded-full bg-[#05070C]/15 p-1 text-xs font-semibold">
                <button
                  type="button"
                  onClick={() => setControlMode("tilt")}
                  className={`cursor-pointer rounded-full px-3 py-1 transition ${
                    controlMode === "tilt"
                      ? "bg-[#05070C] text-white shadow-sm"
                      : "text-[#05070C]/75"
                  }`}
                >
                  Tilt
                </button>
                <button
                  type="button"
                  onClick={() => setControlMode("drag")}
                  className={`cursor-pointer rounded-full px-3 py-1 transition ${
                    controlMode === "drag"
                      ? "bg-[#05070C] text-white shadow-sm"
                      : "text-[#05070C]/75"
                  }`}
                >
                  Drag
                </button>
              </div>
            )}
          </header>

          {/* Center tactile 3D orb: live trail + live steering bubble + direct drag touchpad */}
          <div className="flex flex-col items-center gap-4">
            <div
              ref={orbWrapRef}
              onPointerDown={handleOrbPointerDown}
              onPointerMove={handleOrbPointerMove}
              onPointerUp={handleOrbPointerUp}
              onPointerCancel={handleOrbPointerUp}
              className="relative h-72 w-72 cursor-grab rounded-full bg-[#05070C] p-2.5 shadow-[0_24px_60px_rgba(5,7,12,0.45)] ring-2 ring-[#05070C]/20 active:cursor-grabbing sm:h-80 sm:w-80"
            >
              <canvas
                ref={previewCanvasRef}
                className="block h-full w-full rounded-full"
              />
            </div>

            <p className="max-w-xs text-xs font-medium opacity-75">
              {controlMode === "tilt"
                ? "Tilt phone in any direction — or slide inside the orb"
                : "Slide your finger inside the orb to steer your ribbon"}
            </p>
          </div>

          {/* Bottom thumb-friendly action dock */}
          <div className="flex w-full max-w-sm items-center justify-center gap-3 pb-1">
            {controlMode === "tilt" && sensorAvailable && (
              <button
                type="button"
                onClick={handleRecenter}
                className="inline-flex h-13 cursor-pointer items-center justify-center rounded-full border-2 border-[#05070C]/25 bg-[#05070C]/10 px-5 text-sm font-semibold tracking-wide text-[#05070C] transition active:scale-95"
              >
                {centeredFeedback ? "Centered ✓" : "Re-center"}
              </button>
            )}

            <button
              type="button"
              onClick={(e) => triggerPing(e.clientX, e.clientY)}
              className="inline-flex h-13 flex-1 cursor-pointer items-center justify-center gap-2.5 rounded-full bg-[#05070C] px-7 text-sm font-semibold tracking-wide text-white shadow-xl transition active:scale-95"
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
      )}
    </div>
  );
}
