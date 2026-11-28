import { isOfficialBrandTemplate, replaceUpstreamBrandInTemplate } from "@t3tools/shared/forkBrand";
import {
  Currency,
  DateTime,
  GtInternalVar,
  Num,
  RelativeTime,
  T as RealT,
  Var as RealVar,
  createRenderPipeline,
  decodeOptions,
  getReactI18nCache,
  useGT as useRealGT,
  useLocale as useRealLocale,
  useMessages as useRealMessages,
  type RenderPreparedT,
} from "gt-react";
import { cloneElement, isValidElement, type ComponentProps, type ReactNode } from "react";

export * from "gt-react";

type RealGtFn = ReturnType<typeof useRealGT>;
type RealMessagesFn = ReturnType<typeof useRealMessages>;

interface CachedWrapper<TFn> {
  readonly locale: string;
  readonly wrapped: TFn;
}

const gtWrapperCache = new WeakMap<RealGtFn, CachedWrapper<RealGtFn>>();
const messagesWrapperCache = new WeakMap<
  RealMessagesFn,
  { readonly gt: RealGtFn; readonly wrapped: RealMessagesFn }
>();

const PRESERVED_ELEMENT_TAGS = new Set(["code", "pre", "kbd", "samp", "script", "style"]);

function getStaticTemplateText(node: ReactNode): string | null {
  if (typeof node === "string") {
    return node;
  }
  if (Array.isArray(node)) {
    if (node.every((child) => typeof child === "string" || typeof child === "number")) {
      return node.join("");
    }
    return null;
  }
  return null;
}

function replaceBrandInReactNode(node: ReactNode): ReactNode {
  if (typeof node === "string") {
    return replaceUpstreamBrandInTemplate(node);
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
    if (
      node.type === RealVar ||
      node.type === GtInternalVar ||
      (typeof node.type === "string" && PRESERVED_ELEMENT_TAGS.has(node.type))
    ) {
      return node;
    }
    if (node.props.children === undefined) {
      return node;
    }
    // Only transform static child text; never mutate props like href, title, or attributes.
    const nextChildren = replaceBrandInReactNode(node.props.children);
    if (nextChildren === node.props.children) {
      return node;
    }
    return cloneElement(node, undefined, nextChildren);
  }
  return node;
}

function shouldTransformTemplate(
  source: string,
  locale: string,
  variables: Record<string, unknown> | undefined,
): boolean {
  if (!source.includes("T3") || isOfficialBrandTemplate(source)) {
    return false;
  }
  const explicitLocale =
    variables && typeof variables.$locale === "string" ? variables.$locale : locale;
  if (explicitLocale === "en") {
    return true;
  }
  return !getReactI18nCache().lookupTranslation(explicitLocale, source, {
    ...variables,
    $locale: explicitLocale,
    $format: "ICU",
  });
}

export function useGT(...idArgs: Parameters<typeof useRealGT>): RealGtFn {
  const gt = useRealGT(...idArgs);
  const locale = useRealLocale();
  const cached = gtWrapperCache.get(gt);
  if (cached && cached.locale === locale) {
    return cached.wrapped;
  }
  const wrapped = ((...args: Parameters<RealGtFn>) => {
    const [source, variables] = args;
    if (
      typeof source === "string" &&
      shouldTransformTemplate(source, locale, variables as Record<string, unknown> | undefined)
    ) {
      return gt(replaceUpstreamBrandInTemplate(source), variables);
    }
    return gt(...args);
  }) as RealGtFn;
  gtWrapperCache.set(gt, { locale, wrapped });
  return wrapped;
}

export function useMessages(...idArgs: Parameters<typeof useRealMessages>): RealMessagesFn {
  const m = useRealMessages(...idArgs);
  const wrappedGt = useGT(...(idArgs as Parameters<typeof useRealGT>));
  const cached = messagesWrapperCache.get(m);
  if (cached && cached.gt === wrappedGt) {
    return cached.wrapped;
  }
  const wrapped = ((...args: Parameters<RealMessagesFn>) => {
    const [message, variables] = args;
    if (typeof message !== "string") {
      return m(...args);
    }
    const decoded = decodeOptions(message);
    if (decoded && typeof decoded.$_source === "string") {
      const mergedOptions =
        variables && typeof variables === "object" ? { ...decoded, ...variables } : decoded;
      return wrappedGt(decoded.$_source, mergedOptions as Parameters<RealGtFn>[1]);
    }
    return wrappedGt(message, variables as Parameters<RealGtFn>[1]);
  }) as RealMessagesFn;
  messagesWrapperCache.set(m, { gt: wrappedGt, wrapped });
  return wrapped;
}

const baseRenderPipeline = createRenderPipeline({
  Currency,
  GtInternalCurrency: Currency,
  DateTime,
  GtInternalDateTime: DateTime,
  Num,
  GtInternalNum: Num,
  RelativeTime,
  GtInternalRelativeTime: RelativeTime,
  Var: RealVar,
  GtInternalVar,
} as Parameters<typeof createRenderPipeline>[0]);

const forkRenderPreparedT: RenderPreparedT = (args) => {
  if (!args.shouldTranslate || args.targetJsxChildren == null) {
    return baseRenderPipeline.renderPreparedT({
      ...args,
      taggedSourceChildren: replaceBrandInReactNode(
        args.taggedSourceChildren,
      ) as typeof args.taggedSourceChildren,
    });
  }
  return baseRenderPipeline.renderPreparedT(args);
};

export function T(props: ComponentProps<typeof RealT>) {
  const staticText = getStaticTemplateText(props.children);
  if (staticText !== null && isOfficialBrandTemplate(staticText)) {
    return <RealT {...props} />;
  }
  return (
    <RealT {...props} {...({ _renderPreparedT: forkRenderPreparedT } as Record<string, unknown>)} />
  );
}
