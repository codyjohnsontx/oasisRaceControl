"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { formatLapTime } from "@/lib/time";
import { describeInvalidReason } from "@/lib/invalid-reason";
import { StaffLeaguePanel, type StaffLeagueProps } from "@/components/staff-league-panel";
import { StaffPinReset, type PinResetTarget } from "@/components/staff-pin-reset";
import { UnclaimedLaps } from "@/components/unclaimed-laps";
import type { UnattributedLapRow } from "@/lib/unattributed-laps";

export type RigStatusRow = {
  rig_id: string;
  rig_number: number;
  display_name: string;
  agent_version: string | null;
  last_seen_at: string | null;
  assignment_id: string | null;
  assignment_started_at: string | null;
  driver_id: string | null;
  driver_name: string | null;
};

export type StaffLapRow = {
  id: string;
  lap_time_ms: number;
  is_valid: boolean;
  invalid_reason: string | null;
  track_name: string;
  car_name: string;
  completed_at: string;
  driver_id: string;
  driver_name: string;
  rig_number: number | null;
};

/** The agent heartbeats every 60 s and the monitor calls a rig silent after
 *  120 s - two missed heartbeats. This window is those two plus 30 s of margin,
 *  so one late heartbeat never shows a rig offline here, and a tile does not
 *  turn offline before the monitor would call the rig silent. */
const AGENT_ONLINE_WINDOW_MS = 150_000;

function agentStatus(lastSeenAt: string | null): "online" | "offline" {
  if (!lastSeenAt) return "offline";
  return Date.now() - new Date(lastSeenAt).getTime() < AGENT_ONLINE_WINDOW_MS
    ? "online"
    : "offline";
}

