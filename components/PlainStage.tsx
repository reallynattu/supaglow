"use client";

import { useEffect, useRef, type MutableRefObject } from "react";
import * as THREE from "three";
import {
  BloomEffect,
  EffectComposer,
  EffectPass,
  RenderPass,
  ToneMappingEffect,
  ToneMappingMode,
  VignetteEffect,
} from "postprocessing";
import { PALETTE } from "@/lib/protocol";
import type { Frame, Sculpture } from "@/lib/sculpture";

export type StageProps = {
  sculpture: Sculpture;
  onFrame?: (frame: Frame) => void;
  captureRef?: MutableRefObject<(() => Promise<Blob | null>) | null>;
  className?: string;
};

// Seconds a fresh point stays fully lit, then the time constant of its cooling into the resting sculpture.
// Both shorten as more people draw at once, so a full room shows comets instead of a wall of light.
const HEAT_HOLD_SEC = 1.2;
const HEAT_TAU_SEC = 4.5;

// Spline detail: one subdivision per this many world units of chord, capped per span
const SPLINE_SEG = 0.035;
const SPLINE_SEG_DENSE = 0.055;
const SPLINE_MAX_SUB = 8;

/**
 * One geometry, two passes:
 * - REST: every stroke as a fine saturated thread, max-blended so crossings never pile up into white
 * - LIVE: only recently drawn points, additive with a white-hot core, wide enough to feed the bloom
 * A point's heat decays in the shader from its birth time, so cooling needs no geometry rebuild.
 */
const RIBBON_VERT = /* glsl */ `
  uniform float uTime;
  uniform float uHold;
  uniform float uTau;
  uniform float uWidth;
  uniform float uGain;
  uniform float uMinPx;
  uniform float uCamDist;
  uniform vec2 uRes;

  attribute vec3 aTangent;
  attribute vec4 aParam; // x = side -1..1, y = points from tail, z = points to head, w = pressure 0.2..1
  attribute float aBirth; // second this point was drawn, on the uTime clock

  varying float vSide;
  varying float vGlow;
  varying float vHeat;

  void main() {
    float side = aParam.x;
    float tailDist = aParam.y;
    float headDist = aParam.z;
    float pressure = aParam.w;

    float age = max(0.0, uTime - aBirth);
    float heat = exp(-max(0.0, age - uHold) / uTau);

    // Ends ease in over a few points; short dabs ease over their own length so they never read as ticks
    float fadeLen = clamp(0.4 * (tailDist + headDist), 0.75, 6.0);
    float tailEase = smoothstep(0.0, fadeLen, tailDist);
    float headEase = smoothstep(0.0, fadeLen, headDist);
    // Tips narrow a little and dissolve over the last sample, which reads as a round end at any tessellation
    float capRound = smoothstep(0.0, 1.4, headDist) * smoothstep(0.0, 1.4, tailDist);
    float tipFade = smoothstep(0.0, 0.7, headDist);

    vec4 mv = modelViewMatrix * vec4(position, 1.0);
    vec3 Tv = normalize(mat3(modelViewMatrix) * aTangent);
    vec3 viewDir = normalize(-mv.xyz);
    vec3 perp = cross(Tv, viewDir);
    float plen = length(perp);
    vec3 sideDir = plen > 1e-4 ? perp / plen : vec3(1.0, 0.0, 0.0);

    float dist = length(mv.xyz);
    float depthT = smoothstep(-1.0, 1.0, dist - uCamDist); // 0 nearest point of the orb, 1 farthest

    #ifdef LIVE_PASS
      float spark = exp(-age * 2.6); // the moving tip
      float speedCurve = pow(clamp(pressure, 0.05, 1.0), 1.3);
      // Dramatic velocity-driven thickness: fine glowing thread when slow, bold sweeping neon when fast
      float w = uWidth * (0.26 + 2.35 * speedCurve) * (0.35 + 0.65 * sqrt(heat)) * (1.0 + 0.35 * spark);
      w *= (0.3 + 0.7 * tailEase) * (0.5 + 0.5 * capRound);
      float glow = uGain * (0.78 + 0.58 * speedCurve) * (heat + 0.95 * spark) * tailEase * tipFade * mix(1.0, 0.5, depthT);
      // Cooled points collapse to zero width, so the resting bulk of the sculpture costs this pass no fill
      float live = step(0.004, heat);
      w *= live;
      glow *= live;
    #else
      float speedCurve = pow(clamp(pressure, 0.05, 1.0), 1.3);
      float w = uWidth * (0.32 + 2.05 * speedCurve);
      w *= (0.3 + 0.7 * tailEase) * (0.3 + 0.7 * mix(headEase, 1.0, heat)) * (0.5 + 0.5 * capRound);
      float glow = uGain * (0.85 + 0.35 * speedCurve) * tailEase * mix(headEase, 1.0, heat) * tipFade * mix(1.0, 0.2, depthT);
    #endif

    // Never thinner than uMinPx on screen; a thread that would be thinner dims instead, which reads as distance
    float pxPerUnit = uRes.y * projectionMatrix[1][1] / (2.0 * max(-mv.z, 0.05));
    float minHalf = uMinPx / max(pxPerUnit, 1.0);
    float half_ = 0.5 * w;
    #ifdef LIVE_PASS
      float hw = half_ > 0.0 ? max(half_, minHalf) : 0.0;
    #else
      float hw = max(half_, minHalf);
    #endif
    glow *= min(1.0, half_ / minHalf);

    mv.xyz += sideDir * side * hw;
    gl_Position = projectionMatrix * mv;

    vSide = side;
    vGlow = glow;
    vHeat = heat;
  }
`;

