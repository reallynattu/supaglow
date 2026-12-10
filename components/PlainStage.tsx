"use client";

import { useEffect, useRef, type MutableRefObject } from "react";
import * as THREE from "three";
import {
  BlendFunction,
  BloomEffect,
  EffectComposer,
  EffectPass,
  NoiseEffect,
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

const RIBBON_VERT = /* glsl */ `
  uniform float uWidth;
  uniform float uMinPx;
  uniform vec2 uRes;

  attribute vec3 aTangent;
  attribute vec2 aParam; // x = progress 0..1 (tail..head), y = side -1..1

  varying float vSide;
  varying float vGlow;
  varying float vU;

  void main() {
    float u = aParam.x;
    float side = aParam.y;

    float tailTaper = 0.25 + 0.75 * smoothstep(0.0, 0.28, u);
    float headSwell = 1.0 + 1.25 * pow(u, 10.0);
    float tipPinch = 0.35 + 0.65 * smoothstep(1.0, 0.985, u);
    float w = uWidth * tailTaper * headSwell * tipPinch;

    vec4 mv = modelViewMatrix * vec4(position, 1.0);
    vec3 Tv = normalize(mat3(modelViewMatrix) * aTangent);
    vec3 viewDir = normalize(-mv.xyz);
    vec3 perp = cross(Tv, viewDir);
    float plen = length(perp);
    vec3 sideDir = plen > 1e-4 ? perp / plen : vec3(1.0, 0.0, 0.0);

    float pxPerUnit = uRes.y * projectionMatrix[1][1] / (2.0 * max(-mv.z, 0.05));
    float hw = max(0.5 * w, uMinPx / max(pxPerUnit, 1.0));
    mv.xyz += sideDir * side * hw;

    gl_Position = projectionMatrix * mv;

    float tailFade = pow(u, 1.95);
    float headBoost = pow(u, 22.0);
    float dist = length(mv.xyz);
    float depthFade = exp(-0.26 * max(0.0, dist - 2.0));

    vSide = side;
    vU = u;
    vGlow = (0.06 + 0.92 * tailFade + 2.8 * headBoost) * depthFade;
  }
`;

const RIBBON_FRAG = /* glsl */ `
  uniform vec3 uColor;
  uniform float uGain;

  varying float vSide;
  varying float vGlow;
  varying float vU;

  void main() {
    float d = abs(vSide);
    float core = exp(-d * d * 4.2) * smoothstep(1.0, 0.72, d);
    float hot = smoothstep(0.4, 0.0, d) * (0.28 + 0.6 * pow(vU, 14.0));
    vec3 col = mix(uColor, vec3(1.0, 0.98, 0.96), hot) * core * vGlow * uGain;
    gl_FragColor = vec4(col, 1.0);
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
  mat: THREE.ShaderMaterial;
  mesh: THREE.Mesh;
  pos: Float32Array;
  tan: Float32Array;
  param: Float32Array;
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

function createColorLayer(hex: string, initialPts: number): ColorLayer {
  const capPts = Math.max(256, initialPts);
  const pos = new Float32Array(capPts * 2 * 3);
  const tan = new Float32Array(capPts * 2 * 3);
  const param = new Float32Array(capPts * 2 * 2);
  const idx = new Uint32Array(capPts * 6);

  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.BufferAttribute(pos, 3));
  geo.setAttribute("aTangent", new THREE.BufferAttribute(tan, 3));
  geo.setAttribute("aParam", new THREE.BufferAttribute(param, 2));
  geo.setIndex(new THREE.BufferAttribute(idx, 1));
  geo.setDrawRange(0, 0);

  const mat = new THREE.ShaderMaterial({
    vertexShader: RIBBON_VERT,
    fragmentShader: RIBBON_FRAG,
    uniforms: {
      uColor: { value: makePaletteLinearColor(hex) },
      uWidth: { value: 0.032 },
      uMinPx: { value: 0.85 },
      uGain: { value: 1.0 },
      uRes: { value: new THREE.Vector2(1280, 720) },
    },
    blending: THREE.AdditiveBlending,
    transparent: true,
    depthTest: false,
    depthWrite: false,
    side: THREE.DoubleSide,
  });

  const mesh = new THREE.Mesh(geo, mat);
  mesh.frustumCulled = false;

  return { geo, mat, mesh, pos, tan, param, idx, capPts };
}

function updateColorLayer(layer: ColorLayer, ribbons: number[][]) {
  let totalPts = 0;
  for (let r = 0; r < ribbons.length; r++) {
    const pts = ribbons[r];
    if (pts.length >= 6) totalPts += pts.length / 3;
  }

  if (totalPts < 2) {
    layer.geo.setDrawRange(0, 0);
    return;
  }

  // Grow backing arrays dynamically if needed
  if (totalPts > layer.capPts) {
    const nextCap = Math.max(totalPts + 1024, Math.floor(layer.capPts * 1.5));
    layer.capPts = nextCap;
    layer.pos = new Float32Array(nextCap * 2 * 3);
    layer.tan = new Float32Array(nextCap * 2 * 3);
    layer.param = new Float32Array(nextCap * 2 * 2);
    layer.idx = new Uint32Array(nextCap * 6);
    layer.geo.setAttribute("position", new THREE.BufferAttribute(layer.pos, 3));
    layer.geo.setAttribute("aTangent", new THREE.BufferAttribute(layer.tan, 3));
    layer.geo.setAttribute("aParam", new THREE.BufferAttribute(layer.param, 2));
    layer.geo.setIndex(new THREE.BufferAttribute(layer.idx, 1));
  }

  const { pos, tan, param, idx } = layer;
  let vCursor = 0;
  let iCursor = 0;

  for (let r = 0; r < ribbons.length; r++) {
    const pts = ribbons[r];
    const nPts = Math.floor(pts.length / 3);
    if (nPts < 2) continue;

    const baseVertex = vCursor;
    const invSpan = 1 / (nPts - 1);

    for (let i = 0; i < nPts; i++) {
      const i3 = i * 3;
      const x = pts[i3];
      const y = pts[i3 + 1];
      const z = pts[i3 + 2];

      // Central difference tangent for silky-smooth bends
      const prev = i > 0 ? (i - 1) * 3 : i3;
      const next = i < nPts - 1 ? (i + 1) * 3 : i3;
      let tx = pts[next] - pts[prev];
      let ty = pts[next + 1] - pts[prev + 1];
      let tz = pts[next + 2] - pts[prev + 2];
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

      const u = i * invSpan;
      const pOff0 = vCursor * 3;
      const uvOff0 = vCursor * 2;

      // Left edge vertex (side = -1)
      pos[pOff0] = x;
      pos[pOff0 + 1] = y;
      pos[pOff0 + 2] = z;
      tan[pOff0] = tx;
      tan[pOff0 + 1] = ty;
      tan[pOff0 + 2] = tz;
      param[uvOff0] = u;
      param[uvOff0 + 1] = -1;

      // Right edge vertex (side = +1)
      const pOff1 = pOff0 + 3;
      const uvOff1 = uvOff0 + 2;
      pos[pOff1] = x;
      pos[pOff1 + 1] = y;
      pos[pOff1 + 2] = z;
      tan[pOff1] = tx;
      tan[pOff1 + 1] = ty;
      tan[pOff1 + 2] = tz;
      param[uvOff1] = u;
      param[uvOff1 + 1] = 1;

      vCursor += 2;
    }

    for (let i = 0; i < nPts - 1; i++) {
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
        uStrength: { value: 0.22 },
      },
      blending: THREE.AdditiveBlending,
      transparent: true,
      depthTest: false,
      depthWrite: false,
    });
    const floorMesh = new THREE.Mesh(floorGeo, floorMat);
    floorMesh.rotation.x = -Math.PI / 2;
    floorMesh.position.y = -1.24;
    scene.add(floorMesh);

    // One ribbon mesh layer per palette colour (8 draw calls total)
    const initialCap = isCoarse ? 4096 : 12288;
    const layers = PALETTE.map((hex) => createColorLayer(hex, initialCap));
    for (const layer of layers) {
      scene.add(layer.mesh);
    }

    // Tap-to-pulse flashes (E3)
    const pulseGeo = new THREE.PlaneGeometry(0.45, 0.45);
    const activePulses: ActivePulse[] = [];
    let lastPulseN = 0;

    // Post-processing bloom + vignette + subtle film grain + ACES tone mapping
    let composer: EffectComposer | null = null;
    try {
      composer = new EffectComposer(renderer, {
        frameBufferType: THREE.HalfFloatType,
      });
      composer.addPass(new RenderPass(scene, camera));

      const bloom = new BloomEffect({
        mipmapBlur: true,
        luminanceThreshold: 0.08,
        luminanceSmoothing: 0.28,
        intensity: 1.35,
        radius: 0.8,
        levels: isCoarse ? 5 : 7,
      });
      const vignette = new VignetteEffect({
        offset: 0.3,
        darkness: 0.56,
      });
      const tone = new ToneMappingEffect({
        mode: ToneMappingMode.ACES_FILMIC,
      });
      const noise = new NoiseEffect({
        blendFunction: BlendFunction.OVERLAY,
      });
      noise.blendMode.opacity.value = isCoarse ? 0.03 : 0.06;

      composer.addPass(new EffectPass(camera, bloom, vignette, tone, noise));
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
        layer.mat.uniforms.uRes.value.set(drawW, drawH);
      }
    }

    fitSize();
    window.addEventListener("resize", fitSize);

    const startTime = performance.now();
    let lastFrameMs = startTime;
    let firstFrame = true;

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
      for (let k = 0; k < layers.length; k++) {
        totalRibbons += frame.ribbons[k].length;
        if (firstFrame || frame.changed[k]) {
          updateColorLayer(layers[k], frame.ribbons[k]);
        }
      }
      firstFrame = false;

      // Auto-gain and sleek width scaling so 5 ribbons glow richly and 60+ keep jewel-like color
      const gain = 1.12 / Math.pow(Math.max(1, totalRibbons / 12), 0.68);
      const width = totalRibbons > 45 ? 0.022 : 0.03;
      for (let k = 0; k < layers.length; k++) {
        layers[k].mat.uniforms.uGain.value = gain;
        layers[k].mat.uniforms.uWidth.value = width;
      }

      // Gentle energy-reactive floor reflection
      floorMat.uniforms.uStrength.value = 0.16 + frame.energy * 0.18;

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
        pMesh.position.set(frame.pulsePos[0], frame.pulsePos[1], frame.pulsePos[2]);
        scene.add(pMesh);
        activePulses.push({ mesh: pMesh, mat: pMat, startSec: t });
      }

      // Camera: slow 90s orbit, eye slightly below centre, gentle breathing zoom
      const orbitAngle = t * ((Math.PI * 2) / 90);
      const portraitBoost = camera.aspect < 1 ? 1 / Math.max(0.55, camera.aspect) * 0.72 : 1;
      const dist = (3.15 + 0.16 * Math.sin(t * 0.11) - frame.energy * 0.12) * portraitBoost;
      const camY = -0.22 + 0.14 * Math.sin(t * 0.07);

      camera.position.set(
        Math.sin(orbitAngle) * dist,
        camY,
        Math.cos(orbitAngle) * dist,
      );
      camera.lookAt(0, 0.04, 0);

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
        layer.mat.dispose();
      }
      if (composer) composer.dispose();
      renderer.dispose();
    };
  }, [sculpture, captureRef]);

  return (
    <canvas
      ref={canvasRef}
      className={className ?? "fixed inset-0 h-full w-full block bg-[#030407]"}
    />
  );
}
