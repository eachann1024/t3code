import { WsRpcGroup } from "@t3tools/contracts";
import type { RpcGroup } from "effect/rpc";
import { RpcInstrumentation } from "../observability/RpcInstrumentation.ts";

// Middleware added later wraps middleware added earlier, so instrumentation wraps authorization.
export const ServerWsRpcGroup = WsRpcGroup.middleware(RpcInstrumentation);

export type WsRpcHandlers = RpcGroup.HandlersFrom<RpcGroup.Rpcs<typeof ServerWsRpcGroup>>;
