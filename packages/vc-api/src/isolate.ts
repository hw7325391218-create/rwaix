import { SHARE_ENV, Worker } from "node:worker_threads";
import type { Job } from "./credentials.js";
import { VcApiError } from "./error.js";

/** What the thread answers. Errors lose their class on the way between threads. */
export type Answer = { value: unknown } | { status: number; message: string };

/** Jobs run one after another. More waiting requests than this would only time out later. */
const MAX_WAITING = 64;

let current: { worker: Worker; ready: Promise<void> } | undefined;
let last: Promise<unknown> = Promise.resolve();
let waiting = 0;

function start(): { worker: Worker; ready: Promise<void> } {
  // No options from the main program, because they can contain the loader that the entry registers itself.
  const worker = new Worker(new URL("./worker-entry.mjs", import.meta.url), { env: SHARE_ENV, execArgv: [], resourceLimits: { maxOldGenerationSizeMb: 512 } });
  const ready = new Promise<void>((resolve, reject) => {
    const failed = () => reject(new VcApiError(503, "processing failed"));
    worker.once("message", () => resolve()).once("error", failed).once("exit", failed);
  });
  ready.catch(() => undefined);
  const started = { worker, ready };
  const forget = () => { if (current === started) current = undefined; };
  // Callers only learn that something failed. The reason is for the operator.
  worker.on("error", (error) => { forget(); console.error(`The VC-API thread failed: ${String(error)}`); });
  worker.on("exit", forget);
  return started;
}

async function runNow(job: Job, timeoutMs: number): Promise<unknown> {
  const { worker, ready } = current ??= start();
  try {
    await ready;
    const answer = await new Promise<Answer>((resolve) => {
      const finish = (result: Answer) => {
        clearTimeout(timer);
        worker.off("message", finish).off("error", crashed).off("exit", crashed);
        resolve(result);
      };
      const crashed = () => finish({ status: 503, message: "processing failed" });
      const timer = setTimeout(() => {
        current = undefined;
        void worker.terminate();
        finish({ status: 503, message: "processing took too long" });
      }, timeoutMs);
      worker.on("message", finish).on("error", crashed).on("exit", crashed);
      worker.postMessage(job);
    });
    if ("value" in answer) return answer.value;
    throw new VcApiError(answer.status, answer.message);
  } finally {
    // A new thread keeps the process alive, and so does the timer of a job. An idle thread must not.
    worker.unref();
  }
}

/** Runs a job in a thread, so that a slow document cannot hold up other requests, and ends the thread if it takes too long. */
export async function runIsolated(job: Job, timeoutMs: number): Promise<unknown> {
  if (waiting >= MAX_WAITING) throw new VcApiError(503, "server is busy");
  waiting += 1;
  const result = last.then(() => runNow(job, timeoutMs));
  last = result.catch(() => undefined);
  try {
    return await result;
  } finally {
    waiting -= 1;
  }
}
