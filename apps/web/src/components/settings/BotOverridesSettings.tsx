import type { BotOverrideKey, EnvironmentId } from "@t3tools/contracts";
import { T, msg, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { BotAvatar } from "../../bot-collab/BotAvatar";
import {
  reloadBotSnapshot,
  resetBotOverrides,
  useBotCollabSelector,
} from "../../bot-collab/botCollabClient";
import { shallow } from "zustand/shallow";
import { useEnvironments } from "../../state/environments";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { settingsScopeEnvironmentLabel } from "./settingsScopeAxis";
import { useSearchableSetting } from "./settingsSearch";

const OVERRIDE_LABELS: Readonly<Record<BotOverrideKey, string>> = {
  workerModelSelection: msg("Worker model"),
  patrol: msg("Patrol"),
  tidy: msg("Memory upkeep"),
  staleItems: msg("Expired item cleanup"),
  wrapUp: msg("Auto wrap-up"),
  workLimitMinutes: msg("Work time limit"),
};

/** Bots that set some of their own settings instead of following the global defaults. */
export function BotOverridesSettings({
  environmentId,
  readOnly,
  unsupported,
}: {
  readonly environmentId: EnvironmentId;
  readonly readOnly: boolean;
  /** The server has no global defaults to inherit. */
  readonly unsupported: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const searchableSetting = useSearchableSetting();
  const {
    bots: records,
    hasSnapshot,
    error,
  } = useBotCollabSelector(
    environmentId,
    (state) => ({ bots: state.snapshot.bots, hasSnapshot: state.hasSnapshot, error: state.error }),
    shallow,
  );
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<{
    readonly title: string;
    readonly message: string;
    readonly botId: string | undefined;
    readonly reloadOnly?: true;
  } | null>(null);
  const { environments } = useEnvironments();
  const environment = environments.find((candidate) => candidate.environmentId === environmentId);
  const environmentName = environment
    ? settingsScopeEnvironmentLabel(environment, environments)
    : environmentId;
  const liveBots = (records ?? []).filter((bot) => bot.deletedAt === null);
  const inheritanceUnsupported = unsupported || liveBots.some((bot) => bot.overrides === null);
  const bots = inheritanceUnsupported
    ? []
    : liveBots.flatMap((bot) =>
        bot.overrides && bot.overrides.length > 0 ? [{ ...bot, overrides: bot.overrides }] : [],
      );

  const reload = () => {
    setBusy(true);
    void reloadBotSnapshot(environmentId).then((message) => {
      setBusy(false);
      setFailure((current) =>
        message !== null && current?.reloadOnly ? { ...current, message } : null,
      );
    });
  };

  const reset = (botId?: string) => {
    setBusy(true);
    setFailure(null);
    void resetBotOverrides(environmentId, botId === undefined ? { all: true } : { botId }).then(
      (result) => {
        setBusy(false);
        if (result.refreshError !== null) {
          setFailure({
            title: gt("Reset saved, but the Bot list could not be refreshed"),
            message: result.refreshError,
            botId,
            reloadOnly: true,
          });
        }
      },
      (error: unknown) => {
        setBusy(false);
        setFailure({
          title: gt("Could not follow the global setting"),
          message: error instanceof Error ? error.message : String(error),
          botId,
        });
      },
    );
  };

  return (
    <SettingsSection
      {...searchableSetting("bot-overrides")}
      headerAction={
        <Button
          type="button"
          size="xs"
          variant="outline"
          disabled={readOnly || busy || bots.length === 0}
          onClick={() => setConfirming(true)}
        >
          {gt("Reset all to global")}
        </Button>
      }
    >
      {failure ? (
        <SettingsRow
          title={failure.title}
          description={failure.message}
          control={
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={busy || (readOnly && !failure.reloadOnly)}
              onClick={() => (failure.reloadOnly ? reload() : reset(failure.botId))}
            >
              {gt("Retry")}
            </Button>
          }
        />
      ) : null}
      {inheritanceUnsupported ? (
        <SettingsRow title={gt("Update the server to see which Bots differ")} />
      ) : bots.length === 0 ? (
        <SettingsRow
          title={
            hasSnapshot
              ? gt("All Bots follow the global defaults")
              : error !== null
                ? gt("Could not load Bots")
                : gt("Loading Bots…")
          }
        />
      ) : (
        bots.map((bot) => (
          <SettingsRow
            key={bot.id}
            title={
              <span className="flex min-w-0 items-center gap-2">
                <BotAvatar color={bot.avatar.color} image={bot.avatar.image} size="sm" />
                <span className="truncate">{bot.name}</span>
              </span>
            }
            status={
              <span className="flex flex-wrap gap-1">
                {bot.overrides.map((key) => (
                  <Badge key={key} variant="outline" size="sm">
                    {m(OVERRIDE_LABELS[key])}
                  </Badge>
                ))}
              </span>
            }
            control={
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={readOnly || busy}
                onClick={() => reset(bot.id)}
              >
                {gt("Follow global again")}
              </Button>
            }
          />
        ))
      )}
      <AlertDialog open={confirming} onOpenChange={setConfirming}>
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {gt("Reset all Bots in {environment} to the global defaults?", {
                environment: environmentName,
              })}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {gt(
                "Every setting a Bot in {environment} set for itself is cleared. This cannot be undone.",
                { environment: environmentName },
              )}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline" />}>
              <T>Cancel</T>
            </AlertDialogClose>
            <Button
              disabled={readOnly || busy}
              onClick={() => {
                setConfirming(false);
                reset();
              }}
            >
              {gt("Reset all to global")}
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </SettingsSection>
  );
}
