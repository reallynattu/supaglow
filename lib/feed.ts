import {
  BATCH_MS,
  EVENT,
  EVENT_PING,
  TOPIC,
  isValidBatch,
  type Batch,
  type BatchSource,
} from "./protocol";
import type { Sculpture } from "./sculpture";
import { supabase } from "./supabase";

type StrokeRow = {
  id: number;
  u: string;
  c: number;
  q: number;
  p: number[];
  s: BatchSource;
};

export type FeedController = {
  loadHistory(): Promise<number>;
  startPolling(intervalMs?: number): () => void;
  subscribeLive(): () => void;
  getCursor(): number;
};

/**
 * Unified data feed for /screen (history + live + poll) and / (history + poll only).
 * All paths flow into sculpture.ingest(), deduped by per-user sequence number q.
 */
export function createFeed(sculpture: Sculpture): FeedController {
  let cursor = 0;
  let pollingInFlight = false;

  async function loadHistory(): Promise<number> {
    const pages: StrokeRow[] = [];
    const pageSize = 1000;

    for (let page = 0; page < 4; page++) {
      const from = page * pageSize;
      const to = from + pageSize - 1;
      const { data, error } = await supabase
        .from("strokes")
        .select("id,u,c,q,p,s")
        .order("id", { ascending: false })
        .range(from, to);

      if (error || !data || data.length === 0) break;

      for (let i = 0; i < data.length; i++) {
        pages.push(data[i] as StrokeRow);
      }
      if (data.length < pageSize) break;
    }

    if (pages.length === 0) return 0;

    for (let i = 0; i < pages.length; i++) {
      if (pages[i].id > cursor) cursor = pages[i].id;
    }

    // Reverse newest-first -> oldest-first so ribbons reconstruct in chronological order
    pages.reverse();
    for (let i = 0; i < pages.length; i++) {
      const row = pages[i];
      if (isValidBatch(row)) {
        sculpture.ingest(row, { instant: true });
      }
    }

    return pages.length;
  }

  async function pollOnce() {
    if (pollingInFlight) return;
    pollingInFlight = true;
    try {
      const { data, error } = await supabase
        .from("strokes")
        .select("id,u,c,q,p,s")
        .gt("id", cursor)
        .order("id", { ascending: true })
        .limit(1000);

      if (error || !data || data.length === 0) return;

      for (let i = 0; i < data.length; i++) {
        const row = data[i] as StrokeRow;
        if (row.id > cursor) cursor = row.id;
        if (isValidBatch(row)) {
          sculpture.ingest(row);
        }
      }
    } catch {
      // Network hiccup; retry on next poll tick
    } finally {
      pollingInFlight = false;
    }
  }

  function startPolling(intervalMs = 2000): () => void {
    const id = window.setInterval(pollOnce, intervalMs);
    return () => window.clearInterval(id);
  }

  function subscribeLive(): () => void {
    const channel = supabase
      .channel(TOPIC, {
        config: {
          broadcast: { self: false },
        },
      })
      .on("broadcast", { event: EVENT }, ({ payload }) => {
        if (isValidBatch(payload)) {
          sculpture.ingest(payload);
        }
      })
      .on("broadcast", { event: EVENT_PING }, ({ payload }) => {
        if (payload && typeof payload.u === "string" && payload.u.length > 0) {
          sculpture.ping(payload.u);
        }
      })
      .subscribe((status) => {
        if (status === "SUBSCRIBED") {
          void pollOnce();
        }
      });

    return () => {
      void supabase.removeChannel(channel);
    };
  }

  return {
    loadHistory,
    startPolling,
    subscribeLive,
    getCursor: () => cursor,
  };
}

export type StrokeSender = {
  sendBatch(batch: Batch): Promise<void>;
  sendPing(u: string): Promise<void>;
  getBatchMs(): number;
  destroy(): void;
};

/**
 * REST-only sender for phones (/draw) and desktop mouse (/).
 * NEVER calls channel.subscribe(), so zero WebSockets are opened by senders.
 * Automatically doubles batch interval on HTTP 429 (up to 4000ms) and halves back after 20 clean sends.
 */
export function createStrokeSender(): StrokeSender {
  const channel = supabase.channel(TOPIC);
  let batchMs = BATCH_MS;
  let cleanStreak = 0;

  function isRateLimitError(err: unknown): boolean {
    if (!err) return false;
    const msg =
      err instanceof Error
        ? err.message
        : typeof err === "object" && "message" in err
          ? String((err as { message: unknown }).message)
          : String(err);
    const lower = msg.toLowerCase();
    return (
      lower.includes("429") ||
      lower.includes("too many") ||
      lower.includes("rate limit")
    );
  }

  function noteRateLimit() {
    batchMs = Math.min(4000, batchMs * 2);
    cleanStreak = 0;
  }

  function noteClean() {
    cleanStreak += 1;
    if (cleanStreak >= 20 && batchMs > BATCH_MS) {
      batchMs = Math.max(BATCH_MS, Math.floor(batchMs / 2));
      cleanStreak = 0;
    }
  }

  async function sendBatch(batch: Batch): Promise<void> {
    let hit429 = false;

    const broadcastPromise = channel.httpSend(EVENT, batch).catch((err) => {
      if (isRateLimitError(err)) hit429 = true;
    });

    const insertPromise = supabase
      .from("strokes")
      .insert({
        u: batch.u,
        c: batch.c,
        q: batch.q,
        p: batch.p,
        s: batch.s ?? "phone",
      })
      .then(({ error, status }) => {
        if (status === 429 || (error && isRateLimitError(error))) {
          hit429 = true;
        }
      });

    await Promise.allSettled([broadcastPromise, insertPromise]);

    if (hit429) {
      noteRateLimit();
    } else {
      noteClean();
    }
  }

  async function sendPing(u: string): Promise<void> {
    try {
      await channel.httpSend(EVENT_PING, { u });
    } catch (err) {
      if (isRateLimitError(err)) noteRateLimit();
    }
  }

  function destroy() {
    void supabase.removeChannel(channel);
  }

  return {
    sendBatch,
    sendPing,
    getBatchMs: () => batchMs,
    destroy,
  };
}
