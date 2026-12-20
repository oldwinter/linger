import {
  CitationProvenancePopover,
  type CitationProvenancePopoverProps,
} from "./citations-lingerx/citation-provenance-popover";

/**
 * Displays unified inline Room document and web citations with an expandable
 * source provenance popover at the tail of an Agent reply.
 */
export function MessageReferenceCitations(
  props: CitationProvenancePopoverProps,
) {
  return <CitationProvenancePopover {...props} />;
}
