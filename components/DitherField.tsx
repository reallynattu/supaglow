"use client";

import { useEffect, useRef } from "react";
import { PALETTE } from "@/lib/protocol";

/**
 * Full-viewport backdrop for the gallery: a milky lilac haze, the light
 * sculpture still glowing in the corner of the header, and a two-colour glow
 * around every plate, all pushed through an ordered (Bayer) dither with the
 * red and blue channels pulled apart.
 *
 * The field reads the page instead of being told about it:
 *   [data-orb]         the box the sculpture is inscribed in
 *   [data-plate="n"]   each picture that should glow (brighter on hover);
 *                      n picks its pair of palette colours
 */

const MAX_PLATES = 12;

const RGB = PALETTE.map((hex) => [
  parseInt(hex.slice(1, 3), 16) / 255,
  parseInt(hex.slice(3, 5), 16) / 255,
  parseInt(hex.slice(5, 7), 16) / 255,
]);

const f = (n: number) => n.toFixed(4);

// One wavy loop per palette colour, stacked up the ball at different tilts.
const RIBBONS = RGB.map(([r, g, b], i) => {
  const lean = 0.1 + 0.22 * (((i * 37) % 10) / 10);
  const az = i * 2.4;
  const nx = Math.sin(az) * lean;
  const nz = Math.cos(az) * lean;
  const len = Math.hypot(nx, 1, nz);
  const h = -0.74 + ((i * 3) % 8) * (1.48 / 7);
  const args = `vec3(${f(nx / len)}, ${f(1 / len)}, ${f(nz / len)}), ${f(h)}, ${f(i * 1.7)}, vec3(${f(r)}, ${f(g)}, ${f(b)})`;
  return `  L += ribbon(F, ${args}) + 0.3 * ribbon(B, ${args});`;
}).join("\n");

const VERT = `
attribute vec2 aPos;
void main() {
  gl_Position = vec4(aPos, 0.0, 1.0);
}
`;