const RIBBON_FRAG = /* glsl */ `
  uniform vec3 uColor;

  varying float vSide;
  varying float vGlow;
  varying float vHeat;

  void main() {
    float d = abs(vSide);
    float body = exp(-d * d * 4.0) * smoothstep(1.0, 0.7, d);
    #ifdef LIVE_PASS
      float core = exp(-d * d * 20.0);
      // Colour carries the stroke; only the very centre of a fresh one runs white-hot
      vec3 col = mix(uColor, vec3(1.0, 0.97, 0.93), core * 0.5 * vHeat);
      col *= body * (1.0 + 0.6 * core * vHeat);
    #else
      vec3 col = uColor * body;
    #endif
    gl_FragColor = vec4(col * vGlow, 1.0);
  }
`;

const FLOOR_VERT = /* glsl */ `
  varying vec2 vUv;
  void main() {
    vUv = uv;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

const FLOOR_FRAG = /* glsl */ `
  uniform vec3 uColor;
  uniform float uStrength;
  varying vec2 vUv;
  void main() {
    vec2 p = (vUv - 0.5) * 2.0;
    float r2 = dot(p, p);
    float glow = exp(-r2 * 3.4) * smoothstep(1.0, 0.25, sqrt(r2));
    gl_FragColor = vec4(uColor * glow * uStrength, 1.0);
  }
`;

const PULSE_VERT = /* glsl */ `
  varying vec2 vUv;
  void main() {
    vUv = uv;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

const PULSE_FRAG = /* glsl */ `
  uniform vec3 uColor;
  uniform float uLife; // 0..1
  varying vec2 vUv;
  void main() {
    vec2 p = (vUv - 0.5) * 2.0;
    float r = length(p);
    float ring = exp(-pow((r - (0.15 + 0.75 * uLife)) * 9.0, 2.0));
    float core = exp(-r * r * 12.0) * (1.0 - uLife);
    float alpha = (ring * 0.9 + core * 1.4) * (1.0 - uLife) * (1.0 - uLife);
    vec3 col = mix(uColor, vec3(1.0), 0.45 * (1.0 - uLife)) * alpha * 2.6;
    gl_FragColor = vec4(col, 1.0);
  }
`;

type ColorLayer = {
  geo: THREE.BufferGeometry;
  restMat: THREE.ShaderMaterial;
  liveMat: THREE.ShaderMaterial;
  restMesh: THREE.Mesh;
  liveMesh: THREE.Mesh;
  pos: Float32Array;
  tan: Float32Array;
  param: Float32Array;
  birth: Float32Array;
  idx: Uint32Array;
  capPts: number;
};

type ActivePulse = {
  mesh: THREE.Mesh;
  mat: THREE.ShaderMaterial;
  startSec: number;
};

function makePaletteLinearColor(hex: string): THREE.Color {
  const c = new THREE.Color(hex);
  // Gentle luminance compensation so deep Cobalt / Violet glow on par with Cyan / Amber
  const lum = 0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b;
  const boost = Math.max(0.85, Math.min(1.85, 0.42 / Math.max(lum, 0.05)));
  c.multiplyScalar(boost);
  return c;
}

function makeRibbonMaterial(color: THREE.Color, live: boolean): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    vertexShader: RIBBON_VERT,
    fragmentShader: RIBBON_FRAG,
    defines: live ? { LIVE_PASS: 1 } : {},
    uniforms: {
      uColor: { value: color },
      uTime: { value: 0 },
      uHold: { value: HEAT_HOLD_SEC },
      uTau: { value: HEAT_TAU_SEC },
      uWidth: { value: live ? 0.036 : 0.014 },
      uGain: { value: 1.0 },
      uMinPx: { value: 0.9 },
      uCamDist: { value: 3.15 },
      uRes: { value: new THREE.Vector2(1280, 720) },
    },
    // Resting threads keep the brightest value per pixel; live strokes add light on top
    blending: live ? THREE.AdditiveBlending : THREE.CustomBlending,
    blendEquation: live ? THREE.AddEquation : THREE.MaxEquation,
    blendSrc: THREE.OneFactor,
    blendDst: THREE.OneFactor,
    transparent: true,
    depthTest: false,
    depthWrite: false,
    side: THREE.DoubleSide,
  });
}

