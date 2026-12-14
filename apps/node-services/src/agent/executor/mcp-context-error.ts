export const safeMcpContextError = (
  error: unknown,
  message: string,
): unknown =>
  containsMcpContextCredential(error) ? new Error(message) : error;

const containsMcpContextCredential = (value: unknown): boolean => {
  const seen = new Set<object>();
  const visit = (current: unknown): boolean => {
    if (typeof current === "string") {
      return /(?:mcp_ctx_|cli_ctx_)[A-Za-z0-9_-]{43}/u.test(current);
    }
    if (typeof current !== "object" || current === null || seen.has(current)) {
      return false;
    }
    seen.add(current);
    if (Array.isArray(current)) return current.some(visit);
    for (const property of Object.getOwnPropertyNames(current)) {
      const descriptor = Object.getOwnPropertyDescriptor(current, property);
      if (descriptor && "value" in descriptor && visit(descriptor.value)) {
        return true;
      }
    }
    return false;
  };
  return visit(value);
};
