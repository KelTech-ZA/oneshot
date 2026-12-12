// sql/75 against a real Postgres.
//
// What is being proved:
//   1. a flagged thread is kept ONCE, however many times the strip looks
//   2. new -> to_review after an hour left alone; never offered as new again
//   3. a job made from the thread (strip or intake) -> handled with its ref
//   4. a live reminder -> later; a passed one -> to_review
//   5. "Not this one", "Review now", "Dismiss all", KEL handling one
//   6. the fuller reading is kept (an opened thread is not overwritten by a preview)
//   7. one workspace never sees or moves another's flags
//   8. the file can be pasted into the SQL editor twice
import { PGlite } from "@electric-sql/pglite";
import { readFileSync } from "node:fs";

const SQL = readFileSync(new URL("../sql/75-mail-flags.sql", import.meta.url), "utf8");

const OPS = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
const OPS2 = "cccccccc-cccc-cccc-cccc-cccccccccccc";
const T1 = "11111111-1111-1111-1111-111111111111";
const T2 = "22222222-2222-2222-2222-222222222222";

let pass = 0, fail = 0;
const ok = (c, w) => { c ? (pass++, console.log("  ok   " + w)) : (fail++, console.log("  FAIL " + w)); };

const BASE = `
  create schema if not exists auth;
  create table public._session (uid uuid, tenant uuid);
  insert into public._session values ('${OPS}', '${T1}');
  create function auth.uid() returns uuid language sql stable as $$ select uid from public._session limit 1 $$;
  create function public.my_tenant() returns uuid language sql stable as $$ select tenant from public._session limit 1 $$;
  create table public.tenants (id uuid primary key, name text);
  insert into public.tenants values ('${T1}', 'Section 9'), ('${T2}', 'Southern Guild');
  create table public.messages (id uuid primary key default gen_random_uuid(), tenant_id uuid, external_id text);
  create table public.jobs (id uuid primary key default gen_random_uuid(), tenant_id uuid, ref text, source_message_id uuid);
  create table public.job_reminders (id uuid primary key default gen_random_uuid(), tenant_id uuid, user_id uuid,
    external_id text, due_at timestamptz, acked_at timestamptz, note text);
`;

const db = new PGlite();
await db.exec(BASE);
await db.exec(SQL);
await db.exec(SQL);                                     // 8. twice, as the SQL editor would
ok(true, "the file applies twice");

const as = async (uid, tenant) => db.query(`update public._session set uid=$1, tenant=$2`, [uid, tenant]);
const sync = async (items) => (await db.query(`select * from public.flags_sync($1::jsonb)`, [JSON.stringify(items)])).rows;
const set = async (ids, state, ref = null, by = "strip") =>
  (await db.query(`select public.flags_set($1::text[], $2, $3, $4) n`, [ids, state, ref, by])).rows[0].n;
const one = async (id) => (await db.query(`select * from public.mail_flags where external_id=$1`, [id])).rows[0];
const age = async (id, mins) => db.query(`update public.mail_flags set first_seen_at = now() - ($2 || ' minutes')::interval where external_id=$1`, [id, mins]);

const mail = (id, extra = {}) => ({ external_id: id, subject: `Quote: ${id}`, sender: "jane@gallery.example",
  received_at: "2026-12-12T07:10:00Z", preview: "Please quote 2 crates to London", full_body: false, score: 7,
  why: ["subject mentions quote", "has dimensions"], ...extra });

// 1. kept once
let r = await sync([mail("c1"), mail("c2"), mail("c3")]);
ok(r.length === 3 && r.every(x => x.state === "new"), "three flags arrive as new");
r = await sync([mail("c1"), mail("c2"), mail("c3")]);
ok((await db.query(`select count(*)::int n from public.mail_flags`)).rows[0].n === 3, "looking again keeps them once");

// 6. fuller reading wins
await sync([mail("c1", { preview: "FULL THREAD: 2 crates, 120x90x10, London, insured", full_body: true })]);
await sync([mail("c1", { preview: "short preview", full_body: false })]);
ok((await one("c1")).preview.startsWith("FULL THREAD") && (await one("c1")).full_body, "an opened thread's full text is not overwritten by a later preview");

