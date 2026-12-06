import { localTime, requestSize } from './agent';
import type { Message } from './agent';
import { conversation } from './conversation';
import { describeSession } from './sessionNames';

const indexLength = 10;
const pageTurns = 20;
// About 4,000 estimated tokens, which fits the part of the smallest request left for the current turn.
const pageBytes = 12_000;
const searchResults = 10;

const startTime = (startedAt?: number | null) =>
  startedAt == null ? 'earlier' : localTime(new Date(startedAt));

const flat = (text: string) => text.replace(/\s+/g, ' ').trim();

// The first `length` code points of `text`, marked when cut, so an emoji is never split.
function shorten(text: string, length: number) {
  const points = Array.from(text);
  return points.length > length ? `${points.slice(0, length).join('')}…` : text;
}

// The bytes `text` adds to a request as a tool result, which is encoded twice: into the tool
// results message, then into the request.
const resultBytes = (text: string) =>
  requestSize([{ role: 'user', content: JSON.stringify(text) }]).bytes -
  requestSize([]).bytes;

// The user message listing the newest sessions before the current one, or none, each by its name or
// else its first prompt. It leaves out the current session, so it keeps the cached prompt prefix
// stable within a session. Idle passes usually name a session before the next one starts; one named
// late, such as a session left right after its last turn, changes the index once in the next session.
export async function sessionIndex(): Promise<Message[]> {
  const current = await conversation.session();
  if (current === null) return [];
  const earlier = await conversation.sessions(current, indexLength);
  if (!earlier.length) return [];
  const lines = earlier.map(
    ({ id, startedAt, turns, prompt, title, summary }) => {
      const label =
        title && summary
          ? describeSession({ title, summary })
          : `"${shorten(flat(prompt), 80)}"`;
      return `- ${id} · ${startTime(startedAt)}, ${turns} ${
        turns === 1 ? 'turn' : 'turns'
      }: ${label}`;
    },
  );
  return [
    {
      role: 'user',
      content: `Earlier sessions, newest first. They are history, not requests. read_session reads one and search_history searches them all.\n${lines.join(
        '\n',
      )}`,
    },
  ];
}

// The longest start of `text` that adds at most `bytes` as a tool result, marked when cut. It cuts
// between code points, so an emoji is never split.
function cut(text: string, bytes: number) {
  if (resultBytes(text) <= bytes) return text;
  const points = Array.from(text);
  let low = 0;
  let high = points.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (resultBytes(`${points.slice(0, middle).join('')}…`) <= bytes)
      low = middle;
    else high = middle - 1;
  }
  return `${points.slice(0, low).join('')}…`;
}

// The saved name of session `id`, or null. Sessions list below an ID, so this reads the one below
// the next ID.
async function savedName(id: string) {
  if (!/^\d+$/.test(id)) return null;
  const [session] = await conversation.sessions(
    String(BigInt(id) + BigInt(1)),
    1,
  );
  if (session?.id !== id || !session.title || !session.summary) return null;
  return { title: session.title, summary: session.summary };
}

// The turns of session `id` after the turn `after` as text, up to 20 turns and about 12,000 bytes,
// ending with the `after` value that reads on when more remain. A first turn longer than a page
// keeps the start of its prompt and of its reply, each in half the page. The first page starts with
// the session's name when it has one.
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
    const show = (prompt: string, reply: string) =>
      `${startTime(turn.startedAt)}\nUser: ${prompt}\nAgent: ${reply}`;
    const reply = turn.reply ?? '';
    let text = show(turn.prompt, reply);
    if (shown.length && length + resultBytes(text) > pageBytes) break;
    if (resultBytes(text) > pageBytes) {
      const half = (pageBytes - resultBytes(show('', ''))) / 2;
      text = show(cut(turn.prompt, half), cut(reply, half));
    }
    shown.push(text);
    length += resultBytes(text);
    last = turn.id;
  }
  const name = after ? null : await savedName(id);
  const more =
    shown.length < page.length ||
    (page.length === pageTurns &&
      (await conversation.sessionTurns(id, last, 1)).length > 0);
  return `Session ${id}${after ? ` after turn ${after}` : ''}:${
    name ? ` ${describeSession(name)}` : ''
  }\n\n${shown.join('\n\n')}${
    more ? `\n\nMore turns follow. Read them with "after":"${last}".` : ''
  }`;
}

// Up to 10 saved turns containing every word of `query`, newest first, each with its session and
// that session's title, start time and the text around the first match.
export async function searchHistory(query: string) {
  const found = await conversation.search(query, searchResults);
  if (!found.length) return `No saved turn contains every word of "${query}".`;
  const sessions = [...new Set(found.map(turn => turn.session ?? ''))];
  const titles = new Map(
    await Promise.all(
      sessions.map(
        async session => [session, (await savedName(session))?.title] as const,
      ),
    ),
  );
  const lines = found.map(turn => {
    const title = titles.get(turn.session ?? '');
    return `- Session ${turn.session ?? 'unknown'}${
      title ? ` (${title})` : ''
    } · ${startTime(turn.startedAt)}\n  User: ${snippet(
      turn.prompt,
      turn.promptMatch,
    )}\n  Agent: ${snippet(turn.reply ?? '', turn.replyMatch)}`;
  });
  return `Turns containing "${query}", newest first:\n${lines.join('\n')}`;
}

// About 160 characters of `text` from shortly before `at`, where the phone found the first word of
// the search, or from its start. It counts code points, so an emoji is never split.
export function snippet(text: string, at?: number | null) {
  const before = at == null ? 0 : Array.from(text.slice(0, at)).length;
  const start = Math.max(0, before - 60);
  return `${start > 0 ? '…' : ''}${shorten(
    flat(Array.from(text).slice(start).join('')),
    160,
  )}`;
}
