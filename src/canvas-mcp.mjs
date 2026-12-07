#!/usr/bin/env node
// The owner's Canvas LMS as an MCP server for Claude ("mcp__canvas__*"). Read-only:
// courses with current grades, assignments with submission status, missing work,
// graded submissions with feedback, assignment details, announcements, Canvas Inbox messages.
// Registered by src/claude.ts only when CANVAS_TOKEN is set. No dependencies (plain fetch).
import readline from "node:readline";

const BASE = (process.env.CANVAS_URL || "https://your-school.instructure.com").replace(/\/+$/, "");
const TOKEN = process.env.CANVAS_TOKEN || "";
const TZ = process.env.TZ || "America/New_York";

/** GET with pagination (Canvas pages via the Link header). */
async function get(pathAndQuery, { all = true, max = 500 } = {}) {
  let url = `${BASE}/api/v1${pathAndQuery}${pathAndQuery.includes("?") ? "&" : "?"}per_page=100`;
  const out = [];
  while (url) {
    const res = await fetch(url, { headers: { authorization: `Bearer ${TOKEN}`, accept: "application/json" } });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      if (res.status === 401) throw new Error("Canvas rejected the token (401). It may have expired: make a new one in Canvas > Account > Settings > New access token, and update CANVAS_TOKEN.");
      throw new Error(`Canvas ${res.status} on ${pathAndQuery}: ${body.slice(0, 200)}`);
    }
    const j = await res.json();
    if (!Array.isArray(j)) return j;
    out.push(...j);
    if (!all || out.length >= max) break;
    url = /<([^>]+)>;\s*rel="next"/.exec(res.headers.get("link") || "")?.[1];
  }
  return out;
}

