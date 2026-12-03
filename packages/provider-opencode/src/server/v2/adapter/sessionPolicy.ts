import {
  type OrchestrationV2UserInputQuestion,
  type ProviderApprovalDecision,
} from "@t3tools/contracts";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import { type Rule, type RulesPolicy, type NativeForm } from "./sessionTypes.ts";

const rule = (action: string, effect: Rule["effect"]): Rule => ({ action, resource: "*", effect });

/** OpenCode hides tools for names over 64 chars and rejects names over 100; hash long thread IDs. */
export const t3McpServerName = Effect.fn("t3McpServerName")(function* (threadId: string) {
  const name = `t3-code-${threadId.replaceAll(/[^a-zA-Z0-9_-]/g, "_")}`;
  if (name.length <= 64) return name;
  const crypto = yield* Digest.Digest;
  const digest = yield* crypto
    .digest(Digest.sha256, new TextEncoder().encode(threadId))
    .pipe(Effect.orDie);
  return `t3-code-${Hex.encode(digest).slice(0, 16)}`;
});

/**
 * The user's servers are registered per directory like T3's own, so each
 * thread registers its own copies under `t3u-<thread digest>-<name>` (at most
 * 61 characters, under OpenCode's 64) and its rules allow only those.
 */
export const userMcpServerPrefix = Effect.fn("userMcpServerPrefix")(function* (threadId: string) {
  const crypto = yield* Digest.Digest;
  const digest = yield* crypto
    .digest(Digest.sha256, new TextEncoder().encode(threadId))
    .pipe(Effect.orDie);
  return `t3u-${Hex.encode(digest).slice(0, 8)}`;
});

/**
 * The rules that keep T3's MCP servers to their own thread, after the mode's:
 * the last matching rule wins, so every thread's T3 server is denied and then
 * this thread's own is allowed again, in every mode. A subagent's session
 * inherits the thread's.
 */
const mcpRules = (
  mcpServerName: string | null,
  userMcpServers: ReadonlyArray<string>,
  staleUserMcpServers: ReadonlyArray<string>,
): ReadonlyArray<Rule> => [
  ...(mcpServerName === null
    ? []
    : [
        { action: "t3-code-*", resource: "*", effect: "deny" as const },
        { action: `${mcpServerName}_*`, resource: "*", effect: "allow" as const },
      ]),
  // Registrations are shared per directory, so another thread's user servers
  // are denied even when this thread has none of its own.
  ...(mcpServerName === null && userMcpServers.length === 0 && staleUserMcpServers.length === 0
    ? []
    : [rule("t3u-*", "deny")]),
  // Only the servers settings give the thread, so one T3 failed to remove stays denied. Names may
  // hold "_", so `docs_*` also matches `docs_wiki`'s tools: the longer pattern goes last and wins.
  ...[
    ...userMcpServers.map((name) => rule(`${name}_*`, "allow")),
    ...staleUserMcpServers.map((name) => rule(`${name}_*`, "deny")),
  ].toSorted((left, right) => left.action.length - right.action.length),
];

interface UserToolRules {
  /** Registered names of the thread's MCP servers. */
  readonly mcpServers: ReadonlyArray<string>;
  /** Registered names OpenCode may still hold that settings no longer give the thread. */
  readonly staleMcpServers: ReadonlyArray<string>;
  readonly disabledSkills: ReadonlyArray<string>;
}

export const sessionRules = (
  policy: RulesPolicy,
  paths: ReadonlyArray<Rule>,
  grants: ReadonlyArray<Rule>,
  mcpServerName: string | null,
  userTools: UserToolRules,
): ReadonlyArray<Rule> => [
  ...(policy.runtimeMode === "full-access"
    ? [rule("*", "allow")]
    : [
        rule("shell", "ask"),
        rule("edit", policy.runtimeMode === "auto-accept-edits" ? "allow" : "ask"),
        rule("external_directory", "ask"),
        // The thread's other folders count as workspace; `edit` still decides whether writes ask.
        // A glob character in the path would allow sibling folders, so such a root keeps asking.
        ...(policy.workspace?.extraRoots ?? [])
          .filter((root) => !/[*?]/.test(root))
          .map((root): Rule => ({
            action: "external_directory",
            resource: `${root.replace(/\/$/, "")}/*`,
            effect: "allow",
          })),
      ]),
  ...grants,
  // Plan edits are re-allowed only for plan paths; free-tier sessions refuse denied shell/read.
  ...(policy.interactionMode === "plan" ? [rule("edit", "deny")] : []),
  ...paths,
  ...mcpRules(mcpServerName, userTools.mcpServers, userTools.staleMcpServers),
  // Skills the user switched off follow every allow, including saved grants.
  ...userTools.disabledSkills.map((name): Rule => ({
    action: "skill",
    resource: name,
    effect: "deny",
  })),
];

