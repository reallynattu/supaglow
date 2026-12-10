"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import QRCode from "qrcode";
import { useCallback, useEffect, useRef, useState } from "react";
import { CablesStage } from "@/components/CablesStage";
import { createFeed } from "@/lib/feed";
import { PALETTE, PALETTE_NAMES } from "@/lib/protocol";
import { createSculpture, type Frame, type Sculpture } from "@/lib/sculpture";

export default function HomePage() {
  const router = useRouter();
  const [sculpture] = useState<Sculpture>(() => createSculpture());

  const lastCountRef = useRef(-1);
  const [count, setCount] = useState(0);
  const [isMobile, setIsMobile] = useState(false);
  const [qrOpen, setQrOpen] = useState(false);
  const qrOpenRef = useRef(false);
  const [qrDataUrl, setQrDataUrl] = useState("");
  const [shortUrl, setShortUrl] = useState("");
  const [joinedNotice, setJoinedNotice] = useState<{ color: string; name: string } | null>(
    null,
  );

  useEffect(() => {
    qrOpenRef.current = qrOpen;
  }, [qrOpen]);

  const handleFrame = useCallback((frame: Frame) => {
    if (frame.count !== lastCountRef.current) {
      lastCountRef.current = frame.count;
      setCount(frame.count);
    }
  }, []);

  // Detect coarse pointer (phone/tablet) vs desktop + prepare QR data URL for desktop Join modal
  useEffect(() => {
    const coarse = window.matchMedia?.("(pointer: coarse)").matches ?? false;
    queueMicrotask(() => {
      setIsMobile(coarse);
    });

    const drawUrl = `${window.location.origin}/draw`;
    const display = `${window.location.host}/draw`;
    QRCode.toDataURL(drawUrl, {
      errorCorrectionLevel: "M",
      margin: 4,
      width: 640,
      color: {
        dark: "#000000",
        light: "#ffffff",
      },
    })
      .then((url) => {
        setShortUrl(display);
        setQrDataUrl(url);
      })
      .catch(() => {});
  }, []);

  // History + 2 s gap-filler poll, plus real-time live broadcast on desktop so strokes glide smoothly
  // (mobile visitors stay strictly zero-WebSocket and jump straight to /draw on Join)
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const demoParam = params.get("demo");
    if (demoParam !== null) {
      const n = Number.parseInt(demoParam, 10);
      if (Number.isFinite(n) && n >= 0) {
        sculpture.setDemoCount(n);
      }
    }

    const coarse = window.matchMedia?.("(pointer: coarse)").matches ?? false;
    const feed = createFeed(sculpture);
    let stopPoll: (() => void) | null = null;
    let unsubLive: (() => void) | null = null;
    let dismissTimer: number | null = null;
    let cancelled = false;

    if (!coarse) {
      unsubLive = feed.subscribeLive({
        onJoin: (payload) => {
          if (!qrOpenRef.current) return;
          const c = Math.max(0, Math.min(PALETTE.length - 1, Math.floor(payload.c)));
          setJoinedNotice({ color: PALETTE[c], name: PALETTE_NAMES[c] });
          if (dismissTimer === null) {
            dismissTimer = window.setTimeout(() => {
              dismissTimer = null;
              setQrOpen(false);
              setJoinedNotice(null);
            }, 450);
          }
        },
      });
    }

    feed.loadHistory().finally(() => {
      if (!cancelled) {
        stopPoll = feed.startPolling(2000);
      }
    });

    return () => {
      cancelled = true;
      unsubLive?.();
      stopPoll?.();
      if (dismissTimer !== null) window.clearTimeout(dismissTimer);
    };
  }, [sculpture]);

  // Dismiss desktop Join QR modal with Escape
  useEffect(() => {
    if (!qrOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setQrOpen(false);
        setJoinedNotice(null);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [qrOpen]);

  function handleJoinClick() {
    if (isMobile) {
      router.push("/draw");
      return;
    }
    setJoinedNotice(null);
    setQrOpen(true);
  }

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
                {count} {count === 1 ? "hand" : "hands"}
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

        {/* Bottom hero headline + Join CTA */}
        <section className="flex flex-col items-start justify-between gap-6 sm:flex-row sm:items-end">
          <div className="max-w-2xl space-y-3">
            <h1 className="text-3xl font-medium tracking-tight text-white sm:text-5xl lg:text-6xl leading-[1.06] drop-shadow-[0_6px_30px_rgba(0,0,0,0.85)]">
              The whole room draws one light sculpture
            </h1>
            <p className="text-sm text-white/65 sm:text-base">
              {isMobile
                ? "Turn your phone into a 3D light brush."
                : "Scan with your phone to draw in the sculpture."}
            </p>
          </div>

          <div className="pointer-events-auto flex items-center gap-3 shrink-0">
            <button
              type="button"
              onClick={handleJoinClick}
              className="inline-flex h-12 cursor-pointer items-center justify-center gap-2 rounded-full bg-white px-8 text-sm font-semibold tracking-wide text-[#030407] shadow-[0_0_32px_rgba(25,227,255,0.35)] transition hover:scale-[1.02] hover:bg-[#EBFBFF] active:scale-[0.98]"
            >
              Join
            </button>
          </div>
        </section>
      </div>

      {/* Desktop Join QR modal — auto-dismisses the instant you scan on your phone */}
      {qrOpen && (
        <div
          className="fixed inset-0 z-30 flex items-center justify-center bg-[#030407]/75 p-6 backdrop-blur-md"
          onClick={() => {
            setQrOpen(false);
            setJoinedNotice(null);
          }}
        >
          <div
            className="relative flex w-full max-w-sm flex-col items-center gap-5 rounded-3xl border border-white/15 bg-[#090B12]/95 p-7 text-center shadow-[0_28px_90px_rgba(0,0,0,0.85)]"
            onClick={(e) => e.stopPropagation()}
          >
            <button
              type="button"
              onClick={() => {
                setQrOpen(false);
                setJoinedNotice(null);
              }}
              aria-label="Close Join QR"
              className="absolute top-4 right-4 flex h-8 w-8 cursor-pointer items-center justify-center rounded-full border border-white/10 text-sm text-white/60 transition hover:border-white/30 hover:text-white"
            >
              ✕
            </button>

            <div className="space-y-1">
              <h2 className="text-2xl font-medium tracking-tight text-white">
                Join
              </h2>
              <p className="text-xs text-white/60">
                Scan with your phone camera to draw
              </p>
            </div>

            {qrDataUrl && (
              <div className="rounded-2xl bg-white p-3.5 shadow-[0_16px_50px_rgba(0,0,0,0.65)]">
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img
                  src={qrDataUrl}
                  alt="Scan to join Supaglow on your phone"
                  className="block h-56 w-56"
                  style={{ imageRendering: "pixelated" }}
                />
              </div>
            )}

            {joinedNotice ? (
              <div className="inline-flex items-center gap-2 rounded-full border border-white/15 bg-white/10 px-4 py-1.5 text-xs font-medium text-white">
                <span
                  className="h-2 w-2 rounded-full"
                  style={{
                    backgroundColor: joinedNotice.color,
                    boxShadow: `0 0 10px ${joinedNotice.color}`,
                  }}
                />
                {joinedNotice.name} joined
              </div>
            ) : (
              shortUrl && (
                <p className="font-mono text-xs tracking-[0.08em] text-white/55">
                  {shortUrl}
                </p>
              )
            )}
          </div>
        </div>
      )}
    </main>
  );
}
