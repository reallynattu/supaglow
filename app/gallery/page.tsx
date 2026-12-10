"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { DitherField } from "@/components/DitherField";
import { supabase } from "@/lib/supabase";

type SnapshotItem = {
  name: string;
  url: string;
  createdAt: string | null;
  edition: number;
};

async function listSnapshots(): Promise<SnapshotItem[]> {
  const { data, error } = await supabase.storage.from("snapshots").list("", {
    limit: 100,
    sortBy: { column: "created_at", order: "desc" },
  });
  if (error) throw new Error(error.message);

  const files = (data ?? []).filter(
    (f) => f.id !== null && !f.name.startsWith("."),
  );
  return files.map((file, idx) => ({
    name: file.name,
    url: supabase.storage.from("snapshots").getPublicUrl(file.name).data
      .publicUrl,
    createdAt: file.created_at ?? null,
    edition: files.length - idx,
  }));
}

/** Never rejects: a failed listing comes back as the Error. */
function loadSnapshots(): Promise<SnapshotItem[] | Error> {
  return listSnapshots()
    .then(fillForDemo)
    .catch((err: unknown) =>
      err instanceof Error ? err : new Error("Unable to load snapshots"),
    );
}

/** `/gallery?demo=12` repeats the real editions until the wall has 12 plates. */
function fillForDemo(items: SnapshotItem[]): SnapshotItem[] {
  const want = Number.parseInt(
    new URLSearchParams(window.location.search).get("demo") ?? "",
    10,
  );
  if (!Number.isFinite(want) || want <= items.length || items.length === 0) {
    return items;
  }
  return Array.from({ length: Math.min(want, 100) }, (_, i) => ({
    ...items[i % items.length],
    name: `demo-${i}-${items[i % items.length].name}`,
    edition: Math.min(want, 100) - i,
  }));
}

function editionNumber(item: SnapshotItem) {
  return String(item.edition).padStart(2, "0");
}