function createColorLayer(hex: string, initialPts: number): ColorLayer {
  const capPts = Math.max(512, initialPts);
  const pos = new Float32Array(capPts * 2 * 3);
  const tan = new Float32Array(capPts * 2 * 3);
  const param = new Float32Array(capPts * 2 * 4);
  const birth = new Float32Array(capPts * 2);
  const idx = new Uint32Array(capPts * 6);

  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.BufferAttribute(pos, 3));
  geo.setAttribute("aTangent", new THREE.BufferAttribute(tan, 3));
  geo.setAttribute("aParam", new THREE.BufferAttribute(param, 4));
  geo.setAttribute("aBirth", new THREE.BufferAttribute(birth, 1));
  geo.setIndex(new THREE.BufferAttribute(idx, 1));
  geo.setDrawRange(0, 0);

  const color = makePaletteLinearColor(hex);
  const restMat = makeRibbonMaterial(color, false);
  const liveMat = makeRibbonMaterial(color, true);

  const restMesh = new THREE.Mesh(geo, restMat);
  restMesh.frustumCulled = false;
  restMesh.renderOrder = 1;
  const liveMesh = new THREE.Mesh(geo, liveMat);
  liveMesh.frustumCulled = false;
  liveMesh.renderOrder = 2;

  return { geo, restMat, liveMat, restMesh, liveMesh, pos, tan, param, birth, idx, capPts };
}

// Reusable scratch buffers for spline subdivision (zero GC pressure per frame)
let scratchX = new Float32Array(2048);
let scratchY = new Float32Array(2048);
let scratchZ = new Float32Array(2048);
let scratchW = new Float32Array(2048);
let scratchB = new Float32Array(2048);
let scratchT = new Float32Array(2048);

function ensureScratch(needed: number) {
  if (needed <= scratchX.length) return;
  const next = Math.max(needed + 512, scratchX.length * 2);
  scratchX = new Float32Array(next);
  scratchY = new Float32Array(next);
  scratchZ = new Float32Array(next);
  scratchW = new Float32Array(next);
  scratchB = new Float32Array(next);
  scratchT = new Float32Array(next);
}

function catmullRom(p0: number, p1: number, p2: number, p3: number, t: number): number {
  const t2 = t * t;
  const t3 = t2 * t;
  return (
    0.5 *
    (2 * p1 +
      (-p0 + p2) * t +
      (2 * p0 - 5 * p1 + 4 * p2 - p3) * t2 +
      (-p0 + 3 * p1 - 3 * p2 + p3) * t3)
  );
}

/** Subdivisions for the span starting at point i: long fast flicks get more, slow detail gets one. */
function spanSteps(pts: number[], i: number, segLen: number): number {
  const a = i * 3;
  const d = Math.hypot(pts[a + 3] - pts[a], pts[a + 4] - pts[a + 1], pts[a + 5] - pts[a + 2]);
  const n = Math.ceil(d / segLen);
  return n < 1 ? 1 : n > SPLINE_MAX_SUB ? SPLINE_MAX_SUB : n;
}

