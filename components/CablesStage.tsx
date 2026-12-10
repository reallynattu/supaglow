"use client";

import { useEffect, useRef, useState, type MutableRefObject } from "react";
import {
  createCablesPatch,
  loadCablesScript,
  type CablesPatchInstance,
} from "@/lib/cablesPatch";
import { PALETTE } from "@/lib/protocol";
import type { Frame, Sculpture } from "@/lib/sculpture";
import { PlainStage } from "./PlainStage";

export type CablesStageProps = {
  sculpture: Sculpture;
  onFrame?: (frame: Frame) => void;
  onRendererChange?: (mode: "cables" | "plain") => void;
  captureRef?: MutableRefObject<(() => Promise<Blob | null>) | null>;
  className?: string;
};

type Mode = "checking" | "cables" | "plain";

export function CablesStage({
  sculpture,
  onFrame,
  onRendererChange,
  captureRef,
  className,
}: CablesStageProps) {
  const [mode, setMode] = useState<Mode>("checking");
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const onFrameRef = useRef(onFrame);
  const onRendererChangeRef = useRef(onRendererChange);

  useEffect(() => {
    onFrameRef.current = onFrame;
    onRendererChangeRef.current = onRendererChange;
  }, [onFrame, onRendererChange]);

  // Step 1: check for /patch/js/patch.js (or honor ?renderer=plain override)
  useEffect(() => {
    let cancelled = false;
    const params = new URLSearchParams(window.location.search);
    if (params.get("renderer") === "plain") {
      queueMicrotask(() => {
        if (cancelled) return;
        setMode("plain");
        onRendererChangeRef.current?.("plain");
      });
      return () => {
        cancelled = true;
      };
    }

    loadCablesScript("/patch/")
      .then(() => {
        if (cancelled) return;
        setMode("cables");
        onRendererChangeRef.current?.("cables");
      })
      .catch(() => {
        if (cancelled) return;
        setMode("plain");
        onRendererChangeRef.current?.("plain");
      });

    return () => {
      cancelled = true;
    };
  }, []);

  // Step 2: when cables.gl patch is available, mount it and push sculpture Frame variables
  useEffect(() => {
    if (mode !== "cables") return;
    const canvas = canvasRef.current;
    if (!canvas) return;

    let disposed = false;
    let rafId = 0;
    let patch: CablesPatchInstance | null = null;
    let lastMetaPush = 0;
    let lastPulseN = 0;
    let firstFrame = true;

    try {
      const initialVars: Record<string, unknown> = {
        count: 0,
        energy: 0,
        pulsePos: [0, 0, 0],
        pulseN: 0,
      };
      for (let k = 0; k < PALETTE.length; k++) {
        initialVars[`ribbons${k}`] = [];
      }

      patch = createCablesPatch({
        glCanvas: canvas,
        patchDir: "/patch/",
        variables: initialVars,
        onError: () => {
          if (!disposed) {
            setMode("plain");
            onRendererChangeRef.current?.("plain");
          }
        },
      });
    } catch {
      queueMicrotask(() => {
        if (!disposed) {
          setMode("plain");
          onRendererChangeRef.current?.("plain");
        }
      });
      return;
    }

    if (captureRef) {
      captureRef.current = () =>
        new Promise<Blob | null>((resolve) => {
          if (disposed || !canvasRef.current) {
            resolve(null);
            return;
          }
          canvasRef.current.toBlob((blob) => resolve(blob), "image/jpeg", 0.92);
        });
    }

    function loop(nowMs: number) {
      if (disposed || !patch) return;
      rafId = window.requestAnimationFrame(loop);

      const frame = sculpture.tick(nowMs);
      onFrameRef.current?.(frame);

      for (let k = 0; k < PALETTE.length; k++) {
        if (firstFrame || frame.changed[k]) {
          // Pass a fresh array reference so cables VarGetArray_v2 registers the change
          patch.setVarValue(`ribbons${k}`, frame.ribbons[k].slice());
        }
      }
      firstFrame = false;

      if (nowMs - lastMetaPush >= 1000) {
        lastMetaPush = nowMs;
        patch.setVarValue("count", frame.count);
        patch.setVarValue("energy", frame.energy);
      }

      if (frame.pulseN !== lastPulseN) {
        lastPulseN = frame.pulseN;
        patch.setVarValue("pulsePos", [...frame.pulsePos]);
        patch.setVarValue("pulseN", frame.pulseN);
      }
    }

    rafId = window.requestAnimationFrame(loop);

    return () => {
      disposed = true;
      window.cancelAnimationFrame(rafId);
      if (captureRef) captureRef.current = null;
      patch?.dispose?.();
    };
  }, [mode, sculpture, captureRef]);

  const loggedPlainRef = useRef(false);

  const handlePlainFrame = (frame: Frame) => {
    if (!loggedPlainRef.current) {
      loggedPlainRef.current = true;
      const sizes = frame.ribbons.map((r) => r.length);
      console.info(
        "[supaglow] no /patch/js/patch.js yet — using Three.js PlainStage; ribbons per colour:",
        sizes,
      );
    }
    onFrameRef.current?.(frame);
  };

  if (mode === "plain") {
    return (
      <PlainStage
        sculpture={sculpture}
        onFrame={handlePlainFrame}
        captureRef={captureRef}
        className={className}
      />
    );
  }

  return (
    <canvas
      ref={canvasRef}
      id="glcanvas"
      tabIndex={1}
      className={className ?? "fixed inset-0 h-full w-full block bg-[#030407]"}
    />
  );
}
