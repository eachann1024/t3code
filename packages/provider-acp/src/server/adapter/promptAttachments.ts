import { type ChatAttachment, type ProviderDriverKind } from "@t3tools/contracts";
import { imageMimeTypeFromBytes } from "@t3tools/shared/image";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Ref from "effect/Ref";
import type * as EffectAcpSchema from "effect-acp/compat";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as AcpSessionRuntime from "../AcpSessionRuntime.ts";
import { isProviderNativeImageAttachment } from "@t3tools/provider-core/server/attachmentPrompt";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { type AcpAdapterV2Flavor } from "./types.ts";

export function makePromptAttachments(deps: {
  readonly fileSystem: FileSystem.FileSystem;
  readonly host: ProviderHost.ProviderHost["Service"];
  readonly flavor: AcpAdapterV2Flavor;
  readonly driver: ProviderDriverKind;
  readonly activeSessionSetup: Ref.Ref<AcpSessionRuntime.AcpSessionRuntimeStartResult | null>;
  readonly supportsImagePrompts: boolean;
}) {
  const { fileSystem, host, flavor, driver, activeSessionSetup, supportsImagePrompts } = deps;

  const imageAttachmentBlocks = Effect.fnUntraced(function* (
    attachments: ReadonlyArray<ChatAttachment>,
  ) {
    const blocks: Array<EffectAcpSchema.ContentBlock> = [];
    for (const attachment of attachments.filter(isProviderNativeImageAttachment)) {
      const path = host.resolveAttachmentPath(attachment as ChatAttachment);
      if (path === null) {
        return yield* new ProviderAdapter.ProviderAdapterProtocolError({
          driver,
          detail: `Invalid attachment id '${attachment.id}'`,
        });
      }
      const bytes = yield* fileSystem.readFile(path).pipe(
        Effect.mapError(
          (cause) =>
            new ProviderAdapter.ProviderAdapterProtocolError({
              driver,
              detail: `Failed to read attachment '${attachment.id}'`,
              reason: "attachment_unreadable",
              payload: cause,
            }),
        ),
      );
      blocks.push({
        type: "image",
        data: Buffer.from(bytes).toString("base64"),
        mimeType: imageMimeTypeFromBytes(bytes) ?? attachment.mimeType,
      });
    }
    return blocks;
  });

  const promptAttachmentBlocks = Effect.fnUntraced(function* (
    messageText: string,
    attachments: ReadonlyArray<ChatAttachment>,
  ) {
    // Without image prompts the saved path already in the message text is how the agent
    // reaches the image; a flavor's own builder checks the capabilities it is handed.
    if (!flavor.buildAttachmentPrompt) {
      return supportsImagePrompts ? yield* imageAttachmentBlocks(attachments) : [];
    }
    const setup = yield* Ref.get(activeSessionSetup);
    return yield* flavor
      .buildAttachmentPrompt({
        text: messageText,
        attachments,
        resolveAttachmentPath: host.resolveAttachmentPath,
        promptCapabilities: setup?.initializeResult.agentCapabilities?.promptCapabilities,
      })
      .pipe(
        Effect.mapError(
          (cause) =>
            new ProviderAdapter.ProviderAdapterProtocolError({
              driver,
              detail: "Failed to build ACP attachment prompt",
              payload: cause,
            }),
        ),
      );
  });

  return { imageAttachmentBlocks, promptAttachmentBlocks };
}