function updateColorLayer(
  layer: ColorLayer,
  ribbons: number[][],
  widths: number[][] | undefined,
  births: number[][] | undefined,
  baseSec: number,
  segLen: number,
) {
  let totalPts = 0;
  for (let r = 0; r < ribbons.length; r++) {
    const pts = ribbons[r];
    const nPts = Math.floor(pts.length / 3);
    if (nPts < 2) continue;
    for (let i = 0; i < nPts - 1; i++) totalPts += spanSteps(pts, i, segLen);
    totalPts += 1;
  }

  if (totalPts < 2) {
    layer.geo.setDrawRange(0, 0);
    return;
  }

  // Grow backing arrays dynamically if needed
  if (totalPts > layer.capPts) {
    const nextCap = Math.max(totalPts + 2048, Math.floor(layer.capPts * 1.5));
    layer.capPts = nextCap;
    layer.pos = new Float32Array(nextCap * 2 * 3);
    layer.tan = new Float32Array(nextCap * 2 * 3);
    layer.param = new Float32Array(nextCap * 2 * 4);
    layer.birth = new Float32Array(nextCap * 2);
    layer.idx = new Uint32Array(nextCap * 6);
    layer.geo.setAttribute("position", new THREE.BufferAttribute(layer.pos, 3));
    layer.geo.setAttribute("aTangent", new THREE.BufferAttribute(layer.tan, 3));
    layer.geo.setAttribute("aParam", new THREE.BufferAttribute(layer.param, 4));
    layer.geo.setAttribute("aBirth", new THREE.BufferAttribute(layer.birth, 1));
    layer.geo.setIndex(new THREE.BufferAttribute(layer.idx, 1));
  }

  const { pos, tan, param, birth, idx } = layer;
  let vCursor = 0;
  let iCursor = 0;

  for (let r = 0; r < ribbons.length; r++) {
    const pts = ribbons[r];
    const ws = widths?.[r];
    const bs = births?.[r];
    const nPts = Math.floor(pts.length / 3);
    if (nPts < 2) continue;

    let subCount = 1;
    for (let i = 0; i < nPts - 1; i++) subCount += spanSteps(pts, i, segLen);
    ensureScratch(subCount);

    // Build the smooth curve into scratch buffers
    let outIdx = 0;
    for (let i = 0; i < nPts - 1; i++) {
      const i0 = Math.max(0, i - 1);
      const i1 = i;
      const i2 = i + 1;
      const i3 = Math.min(nPts - 1, i + 2);

      const x0 = pts[i0 * 3], y0 = pts[i0 * 3 + 1], z0 = pts[i0 * 3 + 2];
      const x1 = pts[i1 * 3], y1 = pts[i1 * 3 + 1], z1 = pts[i1 * 3 + 2];
      const x2 = pts[i2 * 3], y2 = pts[i2 * 3 + 1], z2 = pts[i2 * 3 + 2];
      const x3 = pts[i3 * 3], y3 = pts[i3 * 3 + 1], z3 = pts[i3 * 3 + 2];

      const w1 = ws && i1 < ws.length ? ws[i1] : 0.55;
      const w2 = ws && i2 < ws.length ? ws[i2] : 0.55;
      // Births are rebased to the stage clock so float32 keeps sub-frame precision for hours
      const b1 = bs && i1 < bs.length ? Math.max(-1e4, bs[i1] - baseSec) : -1e4;
      const b2 = bs && i2 < bs.length ? Math.max(-1e4, bs[i2] - baseSec) : -1e4;

      // Strokes live on a shell around the orb's centre: hold the spline to that shell so a fast flick
      // arcs around the orb instead of cutting a straight chord through it
      const r1 = Math.hypot(x1, y1, z1);
      const r2 = Math.hypot(x2, y2, z2);

      const sub = spanSteps(pts, i, segLen);
      const steps = i === nPts - 2 ? sub + 1 : sub;
      for (let s = 0; s < steps; s++) {
        const t = s / sub;
        if (s === 0) {
          scratchX[outIdx] = x1;
          scratchY[outIdx] = y1;
          scratchZ[outIdx] = z1;
        } else if (s === sub) {
          scratchX[outIdx] = x2;
          scratchY[outIdx] = y2;
          scratchZ[outIdx] = z2;
        } else {
          let cx = catmullRom(x0, x1, x2, x3, t);
          let cy = catmullRom(y0, y1, y2, y3, t);
          let cz = catmullRom(z0, z1, z2, z3, t);
          const cr = Math.hypot(cx, cy, cz);
          if (cr > 0.05) {
            const k = (r1 + (r2 - r1) * t) / cr;
            cx *= k;
            cy *= k;
            cz *= k;
          }
          scratchX[outIdx] = cx;
          scratchY[outIdx] = cy;
          scratchZ[outIdx] = cz;
        }
        scratchW[outIdx] = w1 + (w2 - w1) * t;
        scratchB[outIdx] = b1 + (b2 - b1) * t;
        scratchT[outIdx] = i + t;
        outIdx++;
      }
    }

    const baseVertex = vCursor;
    const lastT = nPts - 1;

    for (let i = 0; i < outIdx; i++) {
      const x = scratchX[i];
      const y = scratchY[i];
      const z = scratchZ[i];
      const pressure = scratchW[i];

      // Central difference tangent for silky-smooth bends
      const prev = i > 0 ? i - 1 : i;
      const next = i < outIdx - 1 ? i + 1 : i;
      let tx = scratchX[next] - scratchX[prev];
      let ty = scratchY[next] - scratchY[prev];
      let tz = scratchZ[next] - scratchZ[prev];
      const len = Math.hypot(tx, ty, tz);
      if (len > 1e-6) {
        tx /= len;
        ty /= len;
        tz /= len;
      } else {
        tx = 1;
        ty = 0;
        tz = 0;
      }

      const tailDist = scratchT[i];
      const headDist = lastT - tailDist;
      const born = scratchB[i];
      const pOff0 = vCursor * 3;
      const qOff0 = vCursor * 4;

      // Left edge vertex (side = -1)
      pos[pOff0] = x;
      pos[pOff0 + 1] = y;
      pos[pOff0 + 2] = z;
      tan[pOff0] = tx;
      tan[pOff0 + 1] = ty;
      tan[pOff0 + 2] = tz;
      param[qOff0] = -1;
      param[qOff0 + 1] = tailDist;
      param[qOff0 + 2] = headDist;
      param[qOff0 + 3] = pressure;
      birth[vCursor] = born;

      // Right edge vertex (side = +1)
      const pOff1 = pOff0 + 3;
      const qOff1 = qOff0 + 4;
      pos[pOff1] = x;
      pos[pOff1 + 1] = y;
      pos[pOff1 + 2] = z;
      tan[pOff1] = tx;
      tan[pOff1 + 1] = ty;
      tan[pOff1 + 2] = tz;
      param[qOff1] = 1;
      param[qOff1 + 1] = tailDist;
      param[qOff1 + 2] = headDist;
      param[qOff1 + 3] = pressure;
      birth[vCursor + 1] = born;

      vCursor += 2;
    }

    for (let i = 0; i < outIdx - 1; i++) {
      const v0 = baseVertex + i * 2;
      const v1 = v0 + 1;
      const v2 = v0 + 2;
      const v3 = v0 + 3;
      idx[iCursor++] = v0;
      idx[iCursor++] = v2;
      idx[iCursor++] = v1;
      idx[iCursor++] = v1;
      idx[iCursor++] = v2;
      idx[iCursor++] = v3;
    }
  }

  (layer.geo.getAttribute("position") as THREE.BufferAttribute).needsUpdate = true;
  (layer.geo.getAttribute("aTangent") as THREE.BufferAttribute).needsUpdate = true;
  (layer.geo.getAttribute("aParam") as THREE.BufferAttribute).needsUpdate = true;
  (layer.geo.getAttribute("aBirth") as THREE.BufferAttribute).needsUpdate = true;
  if (layer.geo.index) layer.geo.index.needsUpdate = true;
  layer.geo.setDrawRange(0, iCursor);
}

