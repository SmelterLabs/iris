import { expect, it } from 'vitest';
import { nextWaitingChat } from './waitingChats';

const waiting = [
  { key: 'no-deadline', deadline: null },
  { key: 'late', deadline: 900 },
  { key: 'soon', deadline: 100 },
];

it('visits every waiting chat, soonest deadline first, and then starts over', () => {
  const visited: (string | null)[] = [];
  let current: string | null = 'a chat that waits for nothing';
  for (let press = 0; press < 4; press += 1) visited.push((current = nextWaitingChat(waiting, current)));
  expect(visited).toEqual(['soon', 'late', 'no-deadline', 'soon']);
});

it('counts a chat with two things waiting once, by the sooner one', () => {
  const twice = [...waiting, { key: 'late', deadline: 50 }];
  expect(nextWaitingChat(twice, null)).toBe('late');
  expect(nextWaitingChat(twice, 'late')).toBe('soon');
  expect(nextWaitingChat(twice, 'soon')).toBe('no-deadline');
});

it('goes nowhere when nothing waits', () => {
  expect(nextWaitingChat([], 'soon')).toBeNull();
});
