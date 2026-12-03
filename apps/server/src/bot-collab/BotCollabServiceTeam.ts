import { DEFAULT_BOT_PATROL, applyBotPatrolPatch } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Result from "effect/Result";
import * as Struct from "effect/Struct";
import * as BotHome from "./BotHome.ts";
import * as BotVault from "./BotVault.ts";
import { BOT_DESCRIPTION_MAX_LENGTH, BOT_NAME_MAX_LENGTH } from "./types.ts";
import type {
  BotPatrolSettings,
  BotPatrolUpdatePatch,
  BotRecord,
  BotTeamChangeFields,
} from "./types.ts";
import { type BotTeamMember } from "./BotCollabServiceTypes.ts";
import { type BotCollabService } from "./BotCollabServiceTag.ts";
import {
  makeBotCollabError,
  clipText,
  fileFailure,
  type makeBotCollabContext,
} from "./BotCollabServiceShared.ts";
import { type makeBotProfiles } from "./BotCollabServiceProfiles.ts";
import { type makeBotSnapshots } from "./BotCollabServiceSnapshots.ts";
import { type makeBotActivity } from "./BotCollabServiceActivity.ts";
import { type makeBotSettings } from "./BotCollabServiceSettings.ts";
import { type makeBotRoutines } from "./BotCollabServiceRoutines.ts";

const MAX_TEAM_CHANGES_PER_HOUR = 20;
const MAX_LIVE_BOTS = 12;
/** Bots the lead created that the owner has not switched on yet. */
const MAX_BOTS_AWAITING_OWNER = 3;
const TEAM_SOUL_READ_MAX_CHARS = 20_000;

/** The part of a patrol schedule a lead may change, in the shape that puts it back. */
const patrolScheduleOf = (patrol: BotPatrolSettings): BotPatrolUpdatePatch => ({
  on: patrol.on,
  mode: patrol.mode,
  intervalHours: patrol.intervalHours,
  from: patrol.from,
  to: patrol.to,
  times: patrol.times,
  days: patrol.days,
  focus: patrol.focus,
});

/** The patrol fields `patch` really changes, as they were and as they become; null when none do. */
const patrolFieldChanges = (current: BotPatrolSettings, patch: BotPatrolUpdatePatch) => {
  const was = patrolScheduleOf(current);
  const next = patrolScheduleOf(applyBotPatrolPatch(current, patch));
  const keys = (Object.keys(was) as Array<keyof BotPatrolUpdatePatch>).filter(
    (key) => !Equal.equals(was[key], next[key]),
  );
  return keys.length === 0
    ? null
    : { before: Struct.pick(was, keys), after: Struct.pick(next, keys) };
};