/**
 * Three.js safety-net renderer that consumes the exact same Frame contract from sculpture.tick().
 * Rendered automatically whenever public/patch/js/patch.js is missing or fails to load.
 */
export function PlainStage({
  sculpture,
  onFrame,
  captureRef,
  className,
}: StageProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const onFrameRef = useRef(onFrame);
  useEffect(() => {
    onFrameRef.current = onFrame;
  }, [onFrame]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    let disposed = false;
    let rafId = 0;

    const isCoarse =
      typeof window !== "undefined" &&
      window.matchMedia?.("(pointer: coarse)").matches;

    let renderer: THREE.WebGLRenderer;
    try {
      renderer = new THREE.WebGLRenderer({
        canvas,
        antialias: false,
        stencil: false,
        depth: false,
        powerPreference: "high-performance",
      });
    } catch {
      return;
    }

    renderer.setClearColor(0x030407, 1);

    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(38, 16 / 9, 0.1, 40);

    // Soft ambient glow on the floor directly under the light sculpture
    const floorGeo = new THREE.PlaneGeometry(3.8, 3.8);
    const floorMat = new THREE.ShaderMaterial({
      vertexShader: FLOOR_VERT,
      fragmentShader: FLOOR_FRAG,
      uniforms: {
        uColor: { value: new THREE.Color("#2b7fff") },
        uStrength: { value: 0.12 },
      },
      blending: THREE.AdditiveBlending,
      transparent: true,
      depthTest: false,
      depthWrite: false,
    });
    const floorMesh = new THREE.Mesh(floorGeo, floorMat);
    floorMesh.renderOrder = 0;
    floorMesh.rotation.x = -Math.PI / 2;
    floorMesh.position.y = -1.24;
    scene.add(floorMesh);

    // One geometry per palette colour, drawn twice: resting threads, then live strokes (16 draw calls total)
    const initialCap = isCoarse ? 8192 : 24576;
    const layers = PALETTE.map((hex) => createColorLayer(hex, initialCap));
    for (const layer of layers) {
      scene.add(layer.restMesh);
      scene.add(layer.liveMesh);
    }

    // Tap-to-pulse flashes (E3)
    const pulseGeo = new THREE.PlaneGeometry(0.45, 0.45);
    const activePulses: ActivePulse[] = [];
    let lastPulseN = 0;

    // Post-processing: bloom fed only by live strokes, vignette, ACES tone mapping, dithered output
    let composer: EffectComposer | null = null;
    try {
      composer = new EffectComposer(renderer, {
        frameBufferType: THREE.HalfFloatType,
        multisampling: isCoarse ? 0 : 4,
      });
      composer.addPass(new RenderPass(scene, camera));

      const bloom = new BloomEffect({
        mipmapBlur: true,
        luminanceThreshold: 0.5,
        luminanceSmoothing: 0.3,
        intensity: 1.15,
        radius: 0.78,
        levels: isCoarse ? 5 : 7,
      });
      const vignette = new VignetteEffect({
        offset: 0.3,
        darkness: 0.6,
      });
      const tone = new ToneMappingEffect({
        mode: ToneMappingMode.ACES_FILMIC,
      });

      const effects = new EffectPass(camera, bloom, vignette, tone);
      // Half-LSB dither instead of film grain: hides banding in the dark gradients without visible noise
      effects.dithering = true;
      composer.addPass(effects);
    } catch {
      composer = null;
      renderer.toneMapping = THREE.ACESFilmicToneMapping;
      renderer.toneMappingExposure = 1.1;
    }

    function fitSize() {
      const w = window.innerWidth || 1280;
      const h = window.innerHeight || 720;
      const maxPixels = isCoarse ? 1280 * 720 : 2560 * 1440;
      const maxDpr = isCoarse ? 1.5 : 2;
      const pr = Math.min(
        window.devicePixelRatio || 1,
        maxDpr,
        Math.sqrt(maxPixels / Math.max(1, w * h)),
      );
      renderer.setPixelRatio(pr);
      renderer.setSize(w, h, false);
      if (composer) composer.setSize(w, h);
      camera.aspect = w / Math.max(1, h);
      camera.updateProjectionMatrix();

      const drawW = w * pr;
      const drawH = h * pr;
      for (const layer of layers) {
        layer.restMat.uniforms.uRes.value.set(drawW, drawH);
        layer.liveMat.uniforms.uRes.value.set(drawW, drawH);
      }
    }

    fitSize();
    window.addEventListener("resize", fitSize);

    const startTime = performance.now();
    const startSec = startTime / 1000;
    let lastFrameMs = startTime;
    let firstFrame = true;
    let crowd = 1;

    // Interactive camera orbit (drag to spin with inertia, subtle mouse parallax, scroll to zoom)
    const orbit = {
      dragging: false,
      pointerId: -1,
      lastX: 0,
      lastY: 0,
      userYaw: 0,
      userPitch: 0,
      velYaw: 0,
      velPitch: 0,
      zoomTarget: 1,
      zoom: 1,
      hoverX: 0,
      hoverY: 0,
      smoothHoverX: 0,
      smoothHoverY: 0,
    };

    const onPointerDown = (e: PointerEvent) => {
      if (e.button !== 0) return;
      orbit.dragging = true;
      orbit.pointerId = e.pointerId;
      orbit.lastX = e.clientX;
      orbit.lastY = e.clientY;
      orbit.velYaw = 0;
      orbit.velPitch = 0;
      try {
        canvas.setPointerCapture(e.pointerId);
      } catch {}
    };

    const onPointerMove = (e: PointerEvent) => {
      const w = Math.max(1, window.innerWidth);
      const h = Math.max(1, window.innerHeight);
      orbit.hoverX = (e.clientX / w - 0.5) * 2;
      orbit.hoverY = (e.clientY / h - 0.5) * 2;

      if (!orbit.dragging || e.pointerId !== orbit.pointerId) return;
      const dx = e.clientX - orbit.lastX;
      const dy = e.clientY - orbit.lastY;
      orbit.lastX = e.clientX;
      orbit.lastY = e.clientY;

      const dYaw = -dx * 0.0068;
      const dPitch = dy * 0.0055;
      orbit.userYaw += dYaw;
      orbit.userPitch = Math.max(-0.92, Math.min(0.92, orbit.userPitch + dPitch));
      orbit.velYaw = dYaw * 48;
      orbit.velPitch = dPitch * 48;
    };

    const onPointerUp = (e: PointerEvent) => {
      if (!orbit.dragging || e.pointerId !== orbit.pointerId) return;
      orbit.dragging = false;
      orbit.pointerId = -1;
      try {
        canvas.releasePointerCapture(e.pointerId);
      } catch {}
    };

    const onWheel = (e: WheelEvent) => {
      const delta = Math.max(-120, Math.min(120, e.deltaY));
      orbit.zoomTarget = Math.max(0.76, Math.min(1.38, orbit.zoomTarget + delta * 0.0008));
    };

    canvas.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("pointermove", onPointerMove, { passive: true });
    window.addEventListener("pointerup", onPointerUp);
    window.addEventListener("pointercancel", onPointerUp);
    canvas.addEventListener("wheel", onWheel, { passive: true });

    function renderOnce(dtSec: number) {
      if (composer) {
        composer.render(dtSec);
      } else {
        renderer.render(scene, camera);
      }
    }

    if (captureRef) {
      captureRef.current = () =>
        new Promise<Blob | null>((resolve) => {
          if (disposed) {
            resolve(null);
            return;
          }
          renderOnce(0);
          renderer.domElement.toBlob(
            (blob) => resolve(blob),
            "image/jpeg",
            0.92,
          );
        });
    }

    function loop(nowMs: number) {
      if (disposed) return;
      rafId = window.requestAnimationFrame(loop);

      const dtSec = Math.min(0.05, Math.max(0.001, (nowMs - lastFrameMs) / 1000));
      lastFrameMs = nowMs;
      const t = (nowMs - startTime) / 1000;

      const frame = sculpture.tick(nowMs);
      onFrameRef.current?.(frame);

      let totalRibbons = 0;
      let totalSrcPts = 0;
      for (let k = 0; k < layers.length; k++) {
        const colourRibbons = frame.ribbons[k];
        totalRibbons += colourRibbons.length;
        for (let r = 0; r < colourRibbons.length; r++) totalSrcPts += colourRibbons[r].length;
      }
      totalSrcPts /= 3;
      const segLen = totalSrcPts > 60000 ? SPLINE_SEG_DENSE : SPLINE_SEG;

      for (let k = 0; k < layers.length; k++) {
        if (firstFrame || frame.changed[k]) {
          updateColorLayer(
            layers[k],
            frame.ribbons[k],
            frame.widths?.[k],
            frame.births?.[k],
            startSec,
            segLen,
          );
        }
      }
      firstFrame = false;

      // Gentle energy-reactive floor reflection
      floorMat.uniforms.uStrength.value = 0.08 + frame.energy * 0.12;

      // Spawn tap-to-pulse glow flash when a phone taps
      if (frame.pulseN !== lastPulseN) {
        lastPulseN = frame.pulseN;
        const pMat = new THREE.ShaderMaterial({
          vertexShader: PULSE_VERT,
          fragmentShader: PULSE_FRAG,
          uniforms: {
            uColor: { value: new THREE.Color(PALETTE[frame.pulseColor] ?? PALETTE[0]) },
            uLife: { value: 0 },
          },
          blending: THREE.AdditiveBlending,
          transparent: true,
          depthTest: false,
          depthWrite: false,
          side: THREE.DoubleSide,
        });
        const pMesh = new THREE.Mesh(pulseGeo, pMat);
        pMesh.renderOrder = 3;
        pMesh.position.set(frame.pulsePos[0], frame.pulsePos[1], frame.pulsePos[2]);
        scene.add(pMesh);
        activePulses.push({ mesh: pMesh, mat: pMat, startSec: t });
      }

      // Interactive camera: slow 90s base orbit + inertial drag-to-spin + gentle cursor parallax + scroll zoom
      if (!orbit.dragging) {
        const damp = Math.exp(-dtSec * 3.8);
        orbit.userYaw += orbit.velYaw * dtSec;
        orbit.userPitch = Math.max(-0.92, Math.min(0.92, orbit.userPitch + orbit.velPitch * dtSec));
        orbit.velYaw *= damp;
        orbit.velPitch *= damp;
        // Gently relax pitch back toward resting framing over time when idle
        orbit.userPitch *= Math.exp(-dtSec * 0.18);
      }
      const smoothK = 1 - Math.exp(-dtSec * 6.5);
      orbit.zoom += (orbit.zoomTarget - orbit.zoom) * smoothK;
      orbit.smoothHoverX += (orbit.hoverX - orbit.smoothHoverX) * (1 - Math.exp(-dtSec * 3.5));
      orbit.smoothHoverY += (orbit.hoverY - orbit.smoothHoverY) * (1 - Math.exp(-dtSec * 3.5));

      const orbitAngle = t * ((Math.PI * 2) / 90) + orbit.userYaw + orbit.smoothHoverX * 0.08;
      const baseElev = -0.07 + 0.045 * Math.sin(t * 0.07);
      const elev = Math.max(-1.05, Math.min(1.05, baseElev + orbit.userPitch - orbit.smoothHoverY * 0.06));
      const portraitBoost = camera.aspect < 1 ? (1 / Math.max(0.55, camera.aspect)) * 0.72 : 1;
      const dist =
        (3.15 + 0.16 * Math.sin(t * 0.11) - frame.energy * 0.12) *
        portraitBoost *
        orbit.zoom;

      const cosE = Math.cos(elev);
      camera.position.set(
        Math.sin(orbitAngle) * cosE * dist,
        Math.sin(elev) * dist,
        Math.cos(orbitAngle) * cosE * dist,
      );
      camera.lookAt(0, 0.04, 0);

      // A crowded sculpture rests a little quieter so live strokes keep their lead. When many people draw
      // at once the live pass dims and its trails shorten, so the room reads as comets, not a white ball.
      const liveTarget = Math.max(1, (frame.live ?? 0) / 6);
      crowd += (liveTarget - crowd) * (1 - Math.exp(-dtSec * 1.5));
      const restGain = 0.32 / Math.pow(Math.max(1, totalRibbons / 60), 0.2);
      const liveGain = 0.95 / Math.pow(crowd, 0.4);
      const trail = 1 / Math.sqrt(crowd);
      const camDist = camera.position.length();
      for (let k = 0; k < layers.length; k++) {
        const rest = layers[k].restMat.uniforms;
        const live = layers[k].liveMat.uniforms;
        rest.uTime.value = t;
        live.uTime.value = t;
        rest.uHold.value = HEAT_HOLD_SEC * trail;
        live.uHold.value = HEAT_HOLD_SEC * trail;
        rest.uTau.value = HEAT_TAU_SEC * trail;
        live.uTau.value = HEAT_TAU_SEC * trail;
        rest.uCamDist.value = camDist;
        live.uCamDist.value = camDist;
        rest.uGain.value = restGain;
        live.uGain.value = liveGain;
      }

      // Update active pulses (face camera, swell 1s then remove)
      for (let i = activePulses.length - 1; i >= 0; i--) {
        const p = activePulses[i];
        const life = (t - p.startSec) / 1.0;
        if (life >= 1) {
          scene.remove(p.mesh);
          p.mat.dispose();
          activePulses.splice(i, 1);
        } else {
          p.mat.uniforms.uLife.value = life;
          const s = 0.65 + life * 1.45;
          p.mesh.scale.set(s, s, 1);
          p.mesh.quaternion.copy(camera.quaternion);
        }
      }

      renderOnce(dtSec);
    }

    rafId = window.requestAnimationFrame(loop);

    return () => {
      disposed = true;
      window.cancelAnimationFrame(rafId);
      window.removeEventListener("resize", fitSize);
      canvas.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerup", onPointerUp);
      window.removeEventListener("pointercancel", onPointerUp);
      canvas.removeEventListener("wheel", onWheel);
      if (captureRef) captureRef.current = null;
      for (const p of activePulses) {
        scene.remove(p.mesh);
        p.mat.dispose();
      }
      pulseGeo.dispose();
      floorGeo.dispose();
      floorMat.dispose();
      for (const layer of layers) {
        layer.geo.dispose();
        layer.restMat.dispose();
        layer.liveMat.dispose();
      }
      if (composer) composer.dispose();
      renderer.dispose();
    };
  }, [sculpture, captureRef]);

  return (
    <canvas
      ref={canvasRef}
      className={
        className ??
        "fixed inset-0 h-full w-full block bg-[#030407] cursor-grab active:cursor-grabbing touch-none"
      }
    />
  );
}