// 2. new -> to_review after an hour
await age("c2", 61);
r = await sync([mail("c1"), mail("c2"), mail("c3")]);
ok(r.find(x => x.external_id === "c2").state === "to_review", "left alone for an hour: to_review");
ok(r.find(x => x.external_id === "c3").state === "new", "flagged minutes ago: still new");
r = await sync([mail("c2")]);
ok(r[0].state === "to_review", "a to_review thread is not offered as new on the next look");

// 3. a job made from the thread -> handled
const { rows: [m] } = await db.query(`insert into public.messages (tenant_id, external_id) values ($1,'c3') returning id`, [T1]);
await db.query(`insert into public.jobs (tenant_id, ref, source_message_id) values ($1,'JOB-2026-0123',$2)`, [T1, m.id]);
r = await sync([mail("c3")]);
ok(r[0].state === "handled" && r[0].handled_ref === "JOB-2026-0123", "a job from the thread (forwarded to intake): handled, with its ref");
ok((await one("c3")).handled_by === "intake", "and it says intake made it");

// 4. later, and back
await sync([mail("c4")]);
await db.query(`insert into public.job_reminders (tenant_id, user_id, external_id, due_at) values ($1,$2,'c4', now() + interval '2 days')`, [T1, OPS]);
r = await sync([mail("c4")]);
ok(r[0].state === "later", "a live reminder: later");
await db.query(`update public.job_reminders set due_at = now() - interval '1 minute' where external_id='c4'`);
r = await sync([mail("c4")]);
ok(r[0].state === "to_review", "its reminder has passed: back to to_review, not lost");

// 5. people deciding
ok(await set(["c1"], "dismissed") === 1, "Not this one");
r = await sync([mail("c1")]);
ok(r[0].state === "dismissed", "a dismissed thread stays dismissed when the strip looks again");
await age("c2", 120);
ok(await set(["c2"], "new") === 1 && (await one("c2")).state === "new", "Review now: back to new");
r = await sync([mail("c2")]);
ok(r[0].state === "new", "and its hour starts again (not straight back to to_review)");
await sync([mail("c5"), mail("c6")]); await age("c5", 90); await age("c6", 90);
await sync([mail("c5"), mail("c6")]);
ok(await set(["c5", "c6"], "dismissed") === 2, "Dismiss all: the whole review pile at once");
ok(await set(["c2"], "handled", "KEL SEC9Q-12", "kel") === 1, "KEL handles one, on a yes");
let c2 = await one("c2");
ok(c2.state === "handled" && c2.handled_ref === "KEL SEC9Q-12" && c2.handled_by === "kel" && c2.state_by === OPS, "and it says KEL did it, on whose account");
let threw = null; try { await set(["c4"], "handled"); } catch (e) { threw = e.message; }
ok(/Say what it was handled with/.test(threw || ""), "handled without a reference is refused");
threw = null; try { await set(["c4"], "gone"); } catch (e) { threw = e.message; }
ok(/Unknown state/.test(threw || ""), "an unknown state is refused");

// flags_list, as KEL reads it
const open = (await db.query(`select external_id, state from public.flags_list(null)`)).rows;
ok(open.map(x => x.external_id).sort().join() === "c4", "the open list: only what still needs somebody (c4, to_review)");
const since = (await db.query(`select external_id from public.flags_list(now() - interval '5 minutes')`)).rows.map(x => x.external_id).sort();
ok(since.includes("c2") && since.includes("c1") && since.includes("c4"), "since a time: plus everything that changed since");

// 7. another workspace
await as(OPS2, T2);
ok((await db.query(`select count(*)::int n from public.flags_list(null)`)).rows[0].n === 0, "Southern Guild sees none of Section 9's flags");
ok(await set(["c4"], "dismissed") === 0, "and cannot move them");
r = await sync([mail("c4")]);
ok(r.length === 1 && r[0].state === "new", "the same thread in another workspace is its own flag");
await as(OPS, T1);
ok((await one("c4")) && (await db.query(`select state from public.mail_flags where tenant_id=$1 and external_id='c4'`, [T1])).rows[0].state === "to_review", "Section 9's copy is untouched");

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
