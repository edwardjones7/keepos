import { config } from "./config.ts";

/**
 * The run scheduler. Every run reads and writes the vault and touches git, so by default runs take
 * turns. With MAX_PARALLEL_RUNS > 1, runs in different lanes (one conversation thread, or one job)
 * may overlap, each in its own vault worktree (src/vault.ts), while a lane stays in order: a Claude
 * session can't take two turns at once.
 *
 * Exclusive tasks (enqueue) still run alone: /dev and /ship, wrap-up sweeps, jobs that reorganize the
 * vault, job applications (one shared browser). An exclusive task waits for the running ones to finish
 * and nothing queued after it starts first, so it can't be starved.
 */
interface Task {
  lane?: string; // undefined = exclusive
  start: () => void;
}

const waiting: Task[] = [];
const runningLanes = new Set<string>();
let running = 0;
let exclusiveRunning = false;

/** Lanes only make sense when they can merge back through git. */
export const parallelRuns = () => config.maxParallelRuns > 1 && config.gitSync;

function pump() {
  if (exclusiveRunning) return;
  for (let i = 0; i < waiting.length; i++) {
    const t = waiting[i];
    if (!t.lane) {
      // Everything behind an exclusive task waits for it.
      if (running === 0) {
        waiting.splice(i, 1);
        exclusiveRunning = true;
        running++;
        t.start();
      }
      return;
    }
    if (runningLanes.has(t.lane)) continue; // that thread is busy; later lanes may still go
    if (running >= config.maxParallelRuns) return;
    waiting.splice(i--, 1);
    runningLanes.add(t.lane);
    running++;
    t.start();
  }
}

function schedule<T>(lane: string | undefined, fn: () => Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    waiting.push({
      lane,
      start: () => {
        // fn may throw synchronously; that's still the task ending.
        Promise.resolve()
          .then(fn)
          .then(resolve, reject)
          .finally(() => {
            running--;
            if (lane) runningLanes.delete(lane);
            else exclusiveRunning = false;
            pump();
          });
      },
    });
    pump();
  });
}

/** Run alone: after everything already running, before anything queued later. */
export function enqueue<T>(fn: () => Promise<T>): Promise<T> {
  return schedule(undefined, fn);
}

/** Run in order with its own lane, alongside other lanes when parallel runs are on. Otherwise just enqueue. */
export function enqueueLane<T>(lane: string, fn: () => Promise<T>): Promise<T> {
  return parallelRuns() ? schedule(lane, fn) : schedule(undefined, fn);
}

/** Tasks running or waiting. */
export function queueDepth(): number {
  return running + waiting.length;
}

/** Tasks that would have to finish or start before a new one could, for "waiting for another task" lines. */
export function busy(lane?: string): boolean {
  if (!parallelRuns() || !lane) return queueDepth() > 0;
  return exclusiveRunning || runningLanes.has(lane) || running >= config.maxParallelRuns || waiting.some((t) => !t.lane || t.lane === lane);
}
