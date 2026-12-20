export const FALLBACK_CONVERSATION_TITLE = 'New conversation';
const maxTitleLength = 64;

/** Return whether a stored label is just a formatted version of this conversation's creation date. */
export function isCreationDateTitle(title: string, createdAt: string): boolean {
  const date = new Date(createdAt);
  if (Number.isNaN(date.getTime())) return false;
  const candidates = new Set([
    date.toISOString(),
    date.toISOString().slice(0, 10),
    date.toLocaleDateString(),
    date.toLocaleDateString('en-US'),
    date.toLocaleDateString('en-GB'),
    date.toLocaleDateString('de-DE'),
    date.toLocaleDateString('ja-JP'),
  ]);
  return candidates.has(title.trim());
}

/** Build a concise, extractive title without introducing details absent from the prompt. */
export function conversationTitleFromContent(content: string): string | null {
  const fragments = content
    .replace(/\r\n?/g, '\n')
    .split(/(?<=[.!?])\s+|\n+/)
    .map((part) => part.replace(/^\s*(?:[-*+]\s+|\d+[.)]\s+|#{1,6}\s+|>\s*)/, '').trim());
  const title = fragments.map((fragment) => fragment
    .replace(/[`*_~]/g, '')
    .replace(/\s+/g, ' ')
    .replace(/[.!?]+$/, '')
    .trim())
    .find((candidate) => candidate.length >= 8 && candidate.split(' ').length >= 2);
  if (!title) return null;
  if (title.length <= maxTitleLength) return title;

  const shortened = title.slice(0, maxTitleLength - 1).replace(/\s+\S*$/, '').trim();
  return `${shortened || title.slice(0, maxTitleLength - 1).trim()}…`;
}
