import React, { useContext, useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { supabase } from "../lib/supabase";
import { useRefreshOnReturn } from "../lib/refresh";
import { Ctx } from "../main";
import JobList from "./JobList";
import JobSearch from "./JobSearch";

const STAMP = {
  pending_confirmation: ["pending", "PENDING"], confirmed: ["pending", "CONFIRMED"],
  assigned: ["live", "ASSIGNED"], accepted: ["live", "ACCEPTED"], in_progress: ["live", "IN PROGRESS"],
  completed: ["done", "COMPLETED"], closed: ["done", "CLOSED"], cancelled: ["bad", "CANCELLED"],
  // A job that was closed and sent back out. Live, because it is work again,
  // and worded plainly because a board that showed it as IN PROGRESS would
  // hide the thing somebody needs to know about it. See sql/71.
  reopened: ["live", "RE-OPENED"],
};

// The colour comes from the lifecycle status; the WORD comes from the last
// event logged, so a finished job reads DELIVERED or BUILT rather than the
// uninformative COMPLETED. Statuses that describe the contract rather than
// the work - awaiting confirmation, closed, cancelled, reopened - keep their
// own word. Reopened is in that list because the last event on such a job is
// usually whatever finished it the first time round, and a job that reads
// DELIVERED while it is back out on the road is worse than no stamp at all.
const CONTRACT_STATES = ["pending_confirmation", "closed", "cancelled", "reopened"];

export function JobStamp({ status, lastEvent, alert = false }) {
  const [cls, statusLabel] = STAMP[status] ?? ["pending", status];
  const showEvent = lastEvent && !CONTRACT_STATES.includes(status);
  const label = showEvent ? lastEvent.toUpperCase() : statusLabel;
  // A hold - delayed, under clearance - reads red wherever the job has got to.
  const tone = showEvent && alert ? "bad" : cls;
  return <span className={`stamp ${tone}`} title={statusLabel}>{label}</span>;
}

export default function Today() {
  const { profile } = useContext(Ctx);
  const [jobs, setJobs] = useState(null);

  const load = () => supabase.from("jobs")
    .select("*, line_items(count)")
    .neq("status", "pending_confirmation")
    .then(({ data }) => setJobs(data ?? []));

  useEffect(() => { load(); }, []);
  // Crew leave this open in a van all morning. Same reason as the board.
  useRefreshOnReturn(load);

  if (!jobs) return <div className="empty">Loading jobs…</div>;
  return (
    <div className="page">
      <h1>Today</h1>

      {/* The same search the Office page has, on the screen crew actually
          land on. It was only ever one box, in one place, and the place was
          one most people never opened. It costs nothing here: it draws a
          field and queries nothing until there are two letters in it. */}
      <JobSearch />

      {/* canDelete, because the calendar lives inside JobList and this is the
          page people actually land on. Without it the calendar is here but
          the delete it sits above is not, which reads as the button being
          broken rather than absent. Crew are unaffected: JobList gates the
          control on isOps regardless of what this passes. */}
      <JobList jobs={jobs} canDelete />
      {profile.role === "ops" && (
        <Link to="/dashboard" className="btn btn-ghost" style={{ marginTop: 16, textDecoration: "none" }}>
          Office — the week, with pending and errors
        </Link>
      )}
    </div>
  );
}
