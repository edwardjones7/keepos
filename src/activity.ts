/**
 * What Rook is doing right now, for the dashboard. With parallel runs (src/queue.ts) several can be
 * going at once, each with its own steps. While a run has handed work to a specialist (a subagent),
 * its `agent` names them and their own steps are kept as a delegation.
 */
export interface CurrentRun {
  label: string;
  startedAt: number;
  steps: string[];
  agent?: string;
}

export interface Delegation {
  agent: string; // display name, e.g. "Kairo"
  task: string;
  startedAt: number;
  steps: string[];
}

interface Live {
  run: CurrentRun;
  // A list because a specialist can hand off in turn: while Maker works, Herald is still busy.
  delegations: Delegation[];
}

const live = new Map<number, Live>();
let nextId = 1;

/** Returns the run's id, which the other calls take. */
export function startRun(label: string): number {
  const id = nextId++;
  live.set(id, { run: { label, startedAt: Date.now(), steps: [] }, delegations: [] });
  return id;
}

export function addStep(id: number, step: string) {
  const r = live.get(id)?.run;
  if (!r || r.steps.at(-1) === step) return;
  r.steps.push(step);
  if (r.steps.length > 50) r.steps.shift();
}

export function startDelegation(id: number, agent: string, task: string) {
  const l = live.get(id);
  if (!l) return;
  l.delegations.push({ agent, task, startedAt: Date.now(), steps: [] });
  l.run.agent = agent;
}

export function addDelegationStep(id: number, agent: string, step: string) {
  const d = live.get(id)?.delegations.findLast((x) => x.agent === agent);
  if (!d || d.steps.at(-1) === step) return;
  d.steps.push(step);
  if (d.steps.length > 30) d.steps.shift();
}

export function endDelegation(id: number, agent: string) {
  const l = live.get(id);
  if (!l) return;
  const i = l.delegations.findLastIndex((x) => x.agent === agent);
  if (i >= 0) l.delegations.splice(i, 1);
  l.run.agent = l.delegations.at(-1)?.agent;
}

export function endRun(id: number) {
  live.delete(id);
}

const copy = (r: CurrentRun): CurrentRun => ({ ...r, steps: [...r.steps] });

/** The most recently started run, for views that show one. */
export function currentRun(): CurrentRun | undefined {
  const last = [...live.values()].at(-1);
  return last && copy(last.run);
}

/** Every run going now, oldest first. */
export function currentRuns(): CurrentRun[] {
  return [...live.values()].map((l) => copy(l.run));
}

/**
 * The notes runs touch, as they touch them, for the Brain page to light up. A ring, not a log: the page
 * polls with the last seq it saw, and anything older than the ring is simply missed.
 */
export interface Firing { seq: number; at: number; path: string; kind: "read" | "write" | "search"; agent?: string }
const firings: Firing[] = [];
let fireSeq = 0;

export function fire(path: string, kind: Firing["kind"], agent?: string) {
  firings.push({ seq: ++fireSeq, at: Date.now(), path, kind, ...(agent ? { agent } : {}) });
  if (firings.length > 300) firings.shift();
}

export function firingsSince(seq: number): { seq: number; events: Firing[] } {
  return { seq: fireSeq, events: firings.filter((f) => f.seq > seq) };
}

/** Everyone working right now, across all runs, outermost first within each run. */
export function activeDelegations(): Delegation[] {
  return [...live.values()].flatMap((l) => l.delegations.map((d) => ({ ...d, steps: [...d.steps] })));
}