export function StaffDashboard({
  staffName,
  rigs,
  laps: storedLaps,
  boardLinks,
  unattributedLaps,
  unattributedLapTotal,
  league,
}: {
  staffName: string;
  rigs: RigStatusRow[];
  laps: StaffLapRow[];
  /** Signed /tv links: only a board opened from one reports to the rig monitor.
   *  None for staff of a venue the monitor does not serve, who get no Rig
   *  health link either. */
  boardLinks: Array<{ label: string; href: string }>;
  unattributedLaps: UnattributedLapRow[];
  unattributedLapTotal: number;
  league: StaffLeagueProps;
}) {
  const router = useRouter();
  // Worded here, once, so nothing below can print the stored code.
  const laps = storedLaps.map((lap) => ({
    ...lap,
    invalid_reason: lap.is_valid ? null : describeInvalidReason(lap.invalid_reason).short,
  }));
  const [busyId, setBusyId] = useState<string | null>(null);
  const [pinTarget, setPinTarget] = useState<{ driver: PinResetTarget; seq: number } | null>(
    null,
  );
  const pinPanel = useRef<HTMLDivElement>(null);

  // Rig freshness matters at a glance; refresh the server data every 15s.
  useEffect(() => {
    const timer = setInterval(() => router.refresh(), 15_000);
    return () => clearInterval(timer);
  }, [router]);

  async function post(url: string, body: object, busyKey: string) {
    setBusyId(busyKey);
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      if (!res.ok) {
        window.alert("That didn't go through — check the connection and try again.");
        return;
      }
      router.refresh();
    } catch {
      window.alert("Network problem — the action was not applied.");
    } finally {
      setBusyId(null);
    }
  }

  function clearRig(rig: RigStatusRow) {
    const reason = window.prompt(`Clear ${rig.driver_name} off Rig ${rig.rig_number}? Reason:`);
    if (!reason?.trim()) return;
    void post("/api/staff/clear-rig", { rigId: rig.rig_id, reason }, rig.rig_id);
  }

  function toggleLap(lap: StaffLapRow) {
    const action = lap.is_valid ? "invalidate" : "restore";
    const reason = window.prompt(`${action} this ${formatLapTime(lap.lap_time_ms)} lap by ${lap.driver_name}? Reason:`);
    if (!reason) return;
    void post("/api/staff/lap-validity", { lapId: lap.id, action, reason }, lap.id);
  }

  function resetPin(lap: StaffLapRow) {
    setPinTarget((prev) => ({
      driver: { id: lap.driver_id, display_name: lap.driver_name },
      seq: (prev?.seq ?? 0) + 1,
    }));
    pinPanel.current?.scrollIntoView({ block: "start" });
  }

  return (
    // Below xl the floating Screens button reaches over the header's right end
    // (the staff name), so the page starts under it - as /leaderboards does,
    // with 1rem of air the links in that corner get on top.
    <main className="flex-1 flex flex-col gap-8 p-6 below-screens-button [--screens-button-gap:1rem] xl:pt-6 max-w-5xl w-full mx-auto">
      <header className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <h1 className="text-2xl font-black">Race Control — Staff</h1>
        <div className="flex items-center gap-4 whitespace-nowrap">
          {boardLinks.length > 0 && (
            <Link href="/staff/rigs" className="text-muted text-sm underline underline-offset-4">
              Rig health
            </Link>
          )}
          <Link
            href="/leaderboards"
            className="text-muted text-sm underline underline-offset-4"
          >
            Leaderboards
          </Link>
          <p className="text-muted text-sm">{staffName}</p>
        </div>
      </header>

      <section>
        <h2 className="text-muted font-bold uppercase tracking-wider text-sm mb-3">Rigs</h2>
        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-3">
          {rigs.map((rig) => {
            const online = agentStatus(rig.last_seen_at) === "online";
            return (
              <div
                key={rig.rig_id}
                className={`bg-surface border rounded-xl p-3 flex flex-col gap-1 ${
                  online ? "border-edge" : "border-invalid"
                }`}
              >
                <div className="flex items-center justify-between">
                  <span className="font-black">R{rig.rig_number.toString().padStart(2, "0")}</span>
                  <span
                    className={`text-[10px] font-bold uppercase ${
                      online ? "text-valid" : "text-invalid"
                    }`}
                  >
                    {online ? "online" : "agent offline"}
                  </span>
                </div>
                <p className="text-sm truncate">
                  {rig.driver_name ?? <span className="text-muted">Available</span>}
                </p>
                <p className="text-muted text-[10px]">
                  {rig.agent_version ?? "no agent"}
                </p>
                {rig.assignment_id && (
                  <button
                    type="button"
                    disabled={busyId === rig.rig_id}
                    onClick={() => clearRig(rig)}
                    className="mt-1 text-xs font-bold uppercase tracking-wider text-invalid border border-invalid rounded-md py-1 disabled:opacity-40"
                  >
                    Clear
                  </button>
                )}
              </div>
            );
          })}
        </div>
      </section>

      {boardLinks.length > 0 && (
        <section>
          <h2 className="text-muted font-bold uppercase tracking-wider text-sm mb-3">
            TV boards
          </h2>
          <div className="flex flex-wrap gap-3">
            {boardLinks.map((link) => (
              <a
                key={link.label}
                href={link.href}
                className="text-sm font-bold border border-edge rounded-md px-3 py-2"
              >
                {link.label}
              </a>
            ))}
          </div>
          <p className="text-muted text-xs mt-2">
            Open the shop wall and the event laptop&apos;s board from here: only a board opened
            from these links is watched by the rig monitor, and the event board is what starts
            event mode and the 20-minute updates. The public /tv and /tv?event=1 only show the
            board.
          </p>
        </section>
      )}

      <StaffLeaguePanel {...league} />

      <div ref={pinPanel} className="scroll-mt-20 xl:scroll-mt-6">
        <StaffPinReset key={pinTarget?.seq ?? 0} driver={pinTarget?.driver} />
      </div>

      <section>
        <h2 className="text-muted font-bold uppercase tracking-wider text-sm mb-3">
          Recent laps
        </h2>
        <div className="flex flex-col">
          {laps.map((lap) => (
            // One line from md up. Narrower than that the line cannot hold
            // everything, and what gave way was the name, so a phone gets
            // three: time and name, rig and combo beside the button, then the
            // reason under the name. The name and the reason wrap rather than
            // cut off, since they say whose lap staff are about to restore.
            <div
              key={lap.id}
              className={`grid grid-cols-[5rem_minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1 md:flex border-b border-edge py-2 text-sm ${
                lap.is_valid ? "" : "opacity-60"
              }`}
            >
              <span className="laptime font-bold w-20">{formatLapTime(lap.lap_time_ms)}</span>
              <button
                type="button"
                onClick={() => resetPin(lap)}
                title="Reset PIN"
                className="col-span-2 min-h-11 break-words md:min-h-0 md:w-32 md:truncate text-left underline decoration-dotted underline-offset-4"
              >
                {lap.driver_name}
              </button>
              <span className="text-muted w-12">
                {lap.rig_number ? `R${lap.rig_number.toString().padStart(2, "0")}` : "—"}
              </span>
              <span className="text-muted flex-1 truncate">
                {lap.track_name} · {lap.car_name}
              </span>
              {!lap.is_valid && (
                <span className="order-last col-start-2 col-span-2 break-words md:order-none text-invalid text-[10px] uppercase font-bold">
                  {lap.invalid_reason}
                </span>
              )}
              <button
                type="button"
                disabled={busyId === lap.id}
                onClick={() => toggleLap(lap)}
                className="min-h-11 md:min-h-0 text-xs font-bold uppercase tracking-wider border border-edge rounded-md px-2 py-1 disabled:opacity-40"
              >
                {lap.is_valid ? "Invalidate" : "Restore"}
              </button>
            </div>
          ))}
          {laps.length === 0 && <p className="text-muted text-sm">No laps yet.</p>}
        </div>
        <p className="text-muted text-xs mt-2">
          Tip: tap a driver&apos;s name to reset their PIN.
        </p>
      </section>

      <UnclaimedLaps laps={unattributedLaps} total={unattributedLapTotal} />
    </main>
  );
}
