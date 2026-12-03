import type { BotOverrideKey, EnvironmentId } from "@t3tools/contracts";
import { T, msg, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { BotAvatar } from "../../bot-collab/BotAvatar";
import { resetBotOverrides, useBotCollabState } from "../../bot-collab/botCollabClient";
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
import { toastManager } from "../ui/toast";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

const OVERRIDE_LABELS: Readonly<Record<BotOverrideKey, string>> = {
  workerModelSelection: msg("Worker model"),
  patrol: msg("Patrol"),
  tidy: msg("Memory upkeep"),
  staleItems: msg("Stale items"),
  wrapUp: msg("Auto wrap-up"),
  workLimitMinutes: msg("Work time limit"),
};

/** Bots that set some of their own settings instead of following the global defaults. */
export function BotOverridesSettings({
  environmentId,
  readOnly,
}: {
  readonly environmentId: EnvironmentId;
  readonly readOnly: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const searchableSetting = useSearchableSetting();
  const { snapshot, connected } = useBotCollabState(environmentId);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const bots = (snapshot.bots ?? []).filter(
    (bot) => bot.deletedAt === null && bot.overrides.length > 0,
  );

  const reset = (botId?: string) => {
    setBusy(true);
    void resetBotOverrides(environmentId, botId === undefined ? {} : { botId }).then(
      () => setBusy(false),
      (error: unknown) => {
        setBusy(false);
        toastManager.add({
          type: "error",
          title: gt("Could not save"),
          description: error instanceof Error ? error.message : String(error),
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
      {bots.length === 0 ? (
        <SettingsRow
          title={
            connected || snapshot.bots?.length
              ? gt("All Bots follow the global defaults")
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
            <AlertDialogTitle>{gt("Reset all Bots to the global defaults?")}</AlertDialogTitle>
            <AlertDialogDescription>
              {gt("Every setting a Bot set for itself is cleared. This cannot be undone.")}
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
