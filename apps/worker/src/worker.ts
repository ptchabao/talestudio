import { cancellation, createActivities, TASK_QUEUE } from "@talestudio/pipeline";
import { Context, heartbeat } from "@temporalio/activity";
import { NativeConnection, Worker } from "@temporalio/worker";
import { AsyncResource } from "node:async_hooks";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

/** Keeps long activities alive: Temporal reschedules one whose worker stops sending heartbeats. */
function withHeartbeat<T extends object>(activities: T): T {
  const wrap = (fn: (...args: unknown[]) => Promise<unknown>) => async (...args: unknown[]) => {
    // Bound to this activity's async context, so each timer reports for its own activity.
    const beat = AsyncResource.bind(() => heartbeat());
    const timer = setInterval(beat, 15_000);
    try {
      return await cancellation.run(Context.current().cancellationSignal, () => fn(...args));
    } finally {
      clearInterval(timer);
    }
  };
  return Object.fromEntries(Object.entries(activities).map(([name, fn]) => [name, wrap(fn)])) as T;
}

async function main() {
  const connection = await NativeConnection.connect({
    address: process.env.TEMPORAL_ADDRESS ?? "localhost:7233",
    tls: process.env.TEMPORAL_API_KEY ? true : undefined,
    apiKey: process.env.TEMPORAL_API_KEY || undefined,
  });
  const worker = await Worker.create({
    connection,
    namespace: process.env.TEMPORAL_NAMESPACE ?? "default",
    taskQueue: TASK_QUEUE,
    workflowsPath: require.resolve("./workflows.ts"),
    activities: withHeartbeat(createActivities()),
    // Activities are I/O bound (waiting on GPU providers): run many per worker, scale workers horizontally.
    maxConcurrentActivityTaskExecutions: Number(process.env.WORKER_ACTIVITY_CONCURRENCY ?? 50),
    shutdownGraceTime: "5 minutes",
  });
  console.log(`[worker] polling task queue "${TASK_QUEUE}"`);
  await worker.run();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
