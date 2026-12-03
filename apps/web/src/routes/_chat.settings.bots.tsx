import { createFileRoute } from "@tanstack/react-router";
import { EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react";

import { BotSettingsPanel } from "../components/settings/BotSettingsPanel";
import { useSettingsScope } from "../components/settings/SettingsScopeContext";

function SettingsBotsRoute() {
  const { environment, scope } = useSettingsScope();
  const gt = useGT();
  if (!environment) {
    return (
      <p className="p-8 text-sm text-muted-foreground">
        {scope.kind === "environment"
          ? gt("Reconnect {label} to set up its Bots.", { label: scope.label })
          : gt("Connect an environment to set up its Bots.")}
      </p>
    );
  }
  return (
    <BotSettingsPanel key={environment.environmentId} environmentId={environment.environmentId} />
  );
}

export const Route = createFileRoute("/_chat/settings/bots")({
  validateSearch: (raw: Record<string, unknown>) =>
    typeof raw.environmentId === "string" && raw.environmentId.trim()
      ? { environmentId: EnvironmentId.make(raw.environmentId) }
      : {},
  component: SettingsBotsRoute,
});
