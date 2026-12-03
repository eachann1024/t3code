import * as Effect from "effect/Effect";

export type TaskLifecycleState =
  | "queued"
  | "running"
  | "waiting_question"
  | "waiting_gate"
  | "landing"
  | "completed"
  | "failed"
  | "cancelled";

const transitions: Record<TaskLifecycleState, ReadonlyArray<TaskLifecycleState>> = {
  queued: ["running", "waiting_question", "waiting_gate", "completed", "failed", "cancelled"],
  running: ["queued", "waiting_question", "landing", "completed", "failed", "cancelled"],
  waiting_question: ["queued", "running", "completed", "failed", "cancelled"],
  waiting_gate: ["queued", "running", "failed", "cancelled"],
  landing: ["completed", "failed", "cancelled"],
  completed: [],
  failed: ["queued", "cancelled"],
  cancelled: [],
};

export const allowTaskTransition = Effect.fn("TaskLifecycle.allowTransition")(function* (
  taskId: string,
  from: TaskLifecycleState,
  to: TaskLifecycleState,
) {
  if (transitions[from].includes(to)) return true;
  yield* Effect.logWarning("Rejected task lifecycle transition", { taskId, from, to });
  return false;
});
