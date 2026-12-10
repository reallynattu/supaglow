"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import QRCode from "qrcode";
import { CablesStage } from "@/components/CablesStage";
import { createFeed } from "@/lib/feed";
import { PALETTE_NAMES } from "@/lib/protocol";
import { createSculpture, type Frame, type Sculpture } from "@/lib/sculpture";
import { supabase } from "@/lib/supabase";

type QrMode = "invite" | "dismissed" | "corner";

export default function ScreenPage() {
  const [sculpture] = useState<Sculpture>(() => createSculpture());

  const captureRef = useRef<(() => Promise<Blob | null>) | null>(null);
  const lastCountRef = useRef(-1);

  const [count, setCount] = useState(0);
  const [qrMode, setQrMode] = useState<QrMode>("invite");
  const [overlayVisible, setOverlayVisible] = useState(true);
  const [qrDataUrl, setQrDataUrl] = useState<string>("");
  const [shortUrl, setShortUrl] = useState<string>("");
  const [flashKey, setFlashKey] = useState(0);
  const [toast, setToast] = useState<string | null>(null);
  const freezingRef = useRef(false);
  const toastTimerRef = useRef<number | null>(null);
  const qrModeRef = useRef<QrMode>("invite");

  useEffect(() => {
    qrModeRef.current = qrMode;
  }, [qrMode]);

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
    }
    toastTimerRef.current = window.setTimeout(() => {
      setToast(null);
    }, 2400);
  }, []);

  const handleFrame = useCallback((frame: Frame) => {
    if (frame.count !== lastCountRef.current) {
      lastCountRef.current = frame.count;
      setCount(frame.count);
    }
  }, []);

  // Build QR code for /draw
  useEffect(() => {
    const drawUrl = `${window.location.origin}/draw`;
    const display = `${window.location.host}/draw`;

    QRCode.toDataURL(drawUrl, {
      errorCorrectionLevel: "M",
      margin: 4,
      width: 768,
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

  // Connect history + live Realtime broadcast + 2 s gap-filler poll + ?demo=N
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const demoParam = params.get("demo");
    if (demoParam !== null) {
      const n = Number.parseInt(demoParam, 10);
      if (Number.isFinite(n) && n >= 0) {
        sculpture.setDemoCount(n);
      }
    }

    const seenLiveUsers = new Set<string>();
    const feed = createFeed(sculpture);
    const unsubLive = feed.subscribeLive({
      onJoin: ({ u, c }) => {
        seenLiveUsers.add(u);
        // Auto-dismiss the big QR the moment a phone scans it
        if (qrModeRef.current === "invite") {
          setQrMode("dismissed");
          const colorName =
            PALETTE_NAMES[Math.max(0, Math.min(PALETTE_NAMES.length - 1, Math.floor(c)))];
          showToast(`${colorName} joined`);
        }
      },
      onLiveBatch: (batch) => {
        if (!seenLiveUsers.has(batch.u)) {
          seenLiveUsers.add(batch.u);
          if (qrModeRef.current === "invite") {
            setQrMode("dismissed");
          }
        }
      },
    });
    let stopPoll: (() => void) | null = null;
    let cancelled = false;

    feed.loadHistory().finally(() => {
      if (!cancelled) {
        stopPoll = feed.startPolling(2000);
      }
    });

    // Keep big screen awake where supported
    let wakeLock: WakeLockSentinel | null = null;
    if ("wakeLock" in navigator && navigator.wakeLock?.request) {
      navigator.wakeLock
        .request("screen")
        .then((s) => {
          wakeLock = s;
        })
        .catch(() => {});
    }

    return () => {
      cancelled = true;
      unsubLive();
      stopPoll?.();
      wakeLock?.release().catch(() => {});
    };
  }, [sculpture, showToast]);

  // Freeze current canvas frame to Supabase Storage `snapshots` bucket (presenter key F)
  const handleFreeze = useCallback(async () => {
    if (freezingRef.current || !captureRef.current) return;
    freezingRef.current = true;
    setFlashKey((k) => k + 1);

    try {
      const blob = await captureRef.current();
      if (!blob) {
        showToast("Capture unavailable");
        return;
      }

      const filename = `afterglow-${Date.now()}.jpg`;
      const { error } = await supabase.storage
        .from("snapshots")
        .upload(filename, blob, {
          contentType: "image/jpeg",
          upsert: false,
        });

      if (error) {
        showToast("Freeze upload failed");
      } else {
        showToast("Afterglow saved to /gallery");
      }
    } catch {
      showToast("Freeze upload failed");
    } finally {
      freezingRef.current = false;
    }
  }, [showToast]);

  // Presenter keyboard controls: Q (toggle Join QR), C (corner QR), S (symmetry 3/1), H (hide overlay), F (freeze), Esc (dismiss QR)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const key = e.key.toLowerCase();

      if (key === "q") {
        setQrMode((prev) => (prev === "invite" ? "dismissed" : "invite"));
      } else if (key === "c") {
        setQrMode((prev) => (prev === "corner" ? "dismissed" : "corner"));
      } else if (key === "escape") {
        setQrMode("dismissed");
      } else if (key === "s") {
        const next: 1 | 3 = sculpture.getSymmetry() === 3 ? 1 : 3;
        sculpture.setSymmetry(next);
        showToast(next === 3 ? "Symmetry 3x" : "Symmetry 1x");
      } else if (key === "h") {
        setOverlayVisible((prev) => !prev);
      } else if (key === "f") {
        void handleFreeze();
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      if (toastTimerRef.current !== null) {
        window.clearTimeout(toastTimerRef.current);
      }
    };
  }, [sculpture, handleFreeze, showToast]);

  return (
    <main className="relative h-screen w-screen overflow-hidden bg-[#030407] select-none">
      <CablesStage
        sculpture={sculpture}
        onFrame={handleFrame}
        captureRef={captureRef}
      />

      {/* Single soft freeze flash */}
      {flashKey > 0 && (
        <div
          key={flashKey}
          className="pointer-events-none fixed inset-0 z-30 bg-[#FFF4E0] animate-freeze-flash"
        />
      )}

      {/* HTML overlay above the WebGL canvas */}
      {overlayVisible && (
        <div className="pointer-events-none fixed inset-0 z-20">
          {/* Invite state: centered large QR (~45vh) + clean "Join" heading; auto-dismisses on phone scan */}
          {qrMode === "invite" && qrDataUrl && (
            <div
              className="pointer-events-auto absolute inset-0 flex flex-col items-center justify-center gap-[3vh] bg-[radial-gradient(circle,rgba(3,4,7,0.72)_0%,rgba(3,4,7,0.28)_44%,transparent_74%)] px-[5vw]"
              onClick={() => setQrMode("dismissed")}
            >
              <p
                className="font-medium tracking-[0.04em] text-white/95 drop-shadow-[0_4px_28px_rgba(0,0,0,0.85)]"
                style={{ fontSize: "7vh", lineHeight: 1.05 }}
              >
                Join
              </p>

              <div
                className="rounded-2xl bg-white p-[1.8vh] shadow-[0_24px_80px_rgba(0,0,0,0.85)]"
                onClick={(e) => e.stopPropagation()}
              >
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img
                  src={qrDataUrl}
                  alt="Scan to join Supaglow"
                  className="block aspect-square"
                  style={{
                    height: "45vh",
                    width: "45vh",
                    imageRendering: "pixelated",
                  }}
                />
              </div>

              {shortUrl && (
                <p
                  className="font-mono tracking-[0.08em] text-white/75 drop-shadow-[0_2px_16px_rgba(0,0,0,0.9)]"
                  style={{ fontSize: "2.4vh" }}
                >
                  {shortUrl}
                </p>
              )}
            </div>
          )}

          {/* Dismissed state: unobstructed sculpture + sleek bottom-right Join pill to reopen QR anytime */}
          {qrMode === "dismissed" && (
            <div className="pointer-events-auto absolute bottom-[5vh] right-[4vw]">
              <button
                type="button"
                onClick={() => setQrMode("invite")}
                className="inline-flex cursor-pointer items-center gap-2.5 rounded-full border border-white/20 bg-black/55 px-5 py-2.5 text-xs font-medium tracking-[0.2em] text-white/90 uppercase backdrop-blur-md transition hover:border-white/45 hover:bg-black/75"
              >
                <span className="inline-grid h-3.5 w-3.5 grid-cols-2 gap-[2px] opacity-85">
                  <span className="rounded-[1px] bg-white" />
                  <span className="rounded-[1px] bg-white" />
                  <span className="rounded-[1px] bg-white" />
                  <span className="rounded-[1px] border border-white/80" />
                </span>
                Join
              </button>
            </div>
          )}

          {/* Optional corner QR state (key C) for sustained crowd onboarding */}
          {qrMode === "corner" && qrDataUrl && (
            <div className="pointer-events-auto absolute bottom-[5vh] right-[4vw] flex flex-col items-end gap-[1.2vh]">
              <button
                type="button"
                onClick={() => setQrMode("dismissed")}
                className="cursor-pointer rounded-xl bg-white p-[1vh] shadow-[0_12px_40px_rgba(0,0,0,0.8)] transition hover:scale-[1.02]"
                title="Click to dismiss QR"
              >
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img
                  src={qrDataUrl}
                  alt="Scan to join Supaglow"
                  className="block aspect-square"
                  style={{
                    height: "20vh",
                    width: "20vh",
                    imageRendering: "pixelated",
                  }}
                />
              </button>
              <p className="text-xs font-medium tracking-[0.2em] text-white/75 uppercase">
                Join
              </p>
            </div>
          )}

          {/* Museum wall label: bottom left, small, 70% white, wide letter-spacing */}
          <div className="absolute bottom-[5vh] left-[4vw] flex flex-col gap-1 text-xs leading-relaxed tracking-[0.24em] text-white/70 uppercase drop-shadow-[0_2px_10px_rgba(0,0,0,0.9)]">
            <div className="font-semibold text-white/80">SUPAGLOW</div>
            <div>
              Light, {count} {count === 1 ? "hand" : "hands"}
            </div>
            <div>Seoul, 10 Dec 2026</div>
          </div>
        </div>
      )}

      {/* Brief subtle presenter toast (join / symmetry / freeze) */}
      {toast && (
        <div className="pointer-events-none fixed top-[4vh] right-[4vw] z-40 rounded-full border border-white/15 bg-black/70 px-4 py-1.5 text-xs tracking-[0.16em] text-white/85 uppercase backdrop-blur-md">
          {toast}
        </div>
      )}
    </main>
  );
}