export const sameRules = (left: ReadonlyArray<Rule> | undefined, right: ReadonlyArray<Rule>) =>
  left?.length === right.length &&
  left.every(
    (entry, index) =>
      entry.action === right[index]?.action &&
      entry.resource === right[index]?.resource &&
      entry.effect === right[index]?.effect,
  );

// Rejection without a message stops the whole execution, meaning Cancel.
export const DECLINED = "The user declined this request.";
export const DISMISSED = "The user dismissed this question. Continue without an answer.";

// Steer before decline; otherwise the model sees only Unable to execute command and retries.
export const declinedNote = (action: string, resources: ReadonlyArray<string>) =>
  `The user declined the ${action} request${resources.length === 0 ? "" : ` (${resources.join(", ")})`}. Do not retry it; continue without it or ask the user how to proceed.`;

export const sessionGrantLabel = (action: string, save: ReadonlyArray<string>) =>
  save.every((pattern) => pattern === "*")
    ? `Allow every ${action} request this session`
    : `Allow ${save.join(", ")} this session`;

const text = (value: string | undefined, fallback: string) => value?.trim() || fallback;

export const formQuestions = (
  form: NativeForm,
):
  | { readonly questions: ReadonlyArray<OrchestrationV2UserInputQuestion> }
  | { readonly unsupported: string } => {
  const questions: Array<OrchestrationV2UserInputQuestion> = [];
  for (const [index, field] of form.fields.entries()) {
    if (field.type === "external") return { unsupported: "a link to open" };
    if (field.type !== "string" && field.type !== "multiselect") {
      return { unsupported: `a ${field.type} value` };
    }
    if (field.hidden === true) return { unsupported: "a hidden field" };
    if ((field.when?.length ?? 0) > 0) return { unsupported: "a field that depends on another" };
    const header = text(field.title, `Question ${index + 1}`);
    const options = (field.options ?? []).map((option) => {
      const label = text(option.label, text(option.value, "Option"));
      return { label, description: text(option.description, label), value: option.value };
    });
    questions.push({
      id: field.key,
      header,
      question: text(field.description, header),
      options,
      multiSelect: field.type === "multiselect",
      allowCustomAnswer: field.custom === true || options.length === 0,
      ...(field.required === true || (field.type === "multiselect" && (field.minItems ?? 0) > 0)
        ? { required: true }
        : {}),
    });
  }
  return { questions };
};

export const formAnswer = (form: NativeForm, answers: Readonly<Record<string, unknown>>) => {
  const answer: Record<string, string | ReadonlyArray<string>> = {};
  for (const field of form.fields) {
    const raw = answers[field.key];
    const values = (Array.isArray(raw) ? raw : [raw]).filter(
      (value): value is string => typeof value === "string" && value.trim().length > 0,
    );
    // An explicit empty list answers an optional multiselect with "none".
    if (field.type === "multiselect" && (Array.isArray(raw) || values.length > 0)) {
      answer[field.key] = values;
    } else if (values.length > 0) {
      answer[field.key] = values.join(", ");
    }
  }
  return answer;
};

export const approves = (decision: ProviderApprovalDecision) =>
  decision === "accept" || decision === "acceptForSession" || decision === "acceptAlways";

export const permissionGone = {
  PermissionNotFoundError: () => Effect.void,
  SessionNotFoundError: () => Effect.void,
};
export const formGone = {
  FormNotFoundError: () => Effect.void,
  FormAlreadySettledError: () => Effect.void,
  SessionNotFoundError: () => Effect.void,
};

export const agentPaths = (rules: ReadonlyArray<Rule>) =>
  rules.filter(
    (entry) =>
      entry.effect === "allow" &&
      entry.resource !== "*" &&
      (entry.action === "edit" || entry.action === "external_directory"),
  );
