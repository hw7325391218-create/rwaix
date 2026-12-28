import { parentPort } from "node:worker_threads";
import { runJob, type Job } from "./credentials.js";
import { VcApiError } from "./error.js";
import type { Answer } from "./isolate.js";

const port = parentPort!;

port.on("message", (job: Job) => {
  runJob(job).then(
    (value): Answer => ({ value }),
    (error): Answer => (error instanceof VcApiError ? { status: error.status, message: error.message } : { status: 400, message: "request failed" }),
  ).then((answer) => port.postMessage(answer));
});
port.postMessage("ready");
