import { useAtomValue } from "@effect/atom-react";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  type EnvironmentId,
  type ModelSelection,
  type ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import type { UnifiedSettings } from "@t3tools/contracts/settings";
import { createModelSelection, modelSelectionsEqual } from "@t3tools/shared/model";
import { exhaustedUsageWindow } from "@t3tools/shared/usageLimits";
import { T, useGT } from "gt-react";
import { ChevronDownIcon, ChevronUpIcon, PlusIcon, XIcon } from "lucide-react";
import { useEffect, useState } from "react";

import {
  readBotModelRouting,
  resetBotModelRouting,
  writeBotModelRouting,
  type BotModelRoutingResponse,
  type BotModelRoutingRule,
  type BotModelRoutingTable,
  type BotTaskKind,
} from "../../bot-collab/botCollabClient";
import { useNowMinute } from "../../hooks/useNowMinute";
import { useEnvironmentSettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { getCustomModelOptionsByInstance } from "../../modelSelection";
import { providerInstanceEntriesFor, type ProviderInstanceEntry } from "../../providerInstances";
import { EMPTY_SERVER_PROVIDERS, serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { TraitsPicker } from "../chat/TraitsPicker";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import {
  SETTINGS_PICKER_TRIGGER_CLASSNAME,
  SettingResetButton,
  SettingsRow,
  SettingsSection,
} from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

const UI_TASK_KIND_ORDER: ReadonlyArray<BotTaskKind> = [
  "implement",
  "fix",
  "investigate",
  "chore",
  "review",
  "web",
  "design",
  "hard",
  "gate",
];

function taskKindLabel(gt: ReturnType<typeof useGT>, kind: BotTaskKind): string {
  switch (kind) {
    case "implement":
      return gt("Implement", { $context: "bot task kind" });
    case "fix":
      return gt("Bug fix", { $context: "bot task kind" });
    case "investigate":
      return gt("Investigate", { $context: "bot task kind" });
    case "chore":
      return gt("Chore", { $context: "bot task kind" });
    case "review":
      return gt("Review", { $context: "bot task kind" });
    case "web":
      return gt("Web search", { $context: "bot task kind" });
    case "design":
      return gt("Design", { $context: "bot task kind" });
    case "hard":
      return gt("Hard problem", { $context: "bot task kind" });
    case "gate":
      return gt("Semantic gate", { $context: "bot task kind" });
  }
}

function orderRulesForDisplay(table: BotModelRoutingTable): ReadonlyArray<BotModelRoutingRule> {
  const byKind = new Map(table.rules.map((rule) => [rule.kind, rule] as const));
  return UI_TASK_KIND_ORDER.flatMap((kind) => {
    const rule = byKind.get(kind);
    return rule ? [rule] : [];
  });
}

function rulesEqual(
  left: ReadonlyArray<BotModelRoutingRule>,
  right: ReadonlyArray<BotModelRoutingRule>,
): boolean {
  if (left.length !== right.length) return false;
  const rightByKind = new Map(right.map((rule) => [rule.kind, rule] as const));
  return left.every((leftRule) => {
    const rightRule = rightByKind.get(leftRule.kind);
    if (!rightRule || leftRule.models.length !== rightRule.models.length) return false;
    return leftRule.models.every((model, index) => {
      const rightModel = rightRule.models[index];
      return rightModel !== undefined && modelSelectionsEqual(model, rightModel);
    });
  });
}

function sameSelectionId(left: ModelSelection, right: ModelSelection): boolean {
  return left.instanceId === right.instanceId && left.model === right.model;
}

function inspectSelectionStatus(input: {
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly instanceEntries: ReadonlyArray<ProviderInstanceEntry>;
  readonly modelOptionsByInstance: ReturnType<typeof getCustomModelOptionsByInstance>;
  readonly selection: ModelSelection;
  readonly now: number;
}): "unavailable" | "exhausted" | null {
  if (input.providers.length === 0) return null;
  const entry = input.instanceEntries.find(
    (candidate) => candidate.instanceId === input.selection.instanceId,
  );
  const options = input.modelOptionsByInstance.get(input.selection.instanceId) ?? [];
  const matchingOption = options.find((opt) => opt.slug === input.selection.model);
  const pickerAlreadyBadgesUnavailable = Boolean(entry && matchingOption?.isUnavailable === true);
  if (
    !entry ||
    !entry.enabled ||
    !entry.installed ||
    entry.snapshot.auth.status === "unauthenticated" ||
    !entry.isAvailable ||
    (entry.models.length > 0 && (!matchingOption || matchingOption.isUnavailable === true))
  ) {
    return pickerAlreadyBadgesUnavailable ? null : "unavailable";
  }
  if (exhaustedUsageWindow(entry.snapshot, input.now, input.selection.model) !== undefined) {
    return "exhausted";
  }
  return null;
}

function RoutingSelectionStatusBadge({
  status,
}: {
  readonly status: "unavailable" | "exhausted" | null;
}) {
  const gt = useGT();
  if (status === "unavailable") {
    return (
      <Badge variant="warning" size="sm">
        {gt("Unavailable", { $context: "model selection status" })}
      </Badge>
    );
  }
  if (status === "exhausted") {
    return (
      <Badge variant="warning" size="sm">
        {gt("Exhausted", { $context: "model quota status" })}
      </Badge>
    );
  }
  return null;
}

function RoutingModelPickerSlot({
  environmentId,
  instanceEntries,
  settings,
  providers,
  value,
  placeholderLabel,
  ariaLabel,
  disabled,
  changed,
  open,
  onOpenChange,
  getModelDisabledReason,
  onChange,
}: {
  readonly environmentId: EnvironmentId;
  readonly instanceEntries: ReadonlyArray<ProviderInstanceEntry>;
  readonly settings: UnifiedSettings;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly value: ModelSelection | null;
  readonly placeholderLabel: string;
  readonly ariaLabel: string;
  readonly disabled: boolean;
  readonly changed?: boolean;
  readonly open?: boolean;
  readonly onOpenChange?: (open: boolean) => void;
  readonly getModelDisabledReason?: (
    instanceId: ProviderInstanceId,
    model: string,
  ) => string | null;
  readonly onChange: (next: ModelSelection) => void;
}) {
  const shownInstanceId =
    value?.instanceId ?? instanceEntries[0]?.instanceId ?? ("" as ProviderInstanceId);
  const shownModel = value?.model ?? "";
  const activeEntry = instanceEntries.find((entry) => entry.instanceId === shownInstanceId);
  const modelOptionsByInstance = getCustomModelOptionsByInstance(
    settings,
    providers,
    shownInstanceId,
    shownModel,
  );

  return (
    <div className="flex min-w-0 items-center gap-1">
      <ProviderModelPicker
        environmentId={environmentId}
        disabled={disabled}
        activeInstanceId={shownInstanceId}
        model={shownModel}
        lockedProvider={null}
        instanceEntries={instanceEntries}
        modelOptionsByInstance={modelOptionsByInstance}
        isComposerOwned={false}
        triggerAriaLabel={ariaLabel}
        triggerClassName={cn(
          SETTINGS_PICKER_TRIGGER_CLASSNAME,
          "min-w-0 max-w-full",
          changed && "border-primary/60",
        )}
        {...(open !== undefined ? { open } : {})}
        {...(onOpenChange ? { onOpenChange } : {})}
        {...(getModelDisabledReason ? { getModelDisabledReason } : {})}
        {...(value === null ? { triggerLabel: placeholderLabel } : {})}
        onInstanceModelChange={(instanceId, model) => {
          if (value && instanceId === value.instanceId && model === value.model) return;
          onChange(createModelSelection(instanceId, model));
        }}
      />
      {value !== null && activeEntry ? (
        <TraitsPicker
          provider={activeEntry.driverKind}
          models={activeEntry.models}
          model={value.model}
          modelOptions={value.options ?? []}
          allowPromptInjectedEffort={false}
          disabled={disabled}
          triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
          onModelOptionsChange={(options) =>
            onChange(createModelSelection(value.instanceId, value.model, options))
          }
        />
      ) : null}
    </div>
  );
}

export function BotModelRoutingSettings({
  environmentId,
  readOnly = false,
}: {
  readonly environmentId: EnvironmentId;
  readonly readOnly?: boolean;
}) {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const settings = useEnvironmentSettings(environmentId);
  const providers =
    useAtomValue(serverEnvironment.providersValueAtom(environmentId)) ?? EMPTY_SERVER_PROVIDERS;
  const canReadRouting = useEnvironmentScope(environmentId, AuthOrchestrationReadScope);
  const hasOperateScope = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const canWriteRouting = !readOnly && hasOperateScope;
  const instanceEntries = providerInstanceEntriesFor(providers, settings, null);
  const parsedNow = Date.parse(useNowMinute());
  const nowMs = Number.isFinite(parsedNow) ? parsedNow : 0;

  const [loaded, setLoaded] = useState<BotModelRoutingResponse | null>(null);
  const [draftRules, setDraftRules] = useState<ReadonlyArray<BotModelRoutingRule> | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [resetting, setResetting] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [savedBanner, setSavedBanner] = useState<"saved" | "reset" | null>(null);
  const [addingFallbackForKind, setAddingFallbackForKind] = useState<BotTaskKind | null>(null);
  const [settingUp, setSettingUp] = useState(false);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fetches Bot model routing table from the server for this environment
  useEffect(() => {
    if (!canReadRouting) return;
    let cancelled = false;
    readBotModelRouting(environmentId).then(
      (response) => {
        if (cancelled) return;
        setLoaded(response);
        setDraftRules(orderRulesForDisplay(response.table));
        setLoadError(null);
        setLoading(false);
      },
      (error: unknown) => {
        if (cancelled) return;
        setLoadError(error instanceof Error ? error.message : String(error));
        setLoading(false);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [canReadRouting, environmentId]);

  const handleRetry = () => {
    if (!canReadRouting) return;
    setLoading(true);
    setLoadError(null);
    void readBotModelRouting(environmentId).then(
      (response) => {
        setLoaded(response);
        setDraftRules(orderRulesForDisplay(response.table));
        setLoading(false);
      },
      (error: unknown) => {
        setLoadError(error instanceof Error ? error.message : String(error));
        setLoading(false);
      },
    );
  };

  const savedRules = loaded ? orderRulesForDisplay(loaded.table) : [];
  const defaultRules = loaded ? orderRulesForDisplay(loaded.defaults) : [];
  const defaultByKind = new Map(defaultRules.map((rule) => [rule.kind, rule] as const));
  const isDirty = draftRules !== null && loaded !== null && !rulesEqual(draftRules, savedRules);
  const isDefault =
    draftRules !== null &&
    loaded !== null &&
    !loaded.fellBackToDefault &&
    rulesEqual(draftRules, defaultRules);

  const busy = saving || resetting;
  const disabled = !canWriteRouting || busy;

  const updateRuleModels = (
    kind: BotTaskKind,
    updater: (models: ReadonlyArray<ModelSelection>) => ReadonlyArray<ModelSelection>,
  ) => {
    setDraftRules((current) =>
      current
        ? current.map((rule) =>
            rule.kind === kind ? { ...rule, models: updater(rule.models) } : rule,
          )
        : current,
    );
    setSavedBanner(null);
    setActionError(null);
  };

  const handleSave = async () => {
    if (!loaded || !draftRules || !isDirty || disabled) return;
    setSaving(true);
    setActionError(null);
    try {
      const response = await writeBotModelRouting(environmentId, {
        version: 1,
        rules: draftRules,
      });
      setLoaded(response);
      setDraftRules(orderRulesForDisplay(response.table));
      setSavedBanner("saved");
      setSaving(false);
    } catch (error) {
      setActionError(error instanceof Error ? error.message : String(error));
      setSaving(false);
    }
  };

  const handleReset = async () => {
    if (!loaded || isDefault || disabled) return;
    setResetting(true);
    setActionError(null);
    try {
      const response = await resetBotModelRouting(environmentId);
      setLoaded(response);
      setDraftRules(orderRulesForDisplay(response.table));
      setAddingFallbackForKind(null);
      setSavedBanner("reset");
      setResetting(false);
    } catch (error) {
      setActionError(error instanceof Error ? error.message : String(error));
      setResetting(false);
    }
  };

  const sectionMeta = searchableSetting("bot-model-routing");

  // An empty table starts as one row with a way in, so the page does not open on blank pickers.
  const unconfigured =
    loaded !== null &&
    !loaded.fellBackToDefault &&
    !isDirty &&
    !savedRules.some((rule) => rule.models.length > 0);
  const showSetup = unconfigured && !settingUp && savedBanner === null;

  return (
    <SettingsSection
      {...sectionMeta}
      headerAction={
        canReadRouting && !showSetup ? (
          <div className="flex items-center gap-2">
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={!loaded || isDefault || disabled}
              onClick={() => void handleReset()}
            >
              {resetting ? gt("Resetting…") : gt("Reset to default")}
            </Button>
            <Button
              type="button"
              size="xs"
              disabled={!loaded || !isDirty || disabled}
              onClick={() => void handleSave()}
            >
              {saving ? gt("Saving…") : isDirty ? gt("Save") : gt("Saved")}
            </Button>
          </div>
        ) : null
      }
    >
      {!canReadRouting ? (
        <SettingsRow
          title={gt("Limited permissions")}
          description={gt("This session lacks permission to view Bot model routing.")}
        />
      ) : loading && !draftRules ? (
        <SettingsRow title={gt("Loading Bot model routing…")} />
      ) : loadError ? (
        <SettingsRow
          title={gt("Could not load Bot model routing")}
          description={loadError}
          control={
            <Button type="button" size="xs" variant="outline" onClick={handleRetry}>
              {gt("Retry")}
            </Button>
          }
        />
      ) : showSetup ? (
        <SettingsRow
          title={gt("No fallback models set up")}
          control={
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={disabled}
              onClick={() => setSettingUp(true)}
            >
              {gt("Set up")}
            </Button>
          }
        />
      ) : draftRules ? (
        <div className="flex flex-col gap-3 p-3 sm:p-4">
          <p className="text-xs text-muted-foreground">
            {gt(
              "Applies to all Bots. A Bot with a worker model tries that first; this list is only the fallback for that kind of task, in order, when it runs out of quota or fails. A Bot with no worker model still starts at the first model in the list.",
            )}
          </p>

          {loaded?.fellBackToDefault ? (
            <div
              role="alert"
              className="rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-warning-foreground"
            >
              {gt(
                "bot-model-routing.json could not be parsed; showing defaults until you save or reset.",
              )}
            </div>
          ) : null}

          {savedBanner !== null && !isDirty ? (
            <div
              role="status"
              className="rounded-lg border border-success/40 bg-success/10 px-3 py-2 text-xs text-success-foreground"
            >
              {savedBanner === "reset"
                ? gt("Restored default Bot model routing.")
                : gt("Saved as the default Bot routing for this device.")}
            </div>
          ) : null}

          {actionError ? (
            <div
              role="alert"
              className="rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive"
            >
              {actionError}
            </div>
          ) : null}

          <div className="hidden grid-cols-[7.5rem_minmax(0,15.5rem)_minmax(0,1fr)] gap-3 border-b border-border/60 pb-2 text-xs font-medium text-muted-foreground md:grid">
            <div>{gt("Task type")}</div>
            <div>{gt("First in this list")}</div>
            <div>{gt("Fallback order (when out of quota)")}</div>
          </div>

          <div className="divide-y divide-border/50">
            {draftRules.map((rule) => {
              const label = taskKindLabel(gt, rule.kind);
              const primary = rule.models[0] ?? null;
              const fallbacks = rule.models.slice(1);
              const def = defaultByKind.get(rule.kind);
              const defaultPrimary = def?.models[0] ?? null;
              const primaryChanged =
                def !== undefined &&
                (primary === null || defaultPrimary === null
                  ? primary !== defaultPrimary
                  : !modelSelectionsEqual(primary, defaultPrimary));
              const modelOptionsByInstance = getCustomModelOptionsByInstance(
                settings,
                providers,
                primary?.instanceId ?? null,
                primary?.model ?? null,
              );
              const primaryStatus = primary
                ? inspectSelectionStatus({
                    providers,
                    instanceEntries,
                    modelOptionsByInstance,
                    selection: primary,
                    now: nowMs,
                  })
                : null;

              const usedReason = (
                instanceId: ProviderInstanceId,
                model: string,
                skipFallbackIndex?: number,
              ) => {
                const candidate = { instanceId, model } as ModelSelection;
                if (primary && sameSelectionId(primary, candidate)) {
                  return gt("Already first in this list");
                }
                const duplicateFallback = fallbacks.some(
                  (fb, idx) => idx !== skipFallbackIndex && sameSelectionId(fb, candidate),
                );
                return duplicateFallback ? gt("Already in fallback order") : null;
              };

              return (
                <div
                  key={rule.kind}
                  data-bot-routing-row={rule.kind}
                  className="grid grid-cols-1 items-start gap-3 py-2.5 md:grid-cols-[7.5rem_minmax(0,15.5rem)_minmax(0,1fr)] md:items-center"
                >
                  <div className="text-sm font-medium text-foreground">{label}</div>

                  <div className="flex min-w-0 items-center gap-1.5">
                    <RoutingModelPickerSlot
                      environmentId={environmentId}
                      instanceEntries={instanceEntries}
                      settings={settings}
                      providers={providers}
                      value={primary}
                      placeholderLabel={gt("Bot's worker model, else its own")}
                      ariaLabel={gt("{task} first model", { task: label })}
                      disabled={disabled}
                      changed={primaryChanged}
                      onChange={(next) => {
                        updateRuleModels(rule.kind, (current) => [
                          next,
                          ...current.slice(1).filter((fb) => !sameSelectionId(fb, next)),
                        ]);
                      }}
                    />
                    {primary !== null ? (
                      <SettingResetButton
                        ariaLabel={gt("Bot's worker model, else its own")}
                        tooltip={gt("Bot's worker model, else its own")}
                        disabled={disabled}
                        onClick={() => updateRuleModels(rule.kind, () => [])}
                      />
                    ) : null}
                    <RoutingSelectionStatusBadge status={primaryStatus} />
                  </div>

                  <div className="flex min-w-0 flex-wrap items-center gap-2">
                    {primary === null ? (
                      <RoutingModelPickerSlot
                        environmentId={environmentId}
                        instanceEntries={instanceEntries}
                        settings={settings}
                        providers={providers}
                        value={null}
                        placeholderLabel={gt("Bot's worker model, else its own")}
                        ariaLabel={gt("{task} fallback model", { task: label })}
                        disabled
                        onChange={() => undefined}
                      />
                    ) : fallbacks.length === 0 ? (
                      <RoutingModelPickerSlot
                        environmentId={environmentId}
                        instanceEntries={instanceEntries}
                        settings={settings}
                        providers={providers}
                        value={null}
                        placeholderLabel={gt("Not set (fall back to Bot model)")}
                        ariaLabel={gt("{task} fallback model", { task: label })}
                        disabled={disabled}
                        getModelDisabledReason={(instanceId, model) =>
                          usedReason(instanceId, model)
                        }
                        onChange={(next) => {
                          updateRuleModels(rule.kind, (current) =>
                            current[0] ? [current[0], next] : [next],
                          );
                        }}
                      />
                    ) : (
                      <>
                        {fallbacks.map((fb, index) => {
                          const fbOptionsByInstance = getCustomModelOptionsByInstance(
                            settings,
                            providers,
                            fb.instanceId,
                            fb.model,
                          );
                          const fbStatus = inspectSelectionStatus({
                            providers,
                            instanceEntries,
                            modelOptionsByInstance: fbOptionsByInstance,
                            selection: fb,
                            now: nowMs,
                          });
                          return (
                            <div
                              key={`${fb.instanceId}:${fb.model}`}
                              className="flex max-w-full items-center gap-1 rounded-lg border border-border/60 bg-background/40 px-1.5 py-1"
                            >
                              {fallbacks.length > 1 ? (
                                <span className="px-0.5 text-xs tabular-nums text-muted-foreground">
                                  {index + 1}.
                                </span>
                              ) : null}
                              <RoutingModelPickerSlot
                                environmentId={environmentId}
                                instanceEntries={instanceEntries}
                                settings={settings}
                                providers={providers}
                                value={fb}
                                placeholderLabel={gt("Choose model")}
                                ariaLabel={gt("{task} fallback model {index}", {
                                  task: label,
                                  index: index + 1,
                                })}
                                disabled={disabled}
                                getModelDisabledReason={(instanceId, model) =>
                                  usedReason(instanceId, model, index)
                                }
                                onChange={(next) => {
                                  updateRuleModels(rule.kind, (current) => {
                                    const nextFallbacks = current
                                      .slice(1)
                                      .map((item, i) => (i === index ? next : item));
                                    return current[0]
                                      ? [current[0], ...nextFallbacks]
                                      : nextFallbacks;
                                  });
                                }}
                              />
                              <RoutingSelectionStatusBadge status={fbStatus} />
                              {fallbacks.length > 1 ? (
                                <div className="flex items-center">
                                  <Button
                                    type="button"
                                    size="icon-micro"
                                    variant="ghost-muted"
                                    disabled={disabled || index === 0}
                                    aria-label={gt("Move fallback earlier")}
                                    onClick={() => {
                                      updateRuleModels(rule.kind, (current) => {
                                        const list = current.slice(1);
                                        const prevItem = list[index - 1];
                                        const currItem = list[index];
                                        if (!prevItem || !currItem) return current;
                                        list[index - 1] = currItem;
                                        list[index] = prevItem;
                                        return current[0] ? [current[0], ...list] : list;
                                      });
                                    }}
                                  >
                                    <ChevronUpIcon className="size-3" />
                                  </Button>
                                  <Button
                                    type="button"
                                    size="icon-micro"
                                    variant="ghost-muted"
                                    disabled={disabled || index === fallbacks.length - 1}
                                    aria-label={gt("Move fallback later")}
                                    onClick={() => {
                                      updateRuleModels(rule.kind, (current) => {
                                        const list = current.slice(1);
                                        const currItem = list[index];
                                        const nextItem = list[index + 1];
                                        if (!currItem || !nextItem) return current;
                                        list[index] = nextItem;
                                        list[index + 1] = currItem;
                                        return current[0] ? [current[0], ...list] : list;
                                      });
                                    }}
                                  >
                                    <ChevronDownIcon className="size-3" />
                                  </Button>
                                </div>
                              ) : null}
                              <Button
                                type="button"
                                size="icon-micro"
                                variant="ghost-muted"
                                disabled={disabled}
                                aria-label={gt("Remove fallback model")}
                                onClick={() => {
                                  updateRuleModels(rule.kind, (current) => {
                                    const list = current.slice(1).filter((_, i) => i !== index);
                                    return current[0] ? [current[0], ...list] : list;
                                  });
                                }}
                              >
                                <XIcon className="size-3" />
                              </Button>
                            </div>
                          );
                        })}
                        {addingFallbackForKind === rule.kind ? (
                          <div className="flex items-center gap-1">
                            <RoutingModelPickerSlot
                              environmentId={environmentId}
                              instanceEntries={instanceEntries}
                              settings={settings}
                              providers={providers}
                              value={null}
                              open
                              onOpenChange={(open) => {
                                if (!open) setAddingFallbackForKind(null);
                              }}
                              placeholderLabel={gt("Add fallback model")}
                              ariaLabel={gt("Add fallback model for {task}", { task: label })}
                              disabled={disabled}
                              getModelDisabledReason={(instanceId, model) =>
                                usedReason(instanceId, model)
                              }
                              onChange={(next) => {
                                updateRuleModels(rule.kind, (current) =>
                                  current[0] ? [...current, next] : [next],
                                );
                                setAddingFallbackForKind(null);
                              }}
                            />
                          </div>
                        ) : (
                          <Button
                            type="button"
                            size="icon-xs"
                            variant="outline"
                            disabled={disabled}
                            aria-label={gt("Add fallback model for {task}", { task: label })}
                            onClick={() => setAddingFallbackForKind(rule.kind)}
                          >
                            <PlusIcon className="size-3.5" />
                          </Button>
                        )}
                      </>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      ) : (
        <SettingsRow title={<T>No routing rules</T>} />
      )}
    </SettingsSection>
  );
}