const FRAG = `
precision highp float;

uniform vec2 uRes;      // canvas pixels
uniform float uCell;    // CSS pixels per canvas pixel
uniform float uTime;
uniform float uScroll;  // CSS pixels
uniform vec3 uOrb;      // centre x, centre y, radius (CSS pixels)
uniform vec2 uSpin;     // yaw, tilt (radians)
uniform float uPulse;
uniform vec4 uRects[${MAX_PLATES}]; // centre x, centre y, half width, half height
uniform float uGain[${MAX_PLATES}];
uniform vec3 uLeft[${MAX_PLATES}];
uniform vec3 uRight[${MAX_PLATES}];

const vec3 MILK  = vec3(0.929, 0.890, 0.984);
const vec3 BLUSH = vec3(0.992, 0.910, 0.965);
const vec3 PERI  = vec3(0.850, 0.855, 1.000);
const vec3 NIGHT = vec3(0.024, 0.020, 0.075);
const vec3 DUSK  = vec3(0.120, 0.060, 0.420);

float bayer2(vec2 a) {
  a = floor(a);
  return fract(a.x / 2.0 + a.y * a.y * 0.75);
}
float bayer4(vec2 a) { return bayer2(0.5 * a) * 0.25 + bayer2(a); }
float bayer8(vec2 a) { return bayer4(0.5 * a) * 0.25 + bayer2(a); }

vec3 haze(vec2 p) {
  vec2 q = p / (uRes.y * uCell);
  q.y += uScroll * 0.00022;
  float t = uTime * 0.05;
  float a = sin(q.x * 2.1 + t * 1.3 + sin(q.y * 1.7 - t) * 1.2);
  float b = sin(q.y * 2.6 - t * 1.1 + sin(q.x * 1.3 + t * 0.7) * 1.5);
  float curtain = sin(q.x * 7.0 + sin(q.y * 1.2 + t) * 0.8);
  vec3 c = mix(MILK, BLUSH, smoothstep(-0.6, 0.9, a));
  c = mix(c, PERI, smoothstep(-0.2, 1.0, b) * 0.7);
  return c + curtain * 0.014;
}

mat2 rot(float a) {
  float s = sin(a);
  float c = cos(a);
  return mat2(c, -s, s, c);
}

// Light from one loop, at a point P on the unit ball.
vec3 ribbon(vec3 P, vec3 n, float h, float phase, vec3 col) {
  float wave = (0.06 + 0.05 * uPulse) * sin(5.0 * atan(P.z, P.x) + phase + uTime * 0.7);
  float d = abs(dot(P, n) - h - wave);
  float core = exp(-d / 0.011);
  float glow = exp(-d / 0.04) * 0.9 + exp(-d / 0.15) * 0.12;
  return col * glow + vec3(core) * 0.65;
}

vec3 sculpture(vec2 e) {
  float z = sqrt(max(1.0 - dot(e, e), 0.0));
  vec3 F = vec3(e, z);
  vec3 B = vec3(e, -z);
  mat2 tilt = rot(uSpin.y);
  mat2 yaw = rot(uSpin.x);
  F.yz = tilt * F.yz;
  B.yz = tilt * B.yz;
  F.xz = yaw * F.xz;
  B.xz = yaw * B.xz;
  vec3 L = vec3(0.0);
${RIBBONS}
  // roll off instead of clipping where loops cross
  return 1.0 - exp(-L * (1.1 + 0.9 * uPulse));
}

vec3 scene(vec2 p) {
  vec3 c = haze(p);

  // Plates: each one glows in its own pair of colours, left to right.
  for (int i = 0; i < ${MAX_PLATES}; i++) {
    vec4 rc = uRects[i];
    if (rc.z <= 0.0) continue;
    float g = uGain[i];
    float rad = min(28.0, rc.w * 0.2);
    vec2 d = abs(p - rc.xy) - rc.zw + rad;
    float sd = max(length(max(d, 0.0)) + min(max(d.x, d.y), 0.0) - rad, 0.0);
    float spread = 30.0 + 30.0 * g;
    float glow = exp(-sd / spread) * 0.7 + exp(-sd / (spread * 0.25)) * 0.3;
    float sx = (p.x - rc.x) / rc.z;
    vec3 hc = mix(uLeft[i], uRight[i], smoothstep(-0.85, 0.85, sx));
    c = mix(c, hc, glow * (0.7 + 0.3 * g));
  }

  // The sculpture: a ball of night with the room's ribbons still lit on it.
  float R = uOrb.z;
  vec2 e = (p - uOrb.xy) / max(R, 1.0) * vec2(1.0, -1.0);
  float r = length(e);
  if (R > 1.0 && r < 2.2) {
    // colour spilling off the ball onto the haze
    float a = atan(e.y, e.x);
    vec3 spill = 0.5 + 0.5 * cos(a + uTime * 0.25 + vec3(0.0, 2.1, 4.2));
    spill = mix(spill, vec3(1.0, 0.75, 0.95), 0.35);
    c = mix(c, spill, exp(-max(r - 0.92, 0.0) * 3.6) * (0.5 + 0.3 * uPulse));

    if (r < 1.0) {
      vec3 ball = mix(NIGHT, DUSK, pow(r, 4.0)) + sculpture(e);
      c = mix(c, ball, smoothstep(1.0, 0.86, r));
    }
  }

  return c;
}

void main() {
  vec2 fc = gl_FragCoord.xy;
  vec2 p = vec2(fc.x, uRes.y - fc.y) * uCell;

  vec3 mid = scene(p);
  float hi = max(mid.r, max(mid.g, mid.b));
  float sat = hi - min(mid.r, min(mid.g, mid.b));
  // strongest where the colour is saturated or the field goes dark
  float amt = max(smoothstep(0.1, 0.55, sat), smoothstep(0.8, 0.35, hi));

  // Pull red and blue apart, further where the colour is strongest.
  vec2 off = vec2(mix(1.0, 6.0, amt), 0.0);
  vec3 c = vec3(scene(p - off).r, mid.g, scene(p + off).b);

  // Fine steps in the pale haze, chunky ones in colour and shadow.
  float levels = mix(22.0, 3.0, amt);
  float th = bayer8(fc) - 0.5 + 1.0 / 128.0;
  c = floor(c * levels + th + 0.5) / levels;

  gl_FragColor = vec4(clamp(c, 0.0, 1.0), 1.0);
}
`;

