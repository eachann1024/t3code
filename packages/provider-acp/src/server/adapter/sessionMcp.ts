import { mcpServerVariableRecord, type ResolvedMcpServer } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { type SelfInvocation, selfInvocationArgs } from "@t3tools/shared/nodeRuntime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import type * as EffectAcpSchema from "effect-acp/compat";
import * as McpProviderSession from "@t3tools/provider-core/server/mcpSession";

export interface AcpMcpContext {
  readonly servers: ReadonlyArray<EffectAcpSchema.McpServer>;
  readonly acpServers: ReadonlyArray<EffectAcpSchema.McpServer>;
  readonly httpServers: ReadonlyArray<EffectAcpSchema.McpServer>;
  readonly processEnvironment?: NodeJS.ProcessEnv;
  readonly endpoint?: string;
  readonly authorization?: string;
  /** Only proxy mode reaches the stdio and MCP-over-ACP bridges; Copilot lists every tool there. */
  readonly bridgeToolExposure?: McpProviderSession.McpToolExposureMode;
}

export function mcpToolExposureMode(
  deferMcpTools: boolean | "proxy" | undefined,
): McpProviderSession.McpToolExposureMode | undefined {
  if (deferMcpTools === "proxy") return "deferred-proxy";
  return deferMcpTools === true ? "deferred" : undefined;
}

// A GUI-subsystem executable (packaged Windows desktop) does not hold the console, so PowerShell
// neither waits for it nor captures its output or exit code; cmd.exe running a batch file does.
// cmd.exe decodes batch files with the console code page, so paths come from the (UTF-16) environment.
const ACP_MCP_CALL_LAUNCHER = [
  "@echo off",
  "setlocal EnableExtensions DisableDelayedExpansion",
  'set "ELECTRON_RUN_AS_NODE=1"',
  "if not defined T3_ACP_MCP_ENTRYPOINT goto packaged",
  '"%T3_ACP_MCP_NODE%" "%T3_ACP_MCP_ENTRYPOINT%" acp-mcp-call %*',
  "exit /b %errorlevel%",
  ":packaged",
  '"%T3_ACP_MCP_NODE%" acp-mcp-call %*',
  "",
].join("\r\n");

export const writeAcpMcpCallLauncher = Effect.fn("AcpAdapterV2.writeAcpMcpCallLauncher")(function* (
  stateDir: string,
) {
  if (!(yield* HostProcess.isWindows)) return undefined;
  const fileSystem = yield* FileSystem.FileSystem;
  const dir = `${stateDir}\\acp`;
  const launcherPath = `${dir}\\acp-mcp-call.cmd`;
  return yield* fileSystem.makeDirectory(dir, { recursive: true }).pipe(
    Effect.andThen(fileSystem.writeFileString(launcherPath, ACP_MCP_CALL_LAUNCHER)),
    Effect.as(launcherPath),
    Effect.catch((error) =>
      Effect.logWarning("Could not write the ACP terminal tool launcher.", error).pipe(
        Effect.as(undefined),
      ),
    ),
  );
});
/**
 * The user's MCP servers as ACP entries. ACP wants an absolute command, so a bare name
 * like `npx` is looked up on the agent's PATH (sent as typed if not found). Http entries
 * are dropped later for agents that don't advertise http.
 */
function acpUserMcpServers(
  servers: ReadonlyArray<ResolvedMcpServer>,
  resolveCommand: (server: string, command: string) => string,
): ReadonlyArray<EffectAcpSchema.McpServer> {
  return servers.map((server) =>
    server.transport.type === "stdio"
      ? {
          // Untyped like T3's own entry: the shape every ACP version accepts.
          name: server.name,
          command: resolveCommand(server.name, server.transport.command),
          args: [...server.transport.args],
          env: Object.entries(mcpServerVariableRecord(server.transport.env)).map(
            ([name, value]) => ({ name, value }),
          ),
        }
      : {
          type: "http" as const,
          name: server.name,
          url: server.transport.url,
          headers: Object.entries(mcpServerVariableRecord(server.transport.headers)).map(
            ([name, value]) => ({ name, value }),
          ),
        },
  );
}

export function acpMcpContext(
  session: McpProviderSession.McpProviderSessionConfig | undefined,
  self: SelfInvocation,
  mcpOverHttp: boolean | undefined,
  deferMcpTools: boolean | "proxy" | undefined,
  callLauncher: string | undefined,
  resolveCommand: (server: string, command: string) => string = (_server, command) => command,
): AcpMcpContext {
  if (session === undefined) {
    return { servers: [], acpServers: [], httpServers: [] };
  }
  const exposure = mcpToolExposureMode(deferMcpTools);
  const bridgeToolExposure = exposure === "deferred-proxy" ? exposure : undefined;
  // Both lists carry them: an agent that takes T3's server over ACP or HTTP
  // gets only that list, so the user's servers would otherwise be lost.
  const userServers = acpUserMcpServers(session.tools?.servers ?? [], resolveCommand);
  // codex-acp 1.2.0 and pi-acp drop injected HTTP servers, so HTTP is opt-in per flavor.
  return {
    servers: [
      {
        name: "t3-code",
        command: self.command,
        args: [...selfInvocationArgs(self, ["acp-mcp-bridge"])],
        env: [
          { name: "ELECTRON_RUN_AS_NODE", value: "1" },
          { name: "T3_ACP_MCP_ENDPOINT", value: session.endpoint },
          { name: "T3_ACP_MCP_AUTHORIZATION", value: session.authorizationHeader },
          ...(bridgeToolExposure === undefined
            ? []
            : [{ name: "T3_ACP_MCP_TOOL_EXPOSURE", value: bridgeToolExposure }]),
        ],
      },
      ...userServers,
    ],
    acpServers: [{ type: "acp", name: "t3-code", serverId: "t3-code" }, ...userServers],
    httpServers:
      mcpOverHttp === true
        ? [
            {
              type: "http",
              name: "t3-code",
              url: session.endpoint,
              headers: [
                { name: "Authorization", value: session.authorizationHeader },
                ...(exposure === undefined
                  ? []
                  : [{ name: McpProviderSession.MCP_TOOL_EXPOSURE_HEADER, value: exposure }]),
              ],
            },
            ...userServers,
          ]
        : [],
    endpoint: session.endpoint,
    authorization: session.authorizationHeader,
    ...(bridgeToolExposure === undefined ? {} : { bridgeToolExposure }),
    processEnvironment: {
      // The thread id every process the agent starts inherits, so a tool run
      // from its shell can find its T3 thread. Claude and Codex sessions set
      // the same variable (PortScanner.AGENT_THREAD_ENV; a string literal here
      // because this package cannot reach apps/server).
      T3CODE_THREAD_ID: session.threadId,
      T3_ACP_MCP_ENDPOINT: session.endpoint,
      T3_ACP_MCP_AUTHORIZATION: session.authorizationHeader,
      T3_ACP_MCP_NODE: self.command,
      ...(self.entrypoint === undefined ? {} : { T3_ACP_MCP_ENTRYPOINT: self.entrypoint }),
      ...(callLauncher === undefined ? {} : { T3_ACP_MCP_CALL: callLauncher }),
    },
  };
}

export function acpMcpActivation(context: AcpMcpContext) {
  return {
    mcpServers: context.servers,
    acpMcpServers: context.acpServers,
    httpMcpServers: context.httpServers,
  };
}
