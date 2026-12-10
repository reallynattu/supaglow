"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import QRCode from "qrcode";
import { CablesStage } from "@/components/CablesStage";
import { createFeed } from "@/lib/feed";
import { createSculpture, type Frame, type Sculpture } from "@/lib/sculpture";
import { supabase } from "@/lib/supabase";

type QrMode = "invite" | "label";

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

    const feed = createFeed(sculpture);
    const unsubLive = feed.subscribeLive();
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
  }, [sculpture]);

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

  // Presenter keyboard controls: Q (QR size), S (symmetry 3/1), H (hide overlay), F (freeze)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const key = e.key.toLowerCase();

      if (key === "q") {
        setQrMode((prev) => (prev === "invite" ? "label" : "invite"));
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
    <main className="relative h-screen w-screen overflow-hidden bg-[#030407] cursor-none select-none">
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
          {/* Invite state: centered large QR (~45vh) + "Scan. Tilt. Glow." (~7vh) */}
          {qrMode === "invite" && qrDataUrl && (
            <div className="absolute inset-0 flex flex-col items-center justify-center gap-[3.5vh] bg-[radial-gradient(circle,rgba(3,4,7,0.68)_0%,rgba(3,4,7,0.22)_42%,transparent_72%)] px-[5vw]">
              <p
                className="font-medium tracking-[0.04em] text-white/95 drop-shadow-[0_4px_28px_rgba(0,0,0,0.85)]"
                style={{ fontSize: "7vh", lineHeight: 1.05 }}
              >
                Scan. Tilt. Glow.
              </p>

              <div className="rounded-2xl bg-white p-[1.8vh] shadow-[0_24px_80px_rgba(0,0,0,0.85)]">
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img
                  src={qrDataUrl}
                  alt="Scan to draw on Supaglow"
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
                  style={{ fontSize: "2.6vh" }}
                >
                  {shortUrl}
                </p>
              )}
            </div>
          )}

          {/* Label state: corner QR (~20vh) bottom right */}
          {qrMode === "label" && qrDataUrl && (
            <div className="absolute bottom-[5vh] right-[4vw] flex flex-col items-end gap-[1.2vh]">
              <div className="rounded-xl bg-white p-[1vh] shadow-[0_12px_40px_rgba(0,0,0,0.8)]">
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img
                  src={qrDataUrl}
                  alt="Scan to draw on Supaglow"
                  className="block aspect-square"
                  style={{
                    height: "20vh",
                    width: "20vh",
                    imageRendering: "pixelated",
                  }}
                />
              </div>
              {shortUrl && (
                <p className="font-mono text-xs tracking-[0.14em] text-white/65">
                  {shortUrl}
                </p>
              )}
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

      {/* Brief subtle presenter toast (symmetry / freeze) */}
      {toast && (
        <div className="pointer-events-none fixed top-[4vh] right-[4vw] z-40 rounded-full border border-white/15 bg-black/70 px-4 py-1.5 text-xs tracking-[0.16em] text-white/85 uppercase backdrop-blur-md">
          {toast}
        </div>
      )}
    </main>
  );
}
