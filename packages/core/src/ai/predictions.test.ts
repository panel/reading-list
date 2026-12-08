import { describe, expect, it } from 'vitest';
import { compareLikely, scorecardFrom } from './predictions';

describe('compareLikely', () => {
	const now = Date.parse('2026-10-08T12:00:00Z');
	const daysAgo = (d: number) => new Date(now - d * 86_400_000);
	const order = (items: { id: string; pOpen: number | null; date: Date }[]) =>
		[...items].sort(compareLikely).map((i) => i.id);

	it('ranks by the chance shown, however old', () => {
		expect(
			order([
				{ id: '58%, today', pOpen: 0.58, date: daysAgo(0) },
				{ id: '90%, a week old', pOpen: 0.9, date: daysAgo(7) }
			])
		).toEqual(['90%, a week old', '58%, today']);
	});

	it('puts the newer first among equals, and unscored items last', () => {
		expect(
			order([
				{ id: 'unscored, today', pOpen: null, date: daysAgo(0) },
				{ id: '40%, old', pOpen: 0.4, date: daysAgo(5) },
				{ id: '40%, new', pOpen: 0.4, date: daysAgo(1) },
				{ id: '0%', pOpen: 0, date: daysAgo(0) }
			])
		).toEqual(['40%, new', '40%, old', '0%', 'unscored, today']);
	});
});

describe('scorecardFrom', () => {
	it('buckets by predicted chance and counts what happened', () => {
		const card = scorecardFrom([
			{ pOpen: 0.9, pKeep: 0.1, opened: true, starred: false },
			{ pOpen: 0.85, pKeep: 0.6, opened: false, starred: true },
			{ pOpen: 0.1, pKeep: null, opened: false, starred: false },
			{ pOpen: 1, pKeep: 0, opened: true, starred: false }
		]);
		expect(card.decided).toBe(4);
		expect(card.open.map((b) => [b.items, b.happened])).toEqual([
			[1, 0],
			[0, 0],
			[0, 0],
			[0, 0],
			[3, 2]
		]);
		expect(card.keep.find((b) => b.from === 0.6)).toMatchObject({ items: 1, happened: 1 });
		expect(card.keep.reduce((n, b) => n + b.items, 0)).toBe(3);
	});
});
