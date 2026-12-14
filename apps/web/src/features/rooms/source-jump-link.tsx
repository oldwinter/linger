import {
  createPath,
  Link,
  useLocation,
  useNavigate,
  useResolvedPath,
  type LinkProps,
} from "react-router";

import { createSourceJumpState } from "./source-jump";

export interface SourceJumpLinkProps extends Omit<LinkProps, "to"> {
  onNavigate?: () => void;
  to: string;
}

/**
 * Router Link that attaches a fresh monotonic `sourceJumpNonce` to every
 * primary click so clicking the same source link a second time (after
 * scrolling away, switching tabs, or closing a thread panel) always re-runs
 * anchor positioning, thread activation, and focus highlighting.
 */
export function SourceJumpLink({
  onClick,
  onNavigate,
  replace: replaceProp,
  state: extraState,
  target,
  to,
  ...rest
}: SourceJumpLinkProps) {
  const location = useLocation();
  const navigate = useNavigate();
  const resolved = useResolvedPath(to);

  return (
    <Link
      {...rest}
      onClick={(event) => {
        onClick?.(event);
        if (
          event.defaultPrevented ||
          event.button !== 0 ||
          event.metaKey ||
          event.altKey ||
          event.ctrlKey ||
          event.shiftKey ||
          (target && target !== "_self")
        ) {
          return;
        }
        event.preventDefault();
        onNavigate?.();
        const replace =
          replaceProp !== undefined
            ? replaceProp
            : createPath(location) === createPath(resolved);
        const nextState =
          typeof extraState === "object" && extraState !== null
            ? { ...extraState, ...createSourceJumpState() }
            : createSourceJumpState();
        void navigate(to, { replace, state: nextState });
      }}
      target={target}
      to={to}
    />
  );
}
