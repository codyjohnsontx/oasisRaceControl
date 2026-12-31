"use client";

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { formatLapTime } from "@/lib/time";
import type { PortalLap } from "@/lib/laps";
import { describeInvalidReason } from "@/lib/invalid-reason";
import { submitGuestClaim } from "@/lib/driver-auth-submit";

export type { PortalLap };

type Props = {
  displayName: string;
  isGuest: boolean;
  activeRigNumber: number | null;
  initialLaps: PortalLap[];
};

export function Portal({ displayName, isGuest, activeRigNumber, initialLaps }: Props) {
  const router = useRouter();
  const [laps, setLaps] = useState<PortalLap[]>(initialLaps);
  const [trackFilter, setTrackFilter] = useState("");
  const [carFilter, setCarFilter] = useState("");
  const [pin, setPin] = useState("");
  const [pinAgain, setPinAgain] = useState("");
  const [claimMessage, setClaimMessage] = useState<string | null>(null);
  const [claimState, setClaimState] = useState<"idle" | "busy" | "done">("idle");

  // Live laps: poll while the page is open so laps appear seconds after
  // they're captured. On failure keep showing what we have.
  useEffect(() => {
    let cancelled = false;
    const poll = setInterval(async () => {
      try {
        const res = await fetch("/api/me/laps", { cache: "no-store" });
        // Signed out from elsewhere (staff reset the PIN): show the sign-in form.
        if (res.status === 401 && !cancelled) router.refresh();
        if (!res.ok) return;
        const data = (await res.json()) as { laps: PortalLap[] };
        if (!cancelled && Array.isArray(data.laps)) setLaps(data.laps);
      } catch {
        // transient network failure — try again next tick
      }
    }, 5000);
    return () => {
      cancelled = true;
      clearInterval(poll);
    };
  }, [router]);

  const tracks = useMemo(
    () => [...new Set(laps.map((l) => l.track_name))].sort(),
    [laps],
  );
  const cars = useMemo(() => [...new Set(laps.map((l) => l.car_name))].sort(), [laps]);

  const filtered = useMemo(
    () =>
      laps.filter(
        (l) =>
          (!trackFilter || l.track_name === trackFilter) &&
          (!carFilter || l.car_name === carFilter),
      ),
    [laps, trackFilter, carFilter],
  );

  // Personal bests: best valid lap per track+config+car combo.
  const personalBests = useMemo(() => {
    const bests = new Map<string, PortalLap>();
    for (const lap of filtered) {
      if (!lap.is_valid) continue;
      const key = `${lap.track_name}|${lap.track_config ?? ""}|${lap.car_name}`;
      const existing = bests.get(key);
      if (!existing || lap.lap_time_ms < existing.lap_time_ms) bests.set(key, lap);
    }
    return [...bests.values()].sort((a, b) => a.track_name.localeCompare(b.track_name));
  }, [filtered]);

  async function endSession() {
    try {
      await fetch("/api/session/end", { method: "POST" });
    } catch {
      // Refresh anyway — the server state is what matters and will re-render.
    }
    router.refresh();
  }

  async function claim() {
    setClaimState("busy");
    setClaimMessage(null);
    const result = await submitGuestClaim({ pin, pinAgain });
    setClaimState(result.ok ? "done" : "idle");
    if (result.ok) router.refresh();
    else setClaimMessage(result.message);
  }

  return (
    // Below lg the floating Screens button reaches over the header's right end,
    // which is where End session is, so the page starts under it with 1rem of
    // air between the two buttons - as the staff pages do.
    <main className="flex-1 flex flex-col gap-6 p-5 below-screens-button [--screens-button-gap:1rem] lg:pt-5 max-w-2xl w-full mx-auto">
      <header className="flex items-center justify-between gap-3">
        {/* The name gives way, not the button: a long one wraps, and one with
            no space in it breaks, so End session stays whole and on screen. */}
        <div className="min-w-0">
          <h1 className="font-display text-2xl font-black break-words">{displayName}</h1>
          {activeRigNumber !== null ? (
            <p className="text-valid text-sm font-semibold">
              On Rig {activeRigNumber.toString().padStart(2, "0")}
            </p>
          ) : (
            <p className="text-muted text-sm">Not checked in — scan a rig QR to drive</p>
          )}
        </div>
        {activeRigNumber !== null && (
          <button
            type="button"
            onClick={() => void endSession()}
            className="shrink-0 bg-surface border border-edge rounded-lg px-4 py-2 text-sm font-bold uppercase tracking-wider"
          >
            End session
          </button>
        )}
      </header>

      {isGuest && claimState !== "done" && (
        <section className="bg-surface border border-accent glow-cyan rounded-xl p-4">
          <p className="font-bold">Keep tonight&apos;s results</p>
          <p className="text-muted text-sm mt-1">
            Set a 4-digit PIN and “{displayName}” becomes your permanent driver
            profile — laps included.
          </p>
          <div className="flex flex-wrap gap-2 mt-3">
            <input
              value={pin}
              onChange={(e) => setPin(e.target.value.replace(/\D/g, "").slice(0, 4))}
              placeholder="4-digit PIN"
              aria-label="4-digit PIN"
              inputMode="numeric"
              className="laptime min-w-0 flex-1 bg-bg border border-edge rounded-lg px-3 py-2 outline-none focus:border-accent"
            />
            <input
              value={pinAgain}
              onChange={(e) => setPinAgain(e.target.value.replace(/\D/g, "").slice(0, 4))}
              placeholder="PIN again"
              aria-label="Type the PIN again"
              inputMode="numeric"
              className="laptime min-w-0 flex-1 bg-bg border border-edge rounded-lg px-3 py-2 outline-none focus:border-accent"
            />
            <button
              type="button"
              disabled={pin.length !== 4 || pinAgain.length !== 4 || claimState === "busy"}
              onClick={() => void claim()}
              className="basis-full sm:basis-auto bg-accent text-bg rounded-lg px-4 py-2 font-bold uppercase tracking-wider text-sm disabled:opacity-40"
            >
              Save profile
            </button>
          </div>
          {claimMessage && <p className="text-invalid text-sm mt-2">{claimMessage}</p>}
        </section>
      )}

      {(tracks.length > 1 || cars.length > 1) && (
        <section className="flex gap-2">
          <select
            value={trackFilter}
            onChange={(e) => setTrackFilter(e.target.value)}
            className="flex-1 bg-surface border border-edge rounded-lg px-3 py-2 text-sm"
          >
            <option value="">All tracks</option>
            {tracks.map((t) => (
              <option key={t}>{t}</option>
            ))}
          </select>
          <select
            value={carFilter}
            onChange={(e) => setCarFilter(e.target.value)}
            className="flex-1 bg-surface border border-edge rounded-lg px-3 py-2 text-sm"
          >
            <option value="">All cars</option>
            {cars.map((c) => (
              <option key={c}>{c}</option>
            ))}
          </select>
        </section>
      )}

      {personalBests.length > 0 && (
        <section>
          <h2 className="font-display text-accent font-bold uppercase tracking-wider text-sm mb-2">
            Personal bests
          </h2>
          <div className="flex flex-col gap-2">
            {personalBests.map((lap) => (
              <div
                key={lap.id}
                className="flex items-center justify-between bg-surface border border-edge rounded-xl px-4 py-3"
              >
                <div className="min-w-0">
                  <p className="font-bold truncate">{lap.track_name}</p>
                  <p className="text-muted text-xs truncate">
                    {lap.track_config ? `${lap.track_config} · ` : ""}
                    {lap.car_name}
                  </p>
                </div>
                <span className="laptime text-xl font-bold text-gold">
                  {formatLapTime(lap.lap_time_ms)}
                </span>
              </div>
            ))}
          </div>
        </section>
      )}

      <section className="flex-1">
        <h2 className="font-display text-accent font-bold uppercase tracking-wider text-sm mb-2">
          Laps
        </h2>
        {filtered.length === 0 ? (
          <p className="text-muted text-sm">
            No laps yet — they&apos;ll appear here seconds after you cross the line.
          </p>
        ) : (
          <div className="flex flex-col gap-1">
            {filtered.map((lap) => (
              <div
                key={lap.id}
                className="flex items-center gap-3 border-b border-edge px-1 py-2"
              >
                <span
                  className={`laptime text-lg font-bold w-24 ${lap.is_valid ? "" : "opacity-50"}`}
                >
                  {formatLapTime(lap.lap_time_ms)}
                </span>
                {/* The reason stays at full strength: only the lap is faded. */}
                <div className="min-w-0 flex-1 text-xs">
                  <p className={`text-muted truncate ${lap.is_valid ? "" : "opacity-50"}`}>
                    {lap.track_name}
                    {lap.track_config ? ` (${lap.track_config})` : ""} · {lap.car_name}
                  </p>
                  {!lap.is_valid && (
                    <p className="text-invalid">
                      {describeInvalidReason(lap.invalid_reason).sentence}
                    </p>
                  )}
                </div>
                {lap.is_valid && <span className="text-valid text-xs font-bold">✓</span>}
              </div>
            ))}
          </div>
        )}
      </section>

      <footer className="flex justify-center gap-6 pb-2">
        <button
          type="button"
          onClick={async () => {
            try {
              await fetch("/api/auth/logout", { method: "POST" });
            } catch {
              // Refresh regardless; the cookie state on the server decides.
            }
            router.refresh();
          }}
          className="text-muted text-sm underline underline-offset-4"
        >
          Sign out
        </button>
        <Link href="/leaderboards" className="text-muted text-sm underline underline-offset-4">
          Leaderboards
        </Link>
      </footer>
    </main>
  );
}