const when = (iso) =>
  iso ? new Date(iso).toLocaleString("en-US", { timeZone: TZ, weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) : "no due date";
const text = (html, n = 4000) =>
  (html || "")
    .replace(/<(br|\/p|\/li|\/h\d)[^>]*>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&#39;|&rsquo;/g, "'")
    .replace(/&quot;|&ldquo;|&rdquo;/g, '"')
    .replace(/\n{3,}/g, "\n\n")
    .trim()
    .slice(0, n);

async function currentCourses() {
  const courses = await get("/courses?enrollment_state=active&include[]=total_scores&include[]=term");
  const now = Date.now();
  // Drop old shells that never got concluded: keep courses whose term (or course) has not ended.
  return courses.filter((c) => {
    const end = c.term?.end_at || c.end_at;
    return !c.access_restricted_by_date && (!end || Date.parse(end) > now - 14 * 86_400_000);
  });
}

function submissionState(s, a) {
  if (!s) return "";
  if (s.excused) return "excused";
  if (s.missing) return "MISSING";
  if (s.workflow_state === "graded" || s.score != null) return `graded ${s.score ?? "?"}/${a?.points_possible ?? "?"}${s.late ? " (late)" : ""}`;
  if (s.submitted_at) return `submitted ${when(s.submitted_at)}${s.late ? " (late)" : ""}`;
  return "not submitted";
}

const TOOLS = [
  {
    name: "courses",
    description: "The owner's current Canvas courses with course id and the current grade Canvas computes (score so far and letter, if the course publishes one).",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "assignments",
    description:
      "Assignments with due dates, points and the owner's submission status. bucket: upcoming (due soon), future (all not yet due), overdue (past due, not submitted), past, unsubmitted, ungraded. Omit course_id for all current courses.",
    inputSchema: {
      type: "object",
      properties: {
        course_id: { type: "number" },
        bucket: { type: "string", enum: ["upcoming", "future", "overdue", "past", "unsubmitted", "ungraded"], description: "Default future." },
        days: { type: "number", description: "Only items due within this many days (for upcoming/future). Default 14." },
      },
    },
  },
  {
    name: "missing",
    description: "Everything Canvas marks as missing for the owner across all courses (past due, not submitted, still submittable or not).",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "grades",
    description:
      "One course's grade breakdown: assignment groups with their weights, and every graded submission (score, when graded, late/missing, and instructor comments). Use this to work out what the owner needs on what is left.",
    inputSchema: { type: "object", properties: { course_id: { type: "number" }, recent_days: { type: "number", description: "Only submissions graded in the last N days." } }, required: ["course_id"] },
  },
  {
    name: "assignment",
    description: "Full details of one assignment: instructions, due/lock dates, points, rubric, submission types and the owner's submission.",
    inputSchema: { type: "object", properties: { course_id: { type: "number" }, assignment_id: { type: "number" } }, required: ["course_id", "assignment_id"] },
  },
  {
    name: "announcements",
    description: "Recent announcements from the owner's current courses (date changes, exam info, cancellations).",
    inputSchema: { type: "object", properties: { days: { type: "number", description: "Default 7." } } },
  },
  {
    name: "inbox",
    description:
      "The owner's Canvas Inbox: conversations from professors, TAs and classmates, newest first, with sender, course, unread state and a preview. This is the closest thing to his school email, which you can't read. Use `message` for the full thread. Reading never marks anything as read.",
    inputSchema: {
      type: "object",
      properties: {
        unread_only: { type: "boolean", description: "Only conversations the owner hasn't read." },
        days: { type: "number", description: "How far back, 1-120. Default 30." },
      },
    },
  },
  {
    name: "message",
    description: "One Canvas Inbox conversation in full, every message with author and time. Doesn't mark it as read.",
    inputSchema: { type: "object", properties: { conversation_id: { type: "number" } }, required: ["conversation_id"] },
  },
];

async function call(name, a = {}) {
  if (name === "courses") {
    const cs = await currentCourses();
    return cs
      .map((c) => {
        const e = (c.enrollments || []).find((x) => x.type === "student") || {};
        const grade = e.computed_current_score != null ? `${e.computed_current_score}%${e.computed_current_grade ? ` (${e.computed_current_grade})` : ""}` : "no grade shown";
        return `${c.id}  ${c.course_code || ""}  ${c.name}\n  current: ${grade}${c.term?.name ? `  · term: ${c.term.name}` : ""}`;
      })
      .join("\n") || "No current courses.";
  }

  if (name === "assignments") {
    const bucket = a.bucket || "future";
    const horizon = Date.now() + (a.days ?? 14) * 86_400_000;
    const cs = a.course_id ? [{ id: a.course_id, name: `course ${a.course_id}` }] : await currentCourses();
    const rows = [];
    for (const c of cs) {
      const list = await get(`/courses/${c.id}/assignments?bucket=${bucket}&include[]=submission&order_by=due_at`);
      for (const x of list) {
        if ((bucket === "upcoming" || bucket === "future") && x.due_at && Date.parse(x.due_at) > horizon) continue;
        rows.push({ due: x.due_at ? Date.parse(x.due_at) : Infinity, line: `${when(x.due_at)} · ${c.course_code || c.name} · ${x.name} (${x.points_possible ?? "?"} pts) · ${submissionState(x.submission, x) || "-"}  [course ${c.id}, assignment ${x.id}]` });
      }
    }
    rows.sort((p, q) => p.due - q.due);
    return rows.map((r) => r.line).join("\n") || `Nothing in ${bucket}.`;
  }

  if (name === "missing") {
    const list = await get("/users/self/missing_submissions?include[]=course");
    return list.map((x) => `${when(x.due_at)} · ${x.course?.course_code || x.course_id} · ${x.name} (${x.points_possible ?? "?"} pts)${x.locked_for_user ? " · locked, can't submit" : " · can still submit"}  [course ${x.course_id}, assignment ${x.id}]`).join("\n") || "Nothing missing.";
  }

  if (name === "grades") {
    const id = a.course_id;
    const [groups, subs] = await Promise.all([
      get(`/courses/${id}/assignment_groups`),
      get(`/courses/${id}/students/submissions?student_ids[]=self&include[]=assignment&include[]=submission_comments`),
    ]);
    const since = a.recent_days ? Date.now() - a.recent_days * 86_400_000 : 0;
    const graded = subs
      .filter((s) => s.score != null || s.excused || s.missing)
      .filter((s) => !since || Date.parse(s.graded_at || 0) >= since)
      .sort((p, q) => Date.parse(q.graded_at || 0) - Date.parse(p.graded_at || 0));
    const groupName = Object.fromEntries(groups.map((g) => [g.id, g.name]));
    const lines = [
      "Assignment groups (weight):",
      ...groups.map((g) => `  ${g.name}: ${g.group_weight ?? 0}%`),
      "",
      `Graded (${graded.length}):`,
      ...graded.map((s) => {
        const comments = (s.submission_comments || []).map((c) => `      "${text(c.comment, 300)}" (${c.author_name})`).join("\n");
        return `  ${s.assignment?.name} [${groupName[s.assignment?.assignment_group_id] ?? "?"}] · ${submissionState(s, s.assignment)} · graded ${when(s.graded_at)}${comments ? `\n${comments}` : ""}`;
      }),
    ];
    return lines.join("\n");
  }

  if (name === "assignment") {
    const x = await get(`/courses/${a.course_id}/assignments/${a.assignment_id}?include[]=submission`);
    const rubric = (x.rubric || []).map((r) => `  - ${r.description} (${r.points} pts)${r.long_description ? `: ${text(r.long_description, 300)}` : ""}`).join("\n");
    return [
      `${x.name}`,
      `Due: ${when(x.due_at)} · Locks: ${when(x.lock_at)} · Points: ${x.points_possible ?? "?"} · Submit via: ${(x.submission_types || []).join(", ")}`,
      `The owner: ${submissionState(x.submission, x) || "-"}`,
      `Link: ${x.html_url}`,
      "",
      text(x.description) || "(no instructions text)",
      rubric ? `\nRubric:\n${rubric}` : "",
    ].join("\n");
  }

  if (name === "announcements") {
    const cs = await currentCourses();
    if (!cs.length) return "No current courses.";
    const start = new Date(Date.now() - (a.days ?? 7) * 86_400_000).toISOString();
    const q = cs.map((c) => `context_codes[]=course_${c.id}`).join("&");
    const list = await get(`/announcements?${q}&start_date=${start}`);
    const code = Object.fromEntries(cs.map((c) => [`course_${c.id}`, c.course_code || c.name]));
    return list.map((n) => `${when(n.posted_at)} · ${code[n.context_code] ?? n.context_code} · ${n.title}\n  ${text(n.message, 600).replace(/\n/g, "\n  ")}`).join("\n\n") || "No announcements.";
  }

  if (name === "inbox") {
    const days = Math.min(Math.max(Math.round(Number(a.days) || 30), 1), 120);
    const since = Date.now() - days * 86_400_000;
    const list = await get(`/conversations?scope=${a.unread_only ? "unread" : "inbox"}`, { all: false });
    const rows = list.filter((c) => Date.parse(c.last_message_at || 0) >= since);
    return (
      rows
        .map((c) => {
          const who = (c.participants || []).map((p) => p.name).slice(0, 4).join(", ");
          return `${when(c.last_message_at)} · ${c.workflow_state === "unread" ? "UNREAD · " : ""}${c.context_name || "no course"} · ${c.subject || "(no subject)"} · ${who}\n  ${text(c.last_message, 200).replace(/\n/g, " ")}  [conversation ${c.id}]`;
        })
        .join("\n") || `No ${a.unread_only ? "unread " : ""}Canvas messages in the last ${days} days.`
    );
  }

  if (name === "message") {
    const id = Number(a.conversation_id);
    if (!Number.isInteger(id) || id <= 0) throw new Error("conversation_id must be the number shown by inbox.");
    // Canvas marks a conversation read when it's fetched unless told not to, which would hide it from the owner.
    const c = await get(`/conversations/${id}?auto_mark_as_read=false`);
    const names = Object.fromEntries((c.participants || []).map((p) => [p.id, p.name]));
    return [
      `${c.subject || "(no subject)"} · ${c.context_name || "no course"}`,
      ...[...(c.messages || [])].reverse().map((m) => `\n${when(m.created_at)} · ${names[m.author_id] ?? "unknown"}\n${text(m.body)}`),
    ].join("\n");
  }

  throw new Error(`Unknown tool ${name}`);
}

const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\n");
readline.createInterface({ input: process.stdin }).on("line", async (line) => {
  let req;
  try {
    req = JSON.parse(line);
  } catch {
    return;
  }
  const { id, method, params } = req;
  if (id === undefined) return;
  if (method === "initialize") {
    send({ jsonrpc: "2.0", id, result: { protocolVersion: params?.protocolVersion ?? "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "canvas", version: "1.0.0" } } });
  } else if (method === "tools/list") {
    send({ jsonrpc: "2.0", id, result: { tools: TOOLS } });
  } else if (method === "tools/call") {
    try {
      const out = await call(params.name, params.arguments);
      send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: out }] } });
    } catch (err) {
      send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: `Canvas error: ${err.message || err}` }], isError: true } });
    }
  } else if (method === "ping") {
    send({ jsonrpc: "2.0", id, result: {} });
  } else {
    send({ jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } });
  }
});