export const makeBotTeam = (
  deps: Pick<ReturnType<typeof makeBotCollabContext>, "store" | "ensureHome" | "nowIso" | "newId"> &
    Pick<ReturnType<typeof makeBotProfiles>, "createBot" | "updateBot"> &
    Pick<ReturnType<typeof makeBotSnapshots>, "publishSnapshot"> &
    Pick<ReturnType<typeof makeBotActivity>, "recordQuiet"> &
    Pick<ReturnType<typeof makeBotSettings>, "resetBotOverrides"> &
    Pick<ReturnType<typeof makeBotRoutines>, "wakePatrol">,
) => {
  const {
    store,
    ensureHome,
    nowIso,
    createBot,
    newId,
    publishSnapshot,
    updateBot,
    recordQuiet,
    resetBotOverrides,
    wakePatrol,
  } = deps;

  const teamMemberOf = Effect.fn("BotCollabService.teamMemberOf")(function* (bot: BotRecord) {
    const items = yield* store.listItemsByBot(bot.id);
    const open = items.filter((item) => item.state !== "done" && item.state !== "dropped");
    const member: BotTeamMember = {
      botId: bot.id,
      name: bot.name,
      role: bot.role ?? "member",
      description: bot.description,
      paused: bot.paused,
      awaitingOwner: bot.paused && (bot.createdByBotId ?? null) !== null,
      patrolOn: bot.patrol.on && !bot.patrol.parked,
      openItems: open.length,
      waitingItems: open.filter((item) => item.state === "waiting").length,
    };
    return { member, open };
  });

  /** Rejects text a lead may not put into a Bot's SOUL.md; null when it is fine. */
  const teamSoulProblem = Effect.fn("BotCollabService.teamSoulProblem")(function* (soul: string) {
    if (soul.trim().length === 0) return "`soul` cannot be empty.";
    if (soul.length > BotHome.BOT_FILE_MAX_CHARS) return "That SOUL.md is too long to save.";
    if (yield* Effect.promise(() => BotVault.containsAnySecret(soul))) {
      return "SOUL.md cannot hold passwords, keys, or tokens. Put them in the vault instead.";
    }
    return null;
  });

  const teamAction: BotCollabService["Service"]["teamAction"] = Effect.fn(
    "BotCollabService.teamAction",
  )(function* (input) {
    const lead = yield* store.getBotByHomeThread(input.callerThreadId);
    if (!lead || lead.deletedAt !== null || lead.role !== "lead") {
      return yield* makeBotCollabError(
        "unauthorized",
        "Only the lead Bot manages the team. Your owner names the lead in Bot settings.",
      );
    }
    const bots = yield* store.listBots();

    if (input.action === "list") {
      const members: Array<BotTeamMember> = [];
      for (const bot of bots) members.push((yield* teamMemberOf(bot)).member);
      return { members, message: `${members.length} Bots, you included.` };
    }

    if (input.action === "read") {
      const target = bots.find((bot) => bot.id === input.targetBotId);
      if (!target) {
        return yield* makeBotCollabError(
          "bot_not_found",
          `Bot ${input.targetBotId ?? "(no targetBotId)"} was not found.`,
        );
      }
      const home = yield* ensureHome(target);
      const files = yield* Effect.tryPromise({
        try: () => BotHome.readBotFiles(home.homeDir),
        catch: fileFailure("read"),
      });
      const { member, open } = yield* teamMemberOf(target);
      return {
        member,
        soul: clipText(files.soul, TEAM_SOUL_READ_MAX_CHARS),
        items: open.map(
          (item) =>
            `#${item.number} [${item.id}] (${item.state}${item.waitingReason ? `: ${item.waitingReason}` : ""}) ${item.title}`,
        ),
        message: `${target.name}: ${open.length} open Items.`,
      };
    }

    if (lead.paused) {
      return yield* makeBotCollabError(
        "bot_paused",
        "You are switched off, so you cannot change the team right now.",
      );
    }
    const now = yield* nowIso;
    const recentChanges = yield* store.countTeamChangesSince({
      actorBotId: lead.id,
      sinceIso: DateTime.formatIso(DateTime.makeUnsafe(Date.parse(now) - 60 * 60 * 1000)),
    });
    if (recentChanges >= MAX_TEAM_CHANGES_PER_HOUR) {
      return yield* makeBotCollabError(
        "rate_limited",
        `You already changed the team ${recentChanges} times in the last hour. Stop and tell your owner what is still missing.`,
      );
    }
    const reason = input.reason?.trim() ?? "";
    const name = input.name?.trim();
    if (name !== undefined && (name.length === 0 || name.length > BOT_NAME_MAX_LENGTH)) {
      return yield* makeBotCollabError(
        "invalid_request",
        `A Bot name needs 1 to ${BOT_NAME_MAX_LENGTH} characters.`,
      );
    }
    const description = input.description?.trim();
    if (description !== undefined && description.length > BOT_DESCRIPTION_MAX_LENGTH) {
      return yield* makeBotCollabError(
        "invalid_request",
        `Bot description cannot exceed ${BOT_DESCRIPTION_MAX_LENGTH} characters.`,
      );
    }
    if (input.soul !== undefined) {
      const problem = yield* teamSoulProblem(input.soul);
      if (problem !== null) return yield* makeBotCollabError("invalid_request", problem);
    }

    if (input.action === "create") {
      if (name === undefined) {
        return yield* makeBotCollabError("invalid_request", "`name` is required to create a Bot.");
      }
      if (bots.length >= MAX_LIVE_BOTS) {
        return yield* makeBotCollabError(
          "invalid_request",
          `There are already ${bots.length} Bots, which is the limit. Give the job to one of them.`,
        );
      }
      const waiting = bots.filter((bot) => bot.paused && (bot.createdByBotId ?? null) !== null);
      if (waiting.length >= MAX_BOTS_AWAITING_OWNER) {
        return yield* makeBotCollabError(
          "invalid_request",
          `${waiting.length} Bots you created are still switched off (${waiting.map((bot) => bot.name).join(", ")}). Your owner has to switch them on or delete them before you create another.`,
        );
      }
      const created = yield* createBot({
        name,
        description,
        projectId: lead.projectId,
        createdByBotId: lead.id,
      });
      const createdSoul =
        input.soul === undefined ? undefined : BotHome.persistedBotFileText(input.soul);
      if (createdSoul !== undefined) {
        yield* Effect.tryPromise({
          try: () => BotHome.writeBotFiles(created.homeDir, { soul: createdSoul }),
          catch: fileFailure("save"),
        });
      }
      const change = yield* store.insertTeamChange({
        id: yield* newId("botteam"),
        actorBotId: lead.id,
        targetBotId: created.id,
        kind: "create",
        summary: `Created ${created.name}${reason ? `: ${reason}` : ""}`,
        before: {},
        after: {
          name: created.name,
          description: created.description,
          ...(createdSoul !== undefined ? { soul: createdSoul } : {}),
        },
        createdAt: now,
        undoneAt: null,
      });
      yield* publishSnapshot;
      return {
        member: (yield* teamMemberOf(created)).member,
        changeId: change.id,
        message: `"${created.name}" (botId: ${created.id}) exists but is switched off: it does nothing and costs nothing until your owner switches it on in Bot settings. Tell your owner it is waiting; you cannot switch it on and it will refuse handovers until then.`,
      };
    }

    // `update`
    const target = bots.find((bot) => bot.id === input.targetBotId);
    if (!target) {
      return yield* makeBotCollabError(
        "bot_not_found",
        `Bot ${input.targetBotId ?? "(no targetBotId)"} was not found.`,
      );
    }
    if (target.id === lead.id) {
      return yield* makeBotCollabError(
        "invalid_request",
        "You cannot change yourself with `bot_team`. Use `bot_profile` for your name, description or avatar; your owner changes the rest.",
      );
    }
    if (input.paused === false) {
      return yield* makeBotCollabError(
        "unauthorized",
        "Only your owner switches a Bot on. You may switch one off.",
      );
    }
    const home = yield* ensureHome(target);
    const files = yield* Effect.tryPromise({
      try: () => BotHome.readBotFiles(home.homeDir),
      catch: fileFailure("read"),
    });
    const before: { -readonly [K in keyof BotTeamChangeFields]: BotTeamChangeFields[K] } = {};
    const after: { -readonly [K in keyof BotTeamChangeFields]: BotTeamChangeFields[K] } = {};
    if (name !== undefined && name !== target.name) {
      before.name = target.name;
      after.name = name;
    }
    if (description !== undefined && description !== target.description) {
      before.description = target.description;
      after.description = description;
    }
    if (input.avatarColor !== undefined && input.avatarColor !== target.avatar.color) {
      before.avatarColor = target.avatar.color;
      after.avatarColor = input.avatarColor;
    }
    if (input.paused === true && !target.paused) {
      before.paused = false;
      after.paused = true;
    }
    const patrolChange =
      input.patrol === undefined ? null : patrolFieldChanges(target.patrol, input.patrol);
    if (patrolChange !== null) {
      before.patrol = patrolChange.before;
      before.patrolOverridden = target.overrides.includes("patrol");
      after.patrol = patrolChange.after;
    }
    if (input.soul !== undefined) {
      const writtenSoul = BotHome.persistedBotFileText(input.soul);
      if (writtenSoul !== files.soul) {
        before.soul = files.soul;
        after.soul = writtenSoul;
      }
    }
    const changed = Object.keys(after);
    if (changed.length === 0) {
      return yield* makeBotCollabError(
        "invalid_request",
        `Nothing would change: ${target.name} already has those values.`,
      );
    }
    if (after.soul !== undefined) {
      const raced = yield* Effect.tryPromise({
        try: () =>
          BotHome.writeBotFiles(home.homeDir, {
            soul: after.soul,
            soulChangedAt: files.soulChangedAt,
          }),
        catch: fileFailure("save"),
      });
      if (raced !== null) {
        return yield* makeBotCollabError(
          "bot_files_changed",
          `${target.name}'s SOUL.md changed while you were editing it. Read it again, then send the edit again.`,
        );
      }
    }
    const recordChanged =
      after.name !== undefined ||
      after.description !== undefined ||
      after.avatarColor !== undefined ||
      after.paused !== undefined ||
      after.patrol !== undefined;
    if (recordChanged) {
      const applied = yield* Effect.result(
        updateBot({
          botId: target.id,
          ...(after.name !== undefined ? { name: after.name } : {}),
          ...(after.description !== undefined ? { description: after.description } : {}),
          ...(after.avatarColor !== undefined ? { avatarPatch: { color: after.avatarColor } } : {}),
          ...(after.paused !== undefined ? { paused: after.paused } : {}),
          ...(after.patrol !== undefined ? { patrol: after.patrol } : {}),
        }),
      );
      if (Result.isFailure(applied)) {
        // The record refused the change, so SOUL.md goes back too: one change lands whole or not at all.
        if (before.soul !== undefined) {
          yield* Effect.promise(() =>
            BotHome.writeBotFiles(home.homeDir, { soul: before.soul }, { verbatim: true }).catch(
              () => null,
            ),
          );
        }
        return yield* applied.failure;
      }
    }
    const what = changed.map((key) => (key === "soul" ? "SOUL.md" : key)).join(", ");
    const change = yield* store.insertTeamChange({
      id: yield* newId("botteam"),
      actorBotId: lead.id,
      targetBotId: target.id,
      kind: "update",
      summary: `Changed ${what}${reason ? `: ${reason}` : ""}`,
      before,
      after,
      createdAt: now,
      undoneAt: null,
    });
    yield* recordQuiet({
      threadId: target.homeThreadId,
      dedupeKey: `team-change:${change.id}`,
      line: `${lead.name}, the lead Bot, changed your ${what}${reason ? ` (${reason})` : ""}. It is in effect now; your owner can take it back.`,
      notice: {
        title: `Changed by ${lead.name}`,
        detail: what,
        secondaryDetail: reason || null,
        status: "info",
      },
    }).pipe(Effect.ignoreCause({ log: true }));
    yield* publishSnapshot;
    const fresh = (yield* store.getBot(target.id)) ?? target;
    return {
      member: (yield* teamMemberOf(fresh)).member,
      changeId: change.id,
      message: `Changed ${fresh.name}: ${what}. It is in effect now and your owner can take it back.`,
    };
  });

  const undoTeamChange: BotCollabService["Service"]["undoTeamChange"] = Effect.fn(
    "BotCollabService.undoTeamChange",
  )(function* (input) {
    const change = yield* store.getTeamChange(input.changeId);
    if (!change) {
      return yield* makeBotCollabError(
        "request_not_found",
        `Team change ${input.changeId} was not found.`,
      );
    }
    if (change.kind === "create") {
      return yield* makeBotCollabError(
        "invalid_request",
        "A Bot the lead created is removed by deleting it.",
      );
    }
    if (change.undoneAt !== null) {
      return yield* makeBotCollabError("invalid_request", "This change was already taken back.");
    }
    const target = yield* store.getBot(change.targetBotId);
    if (!target) {
      return yield* makeBotCollabError(
        "bot_not_found",
        "The Bot this change was made to no longer exists.",
      );
    }
    const home = yield* ensureHome(target);
    const previousSoul = change.before.soul;
    if (previousSoul !== undefined) {
      const files = yield* Effect.tryPromise({
        try: () => BotHome.readBotFiles(home.homeDir),
        catch: fileFailure("read"),
      });
      // Compare the bytes the write stored. A record from before this fix still holds the request
      // text; `persistedBotFileText` is what that write put on disk. A later edit does not match.
      const recordedSoul = change.after.soul;
      if (recordedSoul === undefined || files.soul !== BotHome.persistedBotFileText(recordedSoul)) {
        return yield* makeBotCollabError(
          "bot_files_changed",
          `${target.name}'s SOUL.md was edited after this change, so it cannot be taken back automatically. Edit it in Bot settings.`,
        );
      }
      const raced = yield* Effect.tryPromise({
        try: () =>
          BotHome.writeBotFiles(
            home.homeDir,
            {
              soul: previousSoul,
              soulChangedAt: files.soulChangedAt,
            },
            { verbatim: true },
          ),
        catch: fileFailure("save"),
      });
      if (raced !== null) {
        return yield* makeBotCollabError(
          "bot_files_changed",
          `${target.name}'s SOUL.md changed just now. Try again.`,
        );
      }
    }
    const before = change.before;
    // Only what the lead really changed goes back; older records hold the whole schedule.
    const reverted =
      before.patrol === undefined || change.after.patrol === undefined
        ? null
        : patrolFieldChanges(
            applyBotPatrolPatch(DEFAULT_BOT_PATROL, before.patrol),
            change.after.patrol,
          );
    const restoresInheritance =
      before.patrolOverridden === false &&
      reverted !== null &&
      Object.keys(reverted.before).some((key) => key !== "focus");
    const patrolRestore = !restoresInheritance
      ? reverted?.before
      : reverted.before.focus === undefined
        ? undefined
        : { focus: reverted.before.focus };
    if (
      before.name !== undefined ||
      before.description !== undefined ||
      before.avatarColor !== undefined ||
      before.paused !== undefined ||
      patrolRestore !== undefined
    ) {
      yield* updateBot({
        botId: target.id,
        ...(before.name !== undefined ? { name: before.name } : {}),
        ...(before.description !== undefined ? { description: before.description } : {}),
        ...(before.avatarColor !== undefined ? { avatarPatch: { color: before.avatarColor } } : {}),
        ...(before.paused !== undefined ? { paused: before.paused } : {}),
        ...(patrolRestore !== undefined ? { patrol: patrolRestore } : {}),
      });
    }
    if (restoresInheritance) {
      yield* resetBotOverrides({ botId: target.id, fields: ["patrol"] });
      yield* wakePatrol(target.id).pipe(Effect.ignoreCause({ log: true }));
    }
    const now = yield* nowIso;
    yield* store.markTeamChangeUndone({ changeId: change.id, now });
    const what = Object.keys(change.after)
      .map((key) => (key === "soul" ? "SOUL.md" : key))
      .join(", ");
    yield* recordQuiet({
      threadId: target.homeThreadId,
      dedupeKey: `team-undo:${change.id}`,
      line: `Your owner took back the lead's change to your ${what}. The earlier values are in effect again.`,
    }).pipe(Effect.ignoreCause({ log: true }));
    const actor = yield* store.getBot(change.actorBotId);
    if (actor) {
      yield* recordQuiet({
        threadId: actor.homeThreadId,
        dedupeKey: `team-undo-actor:${change.id}`,
        line: `Your owner took back your change to ${target.name} (${what}). Do not make it again unless they ask.`,
      }).pipe(Effect.ignoreCause({ log: true }));
    }
    yield* publishSnapshot;
    return { ...change, undoneAt: now };
  });

  return { teamAction, undoTeamChange };
};
