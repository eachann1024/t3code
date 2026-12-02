import {
  makeSecretProviderDefinitionRegistry,
  type SecretProviderDefinition,
} from "@t3tools/secret-provider-core/shared/definition";

const builtInDefinitions: ReadonlyArray<SecretProviderDefinition> = [];

export const builtInSecretProviderDefinitions =
  makeSecretProviderDefinitionRegistry(builtInDefinitions);
