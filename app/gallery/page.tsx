"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { supabase } from "@/lib/supabase";

type SnapshotItem = {
  name: string;
  url: string;
  createdAt: string | null;
  edition: number;
};

export default function GalleryPage() {
  const [items, setItems] = useState<SnapshotItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const fetchSnapshots = useCallback(async () => {
    try {
      const { data, error } = await supabase.storage
        .from("snapshots")
        .list("", {
          limit: 100,
          sortBy: { column: "created_at", order: "desc" },
        });

      if (error) {
        setErrorMsg(error.message);
        setItems([]);
        return;
      }

      const files = (data ?? []).filter(
        (f) => f.id !== null && !f.name.startsWith("."),
      );
      const total = files.length;

      const mapped: SnapshotItem[] = files.map((file, idx) => {
        const { data: pub } = supabase.storage
          .from("snapshots")
          .getPublicUrl(file.name);
        return {
          name: file.name,
          url: pub.publicUrl,
          createdAt: file.created_at ?? null,
          edition: total - idx,
        };
      });

      setErrorMsg(null);
      setItems(mapped);
    } catch {
      setErrorMsg("Unable to load snapshots");
    } finally {
      setLoading(false);
    }
  }, []);

  const handleRefresh = useCallback(() => {
    setLoading(true);
    void fetchSnapshots();
  }, [fetchSnapshots]);

  useEffect(() => {
    let active = true;
    supabase.storage
      .from("snapshots")
      .list("", {
        limit: 100,
        sortBy: { column: "created_at", order: "desc" },
      })
      .then(({ data, error }) => {
        if (!active) return;
        if (error) {
          setErrorMsg(error.message);
          setItems([]);
          setLoading(false);
          return;
        }
        const files = (data ?? []).filter(
          (f) => f.id !== null && !f.name.startsWith("."),
        );
        const total = files.length;
        const mapped: SnapshotItem[] = files.map((file, idx) => {
          const { data: pub } = supabase.storage
            .from("snapshots")
            .getPublicUrl(file.name);
          return {
            name: file.name,
            url: pub.publicUrl,
            createdAt: file.created_at ?? null,
            edition: total - idx,
          };
        });
        setErrorMsg(null);
        setItems(mapped);
        setLoading(false);
      })
      .catch(() => {
        if (!active) return;
        setErrorMsg("Unable to load snapshots");
        setLoading(false);
      });
    return () => {
      active = false;
    };
  }, []);

  return (
    <main className="min-h-screen bg-[#030407] px-6 py-10 text-white sm:px-10">
      <div className="mx-auto max-w-6xl space-y-10">
        <header className="flex flex-wrap items-end justify-between gap-4 border-b border-white/10 pb-6">
          <div className="space-y-2">
            <p className="text-xs font-semibold uppercase tracking-[0.28em] text-white/55">
              Supaglow · Seoul, 10 Dec 2026
            </p>
            <h1 className="text-3xl font-medium tracking-tight sm:text-4xl">
              Afterglow Gallery
            </h1>
          </div>

          <div className="flex items-center gap-4 text-xs tracking-[0.18em] uppercase">
            <button
              type="button"
              onClick={handleRefresh}
              className="rounded-full border border-white/20 px-4 py-2 text-white/80 transition hover:border-white/50 hover:text-white"
            >
              Refresh
            </button>
            <Link
              href="/screen"
              className="text-white/65 transition hover:text-white"
            >
              Big screen
            </Link>
            <Link
              href="/"
              className="text-white/65 transition hover:text-white"
            >
              Home
            </Link>
          </div>
        </header>

        {loading ? (
          <div className="py-24 text-center text-sm tracking-[0.2em] uppercase text-white/45">
            Loading editions…
          </div>
        ) : errorMsg ? (
          <div className="rounded-2xl border border-white/10 bg-white/[0.03] p-8 text-center text-sm text-white/70">
            {errorMsg}
          </div>
        ) : items.length === 0 ? (
          <div className="flex flex-col items-center justify-center gap-4 rounded-2xl border border-white/10 bg-white/[0.02] px-6 py-24 text-center">
            <p className="text-lg font-medium text-white/85">
              No frozen editions yet
            </p>
            <p className="max-w-md text-sm text-white/55">
              Open <code className="font-mono text-white/80">/screen</code> and
              press <kbd className="rounded border border-white/20 px-1.5 py-0.5 font-mono text-xs text-white">F</kbd>{" "}
              to freeze a live moment into the gallery.
            </p>
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-8 sm:grid-cols-2 lg:grid-cols-3">
            {items.map((item) => {
              const label = `Afterglow No. ${String(item.edition).padStart(2, "0")}`;
              const timeText = item.createdAt
                ? new Date(item.createdAt).toLocaleTimeString([], {
                    hour: "2-digit",
                    minute: "2-digit",
                    second: "2-digit",
                  })
                : "";

              return (
                <article
                  key={item.name}
                  className="group overflow-hidden rounded-2xl border border-white/10 bg-white/[0.02] transition hover:border-white/25"
                >
                  <a
                    href={item.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="block aspect-video w-full overflow-hidden bg-black"
                  >
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img
                      src={item.url}
                      alt={label}
                      loading="lazy"
                      className="h-full w-full object-cover transition duration-500 group-hover:scale-[1.03]"
                    />
                  </a>
                  <div className="flex items-center justify-between px-4 py-3.5 text-xs">
                    <div className="space-y-0.5">
                      <div className="font-medium tracking-[0.14em] uppercase text-white/90">
                        {label}
                      </div>
                      {timeText && (
                        <div className="font-mono text-[11px] text-white/45">
                          {timeText}
                        </div>
                      )}
                    </div>
                    <a
                      href={`${item.url}?download`}
                      className="rounded-full border border-white/15 px-3 py-1 text-[11px] tracking-[0.14em] uppercase text-white/75 transition hover:border-white/45 hover:text-white"
                    >
                      Save
                    </a>
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </div>
    </main>
  );
}
