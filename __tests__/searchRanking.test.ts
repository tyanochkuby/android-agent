import {
  insertRankedSearchResult,
  normalizeSearchQuery,
  scoreQueryMatch,
  scoreSubsequenceMatch,
} from '../src/searchRanking';
import type { RankedSearchResult } from '../src/searchRanking';

const bases = {
  exactBase: 0,
  prefixBase: 2,
  boundaryBase: 4,
  includesBase: 6,
  fuzzyBase: 100,
};
const score = (value: string, query: string) =>
  scoreQueryMatch({ value, query, ...bases });

test('normalizes a query by trimming and lowercasing it', () => {
  expect(normalizeSearchQuery('  Berlin Move ')).toBe('berlin move');
});

test('ranks exact, prefix, word, substring and loose matches in that order', () => {
  const ranked = [
    score('dinner', 'dinner'),
    score('dinner ideas', 'dinner'),
    score('a dinner', 'dinner'),
    score('ardinner', 'dinner'),
    score('d-i-n-n-e-r', 'dinner'),
  ];
  expect(ranked.every(value => value !== null)).toBe(true);
  expect([...ranked].sort((a, b) => a! - b!)).toEqual(ranked);
  expect(score('lunch', 'dinner')).toBeNull();
});

test('scores tight subsequences better than loose ones', () => {
  expect(scoreSubsequenceMatch('berlin', 'brl')).toBeLessThan(
    scoreSubsequenceMatch('b-e-r-l', 'brl')!,
  );
  expect(scoreSubsequenceMatch('berlin', 'lb')).toBeNull();
});

test('keeps ranked results sorted, limited, and equal scores in insertion order', () => {
  const ranked: RankedSearchResult<string>[] = [];
  for (const [item, value] of [
    ['c', 3],
    ['a', 1],
    ['b', 1],
    ['d', 4],
  ] as const) {
    insertRankedSearchResult(ranked, { item, score: value, tieBreaker: '' }, 3);
  }
  expect(ranked.map(({ item }) => item)).toEqual(['a', 'b', 'c']);
});
