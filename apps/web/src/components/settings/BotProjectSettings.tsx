import { AuthOrchestrationOperateScope, type EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useEffect, useState } from "react";

import {
  readBotRepoSettings,
  writeBotRepoSettings,
  type BotRepoSettings,
} from "../../bot-collab/botCollabClient";
import { useEnvironmentScope } from "../../state/session";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Switch } from "../ui/switch";
import { toastManager } from "../ui/toast";
import { SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

function ProjectRow(props: {
  readonly environmentId: EnvironmentId;
  readonly saved: BotRepoSettings;
  readonly disabled: boolean;
  readonly onSaved: (settings: BotRepoSettings) => void;
}) {
  const gt = useGT();
  const [draft, setDraft] = useState(props.saved);
  const [saving, setSaving] = useState(false);
  const dirty =
    draft.autoMerge !== props.saved.autoMerge ||
    draft.setupCommand !== props.saved.setupCommand ||
    draft.checkCommand !== props.saved.checkCommand ||
    draft.installCommand !== props.saved.installCommand ||
    draft.prebuildCommand !== props.saved.prebuildCommand;
  const save = async () => {
    setSaving(true);
    try {
      props.onSaved(await writeBotRepoSettings(props.environmentId, draft));
      setSaving(false);
    } catch (error) {
      setSaving(false);
      toastManager.add({
        type: "error",
        title: gt("Could not save"),
        description: error instanceof Error ? error.message : String(error),
      });
    }
  };
  const field = (
    label: string,
    key: "setupCommand" | "checkCommand" | "installCommand" | "prebuildCommand",
    placeholder: string,
  ) => (
    <label className="flex flex-col gap-1 text-xs text-muted-foreground">
      {label}
      <Input
        size="sm"
        value={draft[key]}
        disabled={props.disabled}
        placeholder={placeholder}
        onChange={(event) => setDraft({ ...draft, [key]: event.currentTarget.value })}
      />
    </label>
  );
  return (
    <div className="flex flex-col gap-3 border-t border-border/60 p-3 first:border-t-0 sm:p-4">
      <div className="flex items-center justify-between gap-3">
        <span className="min-w-0 truncate font-mono text-xs text-foreground">
          {props.saved.repoPath}
        </span>
        <Button
          type="button"
          size="xs"
          disabled={!dirty || saving || props.disabled}
          onClick={() => void save()}
        >
          {saving ? gt("Saving…") : dirty ? gt("Save") : gt("Saved")}
        </Button>
      </div>
      <label className="flex items-center justify-between gap-3 text-sm">
        <span>{gt("Merge finished work into the project's branch")}</span>
        <Switch
          checked={draft.autoMerge}
          disabled={props.disabled}
          onCheckedChange={(autoMerge) => setDraft({ ...draft, autoMerge })}
        />
      </label>
      {field(gt("Run in each new worker folder"), "setupCommand", "pnpm install")}
      {draft.autoMerge ? (
        <>
          {field(gt("Run after a merge to check it"), "checkCommand", "npm test")}
          {field(gt("Run beside the check"), "prebuildCommand", "npm run build")}
          {field(gt("Run after the check passes"), "installCommand", "npm run build")}
        </>
      ) : null}
    </div>
  );
}

/** Projects a Bot has worked in. Nothing here runs by itself until it is switched on. */
export function BotProjectSettings(props: {
  readonly environmentId: EnvironmentId;
  readonly readOnly?: boolean;
}) {
  const searchableSetting = useSearchableSetting();
  const canOperate = useEnvironmentScope(props.environmentId, AuthOrchestrationOperateScope);
  const [rows, setRows] = useState<ReadonlyArray<BotRepoSettings> | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads the project list from the server when the page opens
  useEffect(() => {
    let cancelled = false;
    readBotRepoSettings(props.environmentId).then(
      (loaded) => {
        if (!cancelled) setRows(loaded);
      },
      () => {
        if (!cancelled) setRows([]);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [props.environmentId]);
  if (rows === null || rows.length === 0) return null;
  return (
    <SettingsSection {...searchableSetting("bot-projects")}>
      {rows.map((row) => (
        <ProjectRow
          key={row.repoPath}
          environmentId={props.environmentId}
          saved={row}
          disabled={props.readOnly === true || !canOperate}
          onSaved={(next) =>
            setRows((current) =>
              (current ?? []).map((entry) => (entry.repoPath === next.repoPath ? next : entry)),
            )
          }
        />
      ))}
    </SettingsSection>
  );
}