function compile(gl: WebGLRenderingContext, type: number, src: string) {
  const shader = gl.createShader(type);
  if (!shader) return null;
  gl.shaderSource(shader, src);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    console.warn("DitherField shader:", gl.getShaderInfoLog(shader));
    gl.deleteShader(shader);
    return null;
  }
  return shader;
}

function setup(gl: WebGLRenderingContext) {
  const vs = compile(gl, gl.VERTEX_SHADER, VERT);
  const fs = compile(gl, gl.FRAGMENT_SHADER, FRAG);
  if (!vs || !fs) return null;

  const program = gl.createProgram();
  gl.attachShader(program, vs);
  gl.attachShader(program, fs);
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    console.warn("DitherField program:", gl.getProgramInfoLog(program));
    return null;
  }
  gl.useProgram(program);

  const buffer = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
  gl.bufferData(
    gl.ARRAY_BUFFER,
    new Float32Array([-1, -1, 3, -1, -1, 3]),
    gl.STATIC_DRAW,
  );
  const aPos = gl.getAttribLocation(program, "aPos");
  gl.enableVertexAttribArray(aPos);
  gl.vertexAttribPointer(aPos, 2, gl.FLOAT, false, 0, 0);

  const u = (name: string) => gl.getUniformLocation(program, name);
  return {
    res: u("uRes"),
    cell: u("uCell"),
    time: u("uTime"),
    scroll: u("uScroll"),
    orb: u("uOrb"),
    spin: u("uSpin"),
    pulse: u("uPulse"),
    rects: u("uRects"),
    gain: u("uGain"),
    left: u("uLeft"),
    right: u("uRight"),
  };
}

