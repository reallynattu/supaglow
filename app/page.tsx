"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { CablesStage } from "@/components/CablesStage";
import { clamp, createBrush, hashUserId, type Brush } from "@/lib/brush";
import { createFeed, createStrokeSender, type StrokeSender } from "@/lib/feed";
import {
  PALETTE,
  SAMPLE_HZ,
  type Batch,
} from "@/lib/protocol";
import { createSculpture, type Frame, type Sculpture } from "@/lib/sculpture";

const MOUSE_UID_KEY = "supaglow_mouse_u";
const MOUSE_COLOR_KEY = "supaglow_mouse_c";
const MOUSE_SEQ_KEY = "supaglow_mouse_q";

function loadMouseIdentity(): { u: string; c: number; q: number } {
  let u = "";
  let c = -1;
  let q = 0;

  try {
    u = window.localStorage.getItem(MOUSE_UID_KEY) ?? "";
    const sc = window.localStorage.getItem(MOUSE_COLOR_KEY);
    if (sc !== null) {
      const parsed = Number.parseInt(sc, 10);
      if (Number.isInteger(parsed) && parsed >= 0 && parsed < PALETTE.length) {
        c = parsed;
      }
    }
    const sq = window.localStorage.getItem(MOUSE_SEQ_KEY);
    if (sq !== null) {
      const parsedQ = Number.parseInt(sq, 10);
      if (Number.isFinite(parsedQ) && parsedQ >= 0) q = parsedQ;
    }
  } catch {}

  if (!u || u.length > 16) {
    const raw =
      typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
        ? crypto.randomUUID()
        : `${Math.random().toString(36).slice(2, 10)}${Date.now().toString(36)}`;
    u = raw.replace(/-/g, "").slice(0, 8);
    try {
      window.localStorage.setItem(MOUSE_UID_KEY, u);
    } catch {}
  }

  if (c < 0) {
    c = hashUserId(u) % PALETTE.length;
    try {
      window.localStorage.setItem(MOUSE_COLOR_KEY, String(c));
    } catch {}
  }

  return { u, c, q };
}