function frozenAt(item: SnapshotItem) {
  if (!item.createdAt) return "";
  return new Date(item.createdAt).toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

const focusRing =
  "outline-offset-4 outline-(--ink) focus-visible:outline-2";

function Plate({
  item,
  featured = false,
}: {
  item: SnapshotItem;
  featured?: boolean;
}) {
  return (
    <a
      data-plate={item.edition}
      href={item.url}
      target="_blank"
      rel="noopener noreferrer"
      className={`group block aspect-video overflow-hidden bg-(--plate) ${focusRing} ${
        featured ? "rounded-[28px]" : "rounded-[20px]"
      }`}
    >
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img
        src={item.url}
        alt={`Afterglow No. ${editionNumber(item)}`}
        loading={featured ? "eager" : "lazy"}
        className="h-full w-full object-cover transition-transform duration-700 ease-[cubic-bezier(0.16,1,0.3,1)] group-hover:scale-[1.025]"
      />
    </a>
  );
}

export default function GalleryPage() {
  const [items, setItems] = useState<SnapshotItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const settle = useCallback((result: SnapshotItem[] | Error) => {
    if (result instanceof Error) {
      setErrorMsg(result.message);
    } else {
      setItems(result);
      setErrorMsg(null);
    }
    setLoading(false);
    setRefreshing(false);
  }, []);

  useEffect(() => {
    void loadSnapshots().then(settle);
  }, [settle]);

  const handleRefresh = useCallback(() => {
    setRefreshing(true);
    void loadSnapshots().then(settle);
  }, [settle]);

  const [latest, ...earlier] = items;

  return (
    <main className="relative min-h-[100dvh] overflow-x-clip">
      <DitherField />

      <div className="relative z-10 mx-auto max-w-[1240px] px-5 pb-28 sm:px-10">
        <nav className="flex items-center justify-between py-6 text-xs uppercase tracking-[0.2em] sm:py-8">
          <span className="font-semibold tracking-[0.28em] text-(--ink)">
            Supaglow
          </span>
          <div className="flex items-center gap-5 text-(--ink-soft)">
            <Link
              href="/screen"
              className={`rounded-sm transition-colors hover:text-(--ink) ${focusRing}`}
            >
              Big screen
            </Link>
            <Link
              href="/"
              className={`rounded-sm transition-colors hover:text-(--ink) ${focusRing}`}
            >
              Home
            </Link>
          </div>
        </nav>

        <header className="relative items-end gap-x-8 pt-[48vw] pb-12 sm:grid sm:grid-cols-[minmax(0,1fr)_auto] sm:pt-6 sm:pb-16">
          <div
            data-orb
            className="absolute -top-6 right-[-12vw] aspect-square w-[54vw] sm:static sm:order-2 sm:w-[clamp(240px,33vw,450px)]"
          />

          <div>
            <p className="text-xs font-medium uppercase tracking-[0.24em] text-(--ink-soft)">
              Gallery · Seoul · 10 Dec 2026
            </p>
            <h1 className="afterglow-display mt-3 text-[19vw] font-semibold sm:text-[clamp(4.5rem,13vw,11.5rem)] leading-[0.9] tracking-[-0.045em] text-(--ink)">
              Afterglow
            </h1>
            <p className="mt-6 max-w-[34ch] text-base text-(--ink-deep) sm:text-lg">
              Moments the room froze mid-glow, kept as numbered editions.
            </p>

            <div className="mt-7 flex items-center gap-4 text-xs uppercase tracking-[0.18em]">
              <button
                type="button"
                onClick={handleRefresh}
                disabled={loading || refreshing}
                className={`rounded-full border border-(--ink-line) px-4 py-2 font-medium text-(--ink) transition-colors hover:border-(--ink) hover:bg-(--ink) hover:text-(--milk) disabled:pointer-events-none disabled:opacity-60 ${focusRing}`}
              >
                {refreshing ? "Refreshing…" : "Refresh"}
              </button>
              {!loading && !errorMsg && items.length > 0 && (
                <span className="text-(--ink-soft)">
                  {items.length} {items.length === 1 ? "edition" : "editions"}
                </span>
              )}
            </div>
          </div>
        </header>

        {loading ? (
          <div>
            <div
              data-plate
              className="plate-wait aspect-video rounded-[28px] bg-(--ink)/10"
            />
            <p className="mt-5 text-xs uppercase tracking-[0.2em] text-(--ink-soft)">
              Loading editions…
            </p>
          </div>
        ) : errorMsg ? (
          <div className="max-w-xl border-t border-(--ink-line) pt-6">
            <p className="afterglow-display text-3xl font-medium tracking-[-0.02em] text-(--ink)">
              The gallery didn’t load.
            </p>
            <p className="mt-2 text-sm text-(--ink-soft)">
              {errorMsg}. Check the connection, then refresh.
            </p>
          </div>
        ) : !latest ? (
          <div className="max-w-xl border-t border-(--ink-line) pt-6">
            <p className="afterglow-display text-3xl font-medium tracking-[-0.02em] text-(--ink)">
              Nothing frozen yet.
            </p>
            <p className="mt-2 text-(--ink-deep)">
              Open the{" "}
              <Link
                href="/screen"
                className={`rounded-sm font-medium text-(--ink) underline decoration-(--ink-line) underline-offset-4 hover:decoration-(--ink) ${focusRing}`}
              >
                big screen
              </Link>{" "}
              and press{" "}
              <kbd className="rounded-md border border-(--ink-line) px-1.5 py-0.5 font-mono text-xs text-(--ink)">
                F
              </kbd>{" "}
              to freeze the sculpture as edition No. 01.
            </p>
          </div>
        ) : (
          <>
            <article className="plate-in">
              <Plate item={latest} featured />
              <div className="mt-5 flex items-end justify-between gap-6 sm:mt-6">
                <div className="flex items-end gap-4 sm:gap-5">
                  <span className="afterglow-dot text-[clamp(3.25rem,8vw,6rem)] font-black leading-[0.74] text-(--ink)">
                    {editionNumber(latest)}
                  </span>
                  <div className="space-y-1 text-xs uppercase tracking-[0.18em]">
                    <div className="font-medium text-(--ink)">
                      Latest edition
                    </div>
                    <div className="tabular-nums text-(--ink-soft)">
                      {frozenAt(latest)}
                    </div>
                  </div>
                </div>
                <a
                  href={`${latest.url}?download`}
                  className={`rounded-full bg-(--ink) px-5 py-2.5 text-xs font-medium uppercase tracking-[0.18em] text-(--milk) transition-colors hover:bg-(--ink-deep) ${focusRing}`}
                >
                  Save
                </a>
              </div>
            </article>

            {earlier.length > 0 && (
              <section className="mt-24 sm:mt-28">
                <h2 className="text-xs font-medium uppercase tracking-[0.24em] text-(--ink-soft)">
                  Earlier
                </h2>
                <div className="mt-6 grid gap-x-[clamp(1.75rem,4vw,3.25rem)] gap-y-12 sm:grid-cols-2 lg:grid-cols-3 lg:pb-12">
                  {earlier.map((item, i) => (
                    <article
                      key={item.name}
                      className="plate-in lg:[&:nth-child(3n+2)]:translate-y-12"
                      style={{ animationDelay: `${Math.min(i, 8) * 70 + 120}ms` }}
                    >
                      <Plate item={item} />
                      <div className="mt-4 flex items-end justify-between gap-4">
                        <div className="flex items-end gap-3">
                          <span className="afterglow-dot text-5xl font-black leading-[0.74] text-(--ink)">
                            {editionNumber(item)}
                          </span>
                          <span className="text-xs tabular-nums tracking-[0.12em] text-(--ink-soft)">
                            {frozenAt(item)}
                          </span>
                        </div>
                        <a
                          href={`${item.url}?download`}
                          aria-label={`Save edition ${editionNumber(item)}`}
                          className={`rounded-full border border-(--ink-line) px-3.5 py-1.5 text-[11px] font-medium uppercase tracking-[0.16em] text-(--ink) transition-colors hover:border-(--ink) hover:bg-(--ink) hover:text-(--milk) ${focusRing}`}
                        >
                          Save
                        </a>
                      </div>
                    </article>
                  ))}
                </div>
              </section>
            )}

            <p className="mt-24 border-t border-(--ink-line) pt-5 text-xs uppercase tracking-[0.2em] text-(--ink-soft)">
              Press{" "}
              <kbd className="rounded-md border border-(--ink-line) px-1.5 py-0.5 font-mono text-(--ink)">
                F
              </kbd>{" "}
              on the{" "}
              <Link
                href="/screen"
                className={`rounded-sm text-(--ink) underline decoration-(--ink-line) underline-offset-4 hover:decoration-(--ink) ${focusRing}`}
              >
                big screen
              </Link>{" "}
              to freeze the next edition
            </p>
          </>
        )}
      </div>
    </main>
  );
}
