import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import {
  AuthOrchestrationOperateScope,
  type ScheduledTaskListResult,
  WorkflowRequestError,
  type AuthSessionId,
  WS_METHODS,
} from "@t3tools/contracts";
import type * as ScheduledTasks from "../scheduledTasks/ScheduledTaskService.ts";
import * as Workflows from "../workflows/Workflows.ts";
import type * as WorkflowRuntime from "../workflows/WorkflowRuntime.ts";
import type * as SecretRequests from "../secrets/SecretRequests.ts";
import type * as FeedbackStore from "../feedback/FeedbackStore.ts";
import type * as GuestShareService from "../guest/GuestShareService.ts";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import type { WsRpcHandlers } from "./rpcHandlers.ts";

export const makeWorkflowHandlers = ({
  currentSession,
  currentSessionId,
  scheduledTasks,
  workflows,
  workflowDefinitions,
  secretRequests,
  feedbackStore,
  guestShares,
  serverAuth,
}: {
  readonly currentSession: EnvironmentAuth.AuthenticatedSession;
  readonly currentSessionId: AuthSessionId;
  readonly scheduledTasks: ScheduledTasks.ScheduledTaskService["Service"];
  readonly workflows: Workflows.Workflows["Service"];
  readonly workflowDefinitions: WorkflowRuntime.WorkflowDefinitions["Service"];
  readonly secretRequests: SecretRequests.SecretRequests["Service"];
  readonly feedbackStore: FeedbackStore.FeedbackStore["Service"];
  readonly guestShares: GuestShareService.GuestShareService["Service"];
  readonly serverAuth: EnvironmentAuth.EnvironmentAuth["Service"];
}) => {
  // The service's messages are built from its own attributes, so they are safe to send.
  const toWorkflowRequestError = (error: Workflows.WorkflowError) =>
    new WorkflowRequestError({ message: error.message });

  // Webhook URLs start agents; expose them only to operate-scoped sessions while keeping tasks readable.
  const withVisibleWebhookUrls = (result: ScheduledTaskListResult): ScheduledTaskListResult =>
    currentSession.scopes.includes(AuthOrchestrationOperateScope)
      ? result
      : {
          ...result,
          tasks: result.tasks.map(({ webhook: _webhook, ...task }) => task),
        };

  return {
    [WS_METHODS.workflowsSubscribe]: (input) =>
      input.changes === true ? workflows.watch : Workflows.wholeLists(workflows.watch),
    [WS_METHODS.workflowsCounts]: (_input) => workflows.counts,
    [WS_METHODS.workflowsGet]: (input) =>
      workflows.get(input.runId).pipe(Effect.mapError(toWorkflowRequestError)),
    [WS_METHODS.workflowsAbout]: (input) =>
      workflows.about(input).pipe(Effect.mapError(toWorkflowRequestError)),
    [WS_METHODS.workflowsAnswer]: (input) =>
      serverAuth.listClientSessions(currentSessionId).pipe(
        Effect.map((sessions) =>
          EnvironmentAuth.clientSessionLabel(sessions.find((session) => session.current)?.client),
        ),
        Effect.orElseSucceed(() => EnvironmentAuth.clientSessionLabel(undefined)),
        // The label names it to others; the session tells its own client the answer is its own.
        Effect.map((label) => ({ label, sessionId: currentSessionId })),
        Effect.flatMap((answeredBy) =>
          workflows.answer(
            input.runId,
            input.name,
            {
              choice: input.choice,
              ...(input.reason === undefined ? {} : { reason: input.reason }),
            },
            answeredBy,
          ),
        ),
        Effect.mapError(toWorkflowRequestError),
      ),
    [WS_METHODS.workflowsResume]: (input) =>
      workflows.resume(input.runId).pipe(Effect.mapError(toWorkflowRequestError)),
    [WS_METHODS.workflowsCancel]: (input) =>
      workflows.cancel(input.runId, input.reason).pipe(Effect.mapError(toWorkflowRequestError)),
    [WS_METHODS.workflowsGetDefinition]: (_input) => workflowDefinitions.read,
    [WS_METHODS.workflowsSaveDefinition]: (input) =>
      workflowDefinitions.save(input.name, input.source),
    [WS_METHODS.workflowsDeleteDefinition]: (input) => workflowDefinitions.remove(input.name),
    [WS_METHODS.scheduledTasksSubscribe]: (_input) =>
      scheduledTasks.subscribeList().pipe(Stream.map(withVisibleWebhookUrls)),
    [WS_METHODS.scheduledTasksUpsert]: (input) => scheduledTasks.upsert(input),
    [WS_METHODS.scheduledTasksSetEnabled]: (input) =>
      Effect.annotateCurrentSpan({ "scheduled_task.id": input.id }).pipe(
        Effect.andThen(scheduledTasks.setEnabled(input)),
      ),
    [WS_METHODS.scheduledTasksDelete]: (input) =>
      Effect.annotateCurrentSpan({ "scheduled_task.id": input.id }).pipe(
        Effect.andThen(scheduledTasks.delete(input)),
      ),
    [WS_METHODS.scheduledTasksRunNow]: (input) =>
      Effect.annotateCurrentSpan({ "scheduled_task.id": input.id }).pipe(
        Effect.andThen(scheduledTasks.runNow(input)),
      ),
    [WS_METHODS.scheduledTasksRotateWebhookToken]: (input) =>
      Effect.annotateCurrentSpan({ "scheduled_task.id": input.id }).pipe(
        Effect.andThen(scheduledTasks.rotateWebhookToken(input)),
      ),
    [WS_METHODS.guestShareCreate]: (input) =>
      Effect.annotateCurrentSpan({ "orchestration_v2.thread_id": input.threadId }).pipe(
        Effect.andThen(guestShares.create(input)),
      ),
    [WS_METHODS.secretsAnswerRequest]: (input) =>
      Effect.annotateCurrentSpan({ "orchestration_v2.thread_id": input.threadId }).pipe(
        Effect.andThen(secretRequests.answer(input)),
      ),
    [WS_METHODS.agentFeedbackAnswerRequest]: (input) => feedbackStore.answer(input),
    [WS_METHODS.scheduledTasksListWebhookDeliveries]: (input) =>
      Effect.annotateCurrentSpan({ "scheduled_task.id": input.id }).pipe(
        Effect.andThen(scheduledTasks.listWebhookDeliveries(input)),
      ),
    [WS_METHODS.scheduledTasksGetWebhookDelivery]: (input) =>
      Effect.annotateCurrentSpan({ "scheduled_task.id": input.id }).pipe(
        Effect.andThen(scheduledTasks.getWebhookDelivery(input)),
      ),
    [WS_METHODS.scheduledTasksGetHealth]: (input) =>
      Effect.annotateCurrentSpan({ "scheduled_task.id": input.id }).pipe(
        Effect.andThen(scheduledTasks.getHealth(input)),
      ),
    [WS_METHODS.scheduledTasksReplay]: (input) =>
      Effect.annotateCurrentSpan({ "scheduled_task.id": input.id }).pipe(
        Effect.andThen(scheduledTasks.replay(input)),
      ),
  } satisfies Partial<WsRpcHandlers>;
};
