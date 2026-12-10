import { createClient } from "npm:@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const Q = 1000;
const TOPIC = "glow";
const EVENT = "pts";

type ShapeName = "spiral" | "helix" | "wave" | "heart";

function clamp(v: number, min: number, max: number): number {
  return v < min ? min : v > max ? max : v;
}

function resolveApiKey(): string {
  const direct =
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ??
    Deno.env.get("SUPABASE_ANON_KEY");
  if (direct) return direct;

  for (const envName of ["SUPABASE_SECRET_KEYS", "SUPABASE_PUBLISHABLE_KEYS"]) {
    const raw = Deno.env.get(envName);
    if (!raw) continue;
    try {
      const parsed = JSON.parse(raw) as Record<string, string>;
      const first = Object.values(parsed).find(
        (v) => typeof v === "string" && v.length > 0,
      );
      if (first) return first;
    } catch {
      if (raw.startsWith("sb_")) return raw;
    }
  }
  return "";
}

function generateShapePoints(shape: ShapeName, count: number): number[] {
  const n = clamp(Math.floor(count), 12, 100);
  const yaw = Math.random() * Math.PI * 2;
  const cosY = Math.cos(yaw);
  const sinY = Math.sin(yaw);
  const out: number[] = [];

  for (let i = 0; i < n; i++) {
    const t = i / (n - 1);
    let x = 0;
    let y = 0;
    let z = 0;

    if (shape === "spiral") {
      const phi = (t - 0.5) * Math.PI * 0.85;
      const theta = t * Math.PI * 6;
      const r = 0.86;
      x = r * Math.cos(phi) * Math.cos(theta);
      y = r * Math.sin(phi);
      z = r * Math.cos(phi) * Math.sin(theta);
    } else if (shape === "helix") {
      const theta = t * Math.PI * 6;
      const r = 0.52 + 0.2 * Math.sin(t * Math.PI);
      x = r * Math.cos(theta);
      y = (t - 0.5) * 1.55;
      z = r * Math.sin(theta);
    } else if (shape === "wave") {
      const theta = t * Math.PI * 2.5;
      const r = 0.84;
      const lat = 0.45 * Math.sin(theta * 3);
      x = r * Math.cos(lat) * Math.cos(theta);
      y = r * Math.sin(lat);
      z = r * Math.cos(lat) * Math.sin(theta);
    } else {
      // 3D heart curve normalized inside radius 0.85
      const a = t * Math.PI * 2;
      const hx = 16 * Math.pow(Math.sin(a), 3);
      const hy =
        13 * Math.cos(a) -
        5 * Math.cos(2 * a) -
        2 * Math.cos(3 * a) -
        Math.cos(4 * a);
      const hz = 4.2 * Math.sin(2 * a);
      x = hx / 20;
      y = (hy + 2) / 20;
      z = hz / 20;
    }

    // Rotate randomly around Y so concurrent curl strokes layer beautifully
    const rx = x * cosY + z * sinY;
    const ry = y;
    const rz = -x * sinY + z * cosY;
    const w = 0.65 + 0.35 * Math.sin(t * Math.PI);

    out.push(
      clamp(Math.round(rx * Q), -Q, Q),
      clamp(Math.round(ry * Q), -Q, Q),
      clamp(Math.round(rz * Q), -Q, Q),
      clamp(Math.round(w * Q), 0, Q),
    );
  }

  return out;
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  if (req.method !== "POST") {
    return Response.json(
      { error: "Use POST with {\"shape\":\"spiral|helix|wave|heart\",\"color\":0..7}" },
      { status: 405, headers: corsHeaders },
    );
  }

  let body: Record<string, unknown> = {};
  try {
    body = (await req.json()) as Record<string, unknown>;
  } catch {
    body = {};
  }

  const rawShape = String(body.shape ?? "spiral").toLowerCase();
  const shape: ShapeName =
    rawShape === "helix" || rawShape === "wave" || rawShape === "heart"
      ? rawShape
      : "spiral";

  const rawColor =
    typeof body.color === "number" && Number.isInteger(body.color)
      ? body.color
      : Math.floor(Math.random() * 8);
  const color = clamp(rawColor, 0, 7);

  const count =
    typeof body.points === "number" && Number.isFinite(body.points)
      ? body.points
      : 90;

  const p = generateShapePoints(shape, count);
  const u = `c${crypto.randomUUID().replace(/-/g, "").slice(0, 7)}`;
  const q = 1;

  const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? "";
  const apiKey = resolveApiKey();
  if (!supabaseUrl || !apiKey) {
    return Response.json(
      { error: "Missing Supabase function environment configuration" },
      { status: 500, headers: corsHeaders },
    );
  }

  const supabase = createClient(supabaseUrl, apiKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  const row = { u, c: color, q, p, s: "curl" as const };
  const { error } = await supabase.from("strokes").insert(row);
  if (error) {
    return Response.json(
      { error: error.message },
      { status: 500, headers: corsHeaders },
    );
  }

  // Also push over Realtime REST so /screen sees it immediately (screens still pick up by poll)
  const channel = supabase.channel(TOPIC);
  await channel.httpSend(EVENT, row).catch(() => {});

  return Response.json(
    {
      ok: true,
      u,
      shape,
      color,
      points: p.length / 4,
    },
    { status: 200, headers: corsHeaders },
  );
});
