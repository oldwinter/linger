import { isValidElement, type ReactNode } from "react";

function extractCodeText(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(extractCodeText).join("");
  if (isValidElement<{ children?: ReactNode }>(node)) {
    return extractCodeText(node.props.children);
  }
  return "";
}

export function inspectCodeBlockChildren(children: ReactNode): {
  codeClassName?: string;
  language?: string;
  rawCode: string;
} {
  if (isValidElement<{ children?: ReactNode; className?: string }>(children)) {
    const codeClassName = children.props.className;
    const languageMatch = /\blanguage-([^\s]+)/i.exec(codeClassName ?? "");
    return {
      codeClassName,
      language: languageMatch?.[1]?.toLowerCase(),
      rawCode: extractCodeText(children.props.children),
    };
  }
  return { rawCode: extractCodeText(children) };
}
