interface TurnMessage {
  readonly role: string;
  readonly createdBy: string;
  readonly creationSource: string;
  readonly scheduledTaskId?: unknown;
  readonly senderThreadId?: unknown;
}

/** A message the owner typed in the app, not one a worker, a peer, a schedule or T3 sent. */
const isOwnerTyped = (message: TurnMessage) =>
  message.createdBy === "user" &&
  message.creationSource !== "server" &&
  message.creationSource !== "mcp" &&
  message.scheduledTaskId === undefined &&
  message.senderThreadId === undefined;

/**
 * Whether the owner participated in the running turn: at least one user message in that turn
 * (its first prompt or a message steered into it) is owner-typed. Messages are read by the turn's
 * run, never by list position, because the projection does not return a thread's messages in time
 * order.
 */
export const ownerStartedTurn = (turnUserMessages: ReadonlyArray<TurnMessage>) => {
  const userMessages = turnUserMessages.filter((message) => message.role === "user");
  return userMessages.length > 0 && userMessages.some(isOwnerTyped);
};