export default function HomePage() {
  const [sculpture] = useState<Sculpture>(() => createSculpture());

  const lastCountRef = useRef(-1);
  const [count, setCount] = useState(0);
  const [mouseDrawing, setMouseDrawing] = useState(false);

  const handleFrame = useCallback((frame: Frame) => {
    if (frame.count !== lastCountRef.current) {
      lastCountRef.current = frame.count;
      setCount(frame.count);
    }
  }, []);

  // History + 2 s polling only (never opens a WebSocket; only /screen subscribes)
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const demoParam = params.get("demo");
    if (demoParam !== null) {
      const n = Number.parseInt(demoParam, 10);
      if (Number.isFinite(n) && n >= 0) {
        sculpture.setDemoCount(n);
      }
    }

    const feed = createFeed(sculpture);
    let stopPoll: (() => void) | null = null;
    let cancelled = false;

    feed.loadHistory().finally(() => {
      if (!cancelled) {
        stopPoll = feed.startPolling(2000);
      }
    });

    return () => {
      cancelled = true;
      stopPoll?.();
    };
  }, [sculpture]);

  // Desktop mouse steering drives brush.ts with s: 'mouse'
  useEffect(() => {
    const isCoarse = window.matchMedia?.("(pointer: coarse)").matches;
    if (isCoarse) return;

    const id = loadMouseIdentity();
    const brush: Brush = createBrush(id.u);
    const sender: StrokeSender = createStrokeSender();

    let seq = id.q;
    let mouseX = 0;
    let mouseY = 0;
    let lastMoveMs = 0;
    let hasMoved = false;
    let pendingWire: number[] = [];
    let stopped = false;
    let flushTimer: number | null = null;

    const onPointerMove = (e: PointerEvent) => {
      if (e.pointerType !== "mouse") return;
      const w = window.innerWidth || 1;
      const h = window.innerHeight || 1;
      mouseX = clamp((e.clientX / w) * 2 - 1, -1, 1);
      mouseY = clamp(-((e.clientY / h) * 2 - 1), -1, 1);
      lastMoveMs = performance.now();
      if (!hasMoved) {
        hasMoved = true;
        setMouseDrawing(true);
      }
    };

    window.addEventListener("pointermove", onPointerMove, { passive: true });

    const sampleDt = 1 / SAMPLE_HZ;
    const sampleId = window.setInterval(() => {
      if (document.hidden || !hasMoved) return;
      // Keep drawing smoothly while cursor moved in the last 3 s
      if (performance.now() - lastMoveMs > 3000) return;

      const pt = brush.stepQuantized(mouseX, mouseY, sampleDt);
      pendingWire.push(pt[0], pt[1], pt[2], pt[3]);
      if (pendingWire.length > 400) {
        pendingWire = pendingWire.slice(pendingWire.length - 400);
      }
    }, Math.round(1000 / SAMPLE_HZ));

    function scheduleFlush() {
      if (stopped) return;
      const delay = sender.getBatchMs();
      flushTimer = window.setTimeout(async () => {
        if (stopped) return;
        if (!document.hidden && pendingWire.length >= 4) {
          const wire = pendingWire.splice(0, 400);
          seq += 1;
          try {
            window.localStorage.setItem(MOUSE_SEQ_KEY, String(seq));
          } catch {}
          const batch: Batch = {
            u: id.u,
            c: id.c,
            q: seq,
            p: wire,
            s: "mouse",
          };
          sculpture.ingest(batch);
          await sender.sendBatch(batch);
        }
        scheduleFlush();
      }, delay);
    }

    scheduleFlush();

    return () => {
      stopped = true;
      window.removeEventListener("pointermove", onPointerMove);
      window.clearInterval(sampleId);
      if (flushTimer !== null) window.clearTimeout(flushTimer);
      sender.destroy();
    };
  }, [sculpture]);

  return (
    <main className="relative h-[100dvh] w-full overflow-hidden bg-[#030407] text-white">
      <CablesStage sculpture={sculpture} onFrame={handleFrame} />

      {/* Subtle gradient scrims keep text razor-sharp while letting the sculpture glow */}
      <div className="pointer-events-none fixed inset-x-0 top-0 h-32 bg-gradient-to-b from-[#030407]/75 to-transparent" />
      <div className="pointer-events-none fixed inset-x-0 bottom-0 h-64 bg-gradient-to-t from-[#030407]/85 via-[#030407]/40 to-transparent" />

      <div className="pointer-events-none relative z-10 flex h-full w-full flex-col justify-between px-6 py-7 sm:px-10 sm:py-9">
        {/* Top bar */}
        <header className="flex items-center justify-between">
          <div className="flex items-center gap-3">
            <span className="text-xs font-semibold uppercase tracking-[0.28em] text-white/90">
              Supaglow
            </span>
            {count > 0 && (
              <span className="inline-flex items-center gap-1.5 rounded-full border border-white/15 bg-white/[0.06] px-2.5 py-0.5 text-[11px] font-medium tracking-wide text-white/80 backdrop-blur-md">
                <span className="h-1.5 w-1.5 rounded-full bg-[#19E3FF] shadow-[0_0_8px_#19E3FF]" />
                {count} drawing
              </span>
            )}
          </div>

          <nav className="pointer-events-auto flex items-center gap-5 text-xs tracking-[0.18em] uppercase text-white/65">
            <Link
              href="/screen"
              className="transition-colors hover:text-white"
            >
              Big screen
            </Link>
            <Link
              href="/gallery"
              className="transition-colors hover:text-white"
            >
              Gallery
            </Link>
          </nav>
        </header>

        {/* Bottom hero headline + CTA */}
        <section className="flex flex-col items-start justify-between gap-6 sm:flex-row sm:items-end">
          <div className="max-w-2xl space-y-3">
            <h1 className="text-3xl font-medium tracking-tight text-white sm:text-5xl lg:text-6xl leading-[1.06] drop-shadow-[0_6px_30px_rgba(0,0,0,0.85)]">
              The whole room draws one light sculpture
            </h1>
            <p className="text-sm text-white/65 sm:text-base">
              {mouseDrawing
                ? "Your ribbon is live. Move your cursor to steer — or open on your phone to tilt."
                : "Scan, tilt, glow. Move your cursor to draw right now, or open on your phone."}
            </p>
          </div>

          <div className="pointer-events-auto flex items-center gap-3 shrink-0">
            <Link
              href="/draw"
              className="inline-flex h-12 items-center justify-center rounded-full bg-white px-7 text-sm font-semibold tracking-wide text-[#030407] shadow-[0_0_32px_rgba(25,227,255,0.35)] transition hover:scale-[1.02] hover:bg-[#EBFBFF] active:scale-[0.98]"
            >
              Start drawing
            </Link>
          </div>
        </section>
      </div>
    </main>
  );
}
