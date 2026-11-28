import { replaceUpstreamBrandName } from "@t3tools/shared/forkBrand";
import {
  T as RealT,
  Var as RealVar,
  useGT as useRealGT,
  useLocale as useRealLocale,
  useMessages as useRealMessages,
} from "gt-react";
import { cloneElement, isValidElement, type ComponentProps, type ReactNode } from "react";

export * from "gt-react";

function replaceBrandInReactNode(node: ReactNode): ReactNode {
  if (typeof node === "string") {
    return replaceUpstreamBrandName(node);
  }
  if (Array.isArray(node)) {
    let changed = false;
    const mapped = node.map((child) => {
      const next = replaceBrandInReactNode(child);
      if (next !== child) {
        changed = true;
      }
      return next;
    });
    return changed ? mapped : node;
  }
  if (isValidElement<{ readonly children?: ReactNode }>(node)) {
    if (node.type === RealVar) {
      return node;
    }
    if (node.props.children === undefined) {
      return node;
    }
    const nextChildren = replaceBrandInReactNode(node.props.children);
    if (nextChildren === node.props.children) {
      return node;
    }
    return cloneElement(node, undefined, nextChildren);
  }
  return node;
}

export function useGT(id?: string): ReturnType<typeof useRealGT> {
  const gt = useRealGT(id);
  return ((...args: Parameters<ReturnType<typeof useRealGT>>) => {
    const resolved = gt(...args);
    return typeof resolved === "string" ? replaceUpstreamBrandName(resolved) : resolved;
  }) as ReturnType<typeof useRealGT>;
}

export function useMessages(id?: string): ReturnType<typeof useRealMessages> {
  const m = useRealMessages(id);
  return ((...args: Parameters<ReturnType<typeof useRealMessages>>) => {
    const resolved = m(...args);
    return typeof resolved === "string" ? replaceUpstreamBrandName(resolved) : resolved;
  }) as ReturnType<typeof useRealMessages>;
}

export function T(props: ComponentProps<typeof RealT>) {
  const locale = useRealLocale();
  if (locale === "en") {
    return <RealT {...props}>{replaceBrandInReactNode(props.children)}</RealT>;
  }
  return <RealT {...props} />;
}
