/**
 * Lightweight React 19 JSX runtime used only under Vitest (`vitest.config.ts`).
 *
 * React 19's development `jsxDEV` allocates `Error("react-stack-top-frame")`,
 * calls `console.createTask(...)` (which makes `react-dom` wrap every fiber
 * render in `debugTask.run(fn.bind(...))`), defines 5 descriptors, and freezes
 * every element and props object. Keeping only element creation and child-key
 * validation avoids that dev-stack overhead while keeping `React.act()` and
 * missing-key warnings intact.
 */

const REACT_ELEMENT_TYPE = Symbol.for("react.transitional.element");
const REACT_FRAGMENT_TYPE = Symbol.for("react.fragment");
const REACT_LAZY_TYPE = Symbol.for("react.lazy");

interface ValidatableNode {
  $$typeof?: symbol;
  _store?: { validated: number };
  _payload?: { status?: string; value?: unknown };
}

function markValidated(node: unknown): void {
  if (typeof node !== "object" || node === null) return;
  const record = node as ValidatableNode;
  if (record.$$typeof === REACT_ELEMENT_TYPE) {
    if (record._store) record._store.validated = 1;
  } else if (record.$$typeof === REACT_LAZY_TYPE) {
    if (record._payload?.status === "fulfilled") {
      markValidated(record._payload.value);
    } else if (record._store) {
      record._store.validated = 1;
    }
  }
}

function coerceKey(value: unknown): string {
  if (typeof value === "string") return value;
  if (
    typeof value === "number" ||
    typeof value === "bigint" ||
    typeof value === "boolean" ||
    value === null ||
    value === undefined
  ) {
    return `${value}`;
  }
  return Object.prototype.toString.call(value);
}

function createElementFast(
  type: unknown,
  config: Record<string, unknown>,
  maybeKey: unknown,
  isStaticChildren: boolean,
) {
  const children = config.children;
  if (children !== undefined) {
    if (isStaticChildren && Array.isArray(children)) {
      for (let i = 0; i < children.length; i += 1) {
        markValidated(children[i]);
      }
    } else {
      markValidated(children);
    }
  }

  let key: string | null = null;
  if (maybeKey !== undefined) {
    key = coerceKey(maybeKey);
  }
  if (config.key !== undefined) {
    key = coerceKey(config.key);
  }

  let props: Record<string, unknown>;
  if ("key" in config) {
    props = {};
    for (const propName in config) {
      if (propName !== "key") props[propName] = config[propName];
    }
  } else {
    props = config;
  }

  const ref = props.ref;
  return {
    $$typeof: REACT_ELEMENT_TYPE,
    type,
    key,
    ref: ref !== undefined ? ref : null,
    props,
    _owner: null,
    _store: { validated: 0 },
    _debugInfo: null,
    _debugStack: null,
    _debugTask: null,
  };
}

export const Fragment = REACT_FRAGMENT_TYPE;

export function jsx(
  type: unknown,
  config: Record<string, unknown>,
  maybeKey?: unknown,
) {
  return createElementFast(type, config, maybeKey, false);
}

export function jsxs(
  type: unknown,
  config: Record<string, unknown>,
  maybeKey?: unknown,
) {
  return createElementFast(type, config, maybeKey, true);
}

export function jsxDEV(
  type: unknown,
  config: Record<string, unknown>,
  maybeKey?: unknown,
  isStaticChildren?: boolean,
) {
  return createElementFast(type, config, maybeKey, Boolean(isStaticChildren));
}