export function DitherField() {
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    const gl = canvas.getContext("webgl", {
      antialias: false,
      alpha: false,
      powerPreference: "low-power",
    });
    if (!gl) return;

    let uniforms = setup(gl);
    if (!uniforms) return;

    const still = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

    let cell = 1;
    let viewW = 0;
    let viewH = 0;

    const resize = () => {
      const dpr = window.devicePixelRatio || 1;
      // One dither cell is a whole number of device pixels, so the grain stays even.
      const devicePx = dpr >= 3 ? 4 : dpr >= 2 ? 3 : 2;
      cell = devicePx / dpr;
      viewW = window.innerWidth;
      viewH = window.innerHeight;
      canvas.width = Math.ceil(viewW / cell);
      canvas.height = Math.ceil(viewH / cell);
      canvas.style.width = `${canvas.width * cell}px`;
      canvas.style.height = `${canvas.height * cell}px`;
      gl.viewport(0, 0, canvas.width, canvas.height);
    };
    resize();
    window.addEventListener("resize", resize);

    // The pointer turns the sculpture; -1..1 across the viewport, 0 at rest.
    let targetX = 0;
    let targetY = 0;
    let pointerX = 0;
    let pointerY = 0;
    let pulse = 0;
    let orbX = 0;
    let orbY = 0;
    let orbR = 0;

    const onPointerMove = (e: PointerEvent) => {
      if (e.pointerType !== "mouse" || still) return;
      targetX = (e.clientX / viewW) * 2 - 1;
      targetY = (e.clientY / viewH) * 2 - 1;
    };
    const onPointerDown = (e: PointerEvent) => {
      if (still || orbR <= 0) return;
      if (Math.hypot(e.clientX - orbX, e.clientY - orbY) < orbR) pulse = 1;
    };
    window.addEventListener("pointermove", onPointerMove, { passive: true });
    window.addEventListener("pointerdown", onPointerDown, { passive: true });

    const onLost = (e: Event) => e.preventDefault();
    const onRestored = () => {
      uniforms = setup(gl);
      resize();
    };
    canvas.addEventListener("webglcontextlost", onLost);
    canvas.addEventListener("webglcontextrestored", onRestored);

    const rects = new Float32Array(MAX_PLATES * 4);
    const gains = new Float32Array(MAX_PLATES);
    const lefts = new Float32Array(MAX_PLATES * 3);
    const rights = new Float32Array(MAX_PLATES * 3);
    const gainByPlate = new WeakMap<Element, number>();

    const start = performance.now();
    let last = start;
    let raf = 0;

    const frame = (now: number) => {
      raf = requestAnimationFrame(frame);
      if (!uniforms || gl.isContextLost()) return;

      const dt = Math.min((now - last) / 1000, 0.1);
      last = now;
      const ease = 1 - Math.exp(-dt * 5);

      const orbEl = document.querySelector("[data-orb]");
      if (orbEl) {
        const b = orbEl.getBoundingClientRect();
        orbX = b.left + b.width / 2;
        orbY = b.top + b.height / 2;
        orbR = Math.min(b.width, b.height) * 0.42;
      } else {
        orbR = 0;
      }

      pointerX += (targetX - pointerX) * ease;
      pointerY += (targetY - pointerY) * ease;
      pulse *= Math.exp(-dt * 3);

      rects.fill(0);
      gains.fill(0);
      let n = 0;
      for (const el of document.querySelectorAll("[data-plate]")) {
        const b = el.getBoundingClientRect();
        const want = !still && el.matches(":hover, :focus-visible") ? 1 : 0;
        const gain = (gainByPlate.get(el) ?? 0) * (1 - ease) + want * ease;
        gainByPlate.set(el, gain);
        if (n >= MAX_PLATES || b.width === 0) continue;
        if (b.bottom < -90 || b.top > viewH + 90) continue;
        rects[n * 4] = b.left + b.width / 2;
        rects[n * 4 + 1] = b.top + b.height / 2;
        rects[n * 4 + 2] = b.width / 2;
        rects[n * 4 + 3] = b.height / 2;
        gains[n] = gain;
        const pair = Number((el as HTMLElement).dataset.plate) || 0;
        lefts.set(RGB[pair % RGB.length], n * 3);
        rights.set(RGB[(pair + 1) % RGB.length], n * 3);
        n++;
      }

      gl.uniform2f(uniforms.res, canvas.width, canvas.height);
      gl.uniform1f(uniforms.cell, cell);
      const t = still ? 12 : (now - start) / 1000;
      gl.uniform1f(uniforms.time, t);
      gl.uniform1f(uniforms.scroll, window.scrollY);
      gl.uniform3f(uniforms.orb, orbX, orbY, orbR);
      gl.uniform2f(uniforms.spin, t * 0.28 + pointerX * 1.1, 0.42 + pointerY * 0.45);
      gl.uniform1f(uniforms.pulse, pulse);
      gl.uniform4fv(uniforms.rects, rects);
      gl.uniform1fv(uniforms.gain, gains);
      gl.uniform3fv(uniforms.left, lefts);
      gl.uniform3fv(uniforms.right, rights);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    };
    raf = requestAnimationFrame(frame);

    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener("resize", resize);
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerdown", onPointerDown);
      canvas.removeEventListener("webglcontextlost", onLost);
      canvas.removeEventListener("webglcontextrestored", onRestored);
    };
  }, []);

  return (
    <div
      aria-hidden
      className="pointer-events-none fixed inset-0 z-0 overflow-hidden"
    >
      <canvas ref={canvasRef} className="block [image-rendering:pixelated]" />
    </div>
  );
}
