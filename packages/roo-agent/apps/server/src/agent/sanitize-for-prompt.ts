/** How a tag that means something in our prompts begins. */
const TAG_START =
  /<\/?(?:selected_text|USER_QUERY|page_context|memory|site_knowledge|AGENT_PROMPT|soul|security|workspace)(?=[\s/>])/gi

/**
 * Escapes XML-like tags that match our prompt delimiters, to prevent
 * injection. Only a whole tag name counts, so real code tags such as
 * <memory.h> or <workspaces> are left alone; a delimiter tag keeps its text
 * but can no longer act as one.
 */
export function sanitizeForPrompt(text: string): string {
  return text.replace(TAG_START, (start) => `&lt;${start.slice(1)}`)
}
