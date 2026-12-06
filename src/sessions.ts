import { localTime, requestSize } from './agent';
import type { Message } from './agent';
import { conversation } from './conversation';

const indexLength = 10;
const pageTurns = 20;
// About 4,000 estimated tokens, which fits the part of the smallest request left for the current turn.
const pageBytes = 12_000;
const searchResults = 10;

const startTime = (startedAt?: number | null) =>
  startedAt == null ? 'earlier' : localTime(new Date(startedAt));

const flat = (text: string) => text.replace(/\s+/g, ' ').trim();

// The bytes `text` adds to a request as a tool result, which is encoded twice: into the tool
// results message, then into the request.
const resultBytes = (text: string) =>
  requestSize([{ role: 'user', content: JSON.stringify(text) }]).bytes -
  requestSize([]).bytes;

// The user message listing the newest sessions before the current one, or none. It changes only
// when a session starts, so it keeps the cached prompt prefix stable within a session.
export async function sessionIndex(): Promise<Message[]> {
  const current = await conversation.session();
  if (current === null) return [];
  const earlier = await conversation.sessions(current, indexLength);
  if (!earlier.length) return [];
  const lines = earlier.map(({ id, startedAt, turns, prompt }) => {
    const first = flat(prompt);
    return `- ${id} · ${startTime(startedAt)}, ${turns} ${
      turns === 1 ? 'turn' : 'turns'
    }: "${first.length > 80 ? `${first.slice(0, 80)}…` : first}"`;
  });
  return [
    {
      role: 'user',
      content: `Earlier sessions, newest first. read_session reads one and search_history searches them all.\n${lines.join(
        '\n',
      )}`,
    },
  ];
}

// The turns of session `id` after the turn `after` as text, up to 20 turns and about 12,000 bytes,
// ending with the `after` value that reads on when more remain. A longer first turn is cut short.
export async function readSession(id: string, after?: string) {
  const page = await conversation.sessionTurns(id, after ?? null, pageTurns);
  if (!page.length) {
    if (after) return `No more turns in session ${id}.`;
    throw new Error('No session with completed turns has this ID.');
  }
  const shown: string[] = [];
  let length = 0;
  let last = page[0].id;
  for (const turn of page) {
    const text = `${startTime(turn.startedAt)}\nUser: ${turn.prompt}\nAgent: ${
      turn.reply ?? ''
    }`;
    const size = resultBytes(text);
    if (shown.length && length + size > pageBytes) break;
    // Encoded twice, a UTF-16 unit takes at most seven bytes, so this cut always fits.
    shown.push(
      size > pageBytes ? `${text.slice(0, Math.floor(pageBytes / 7))}…` : text,
    );
    length += size;
    last = turn.id;
  }
  const more =
    shown.length < page.length ||
    (page.length === pageTurns &&
      (await conversation.sessionTurns(id, last, 1)).length > 0);
  return `Session ${id}${after ? ` after turn ${after}` : ''}:\n\n${shown.join(
    '\n\n',
  )}${more ? `\n\nMore turns follow. Read them with "after":"${last}".` : ''}`;
}

// Up to 10 saved turns containing every word of `query`, newest first, each with its session,
// start time and the text around the first match.
export async function searchHistory(query: string) {
  const found = await conversation.search(query, searchResults);
  if (!found.length) return `No saved turn contains every word of "${query}".`;
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  const lines = found.map(
    turn =>
      `- Session ${turn.session ?? 'unknown'} · ${startTime(
        turn.startedAt,
      )}\n  User: ${snippet(turn.prompt, terms)}\n  Agent: ${snippet(
        turn.reply ?? '',
        terms,
      )}`,
  );
  return `Turns containing "${query}", newest first:\n${lines.join('\n')}`;
}

// About 160 characters of `text` from shortly before the first term it contains, or from its start.
function snippet(text: string, terms: string[]) {
  const line = flat(text);
  // Unicode case folding finds what the phone's search matched, such as "σ" in "ΟΣ".
  const at = Math.min(
    ...terms
      .map(term =>
        line.search(
          new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'iu'),
        ),
      )
      .filter(index => index >= 0),
  );
  const start = Number.isFinite(at) ? Math.max(0, at - 60) : 0;
  const end = start + 160;
  return `${start > 0 ? '…' : ''}${line.slice(start, end)}${
    end < line.length ? '…' : ''
  }`;
}
