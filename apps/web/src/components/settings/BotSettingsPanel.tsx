import { AuthOrchestrationOperateScope, type EnvironmentId } from "@t3tools/contracts";

import { useEnvironmentScope } from "../../state/session";
import { BotGlobalDefaultsSettings, useBotGlobalDefaults } from "./BotGlobalDefaultsSettings";
import { BotModelRoutingSettings } from "./BotModelRoutingSettings";
import { BotOverridesSettings } from "./BotOverridesSettings";
import { BotProjectSettings } from "./BotProjectSettings";
import { SettingsPageContainer } from "./settingsLayout";

export function BotSettingsPanel({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const readOnly = !useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const store = useBotGlobalDefaults(environmentId);
  return (
    <SettingsPageContainer>
      <BotGlobalDefaultsSettings environmentId={environmentId} store={store} readOnly={readOnly} />
      <BotOverridesSettings
        environmentId={environmentId}
        readOnly={readOnly}
        unsupported={store.unsupported}
      />
      <BotModelRoutingSettings environmentId={environmentId} readOnly={readOnly} />
      <BotProjectSettings
        environmentId={environmentId}
        readOnly={readOnly}
        repoDefaults={store.confirmed?.repoDefaults ?? null}
        onSaveDefaults={(repoDefaults) => store.save({ repoDefaults })}
      />
    </SettingsPageContainer>
  );
}
