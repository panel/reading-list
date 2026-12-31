import { describe, expect, it } from 'vitest';
import { cosine, formatStateV2, similarityScore, type ProfileV2 } from './shadow';
import { compareRankings, pairwiseWin } from './predictions';

const profile: ProfileV2 = {
	feeds: [],
	starred: [{ title: 'Testing at scale', source: 'Blog' }],
	opened: [],
	skipped: [],
	reacted: [{ title: 'Why queues fail', source: '' }],
	passed: [{ title: 'Ten hot takes', source: 'Feed' }]
};

describe('formatStateV2', () => {
	it('adds reactions and passes, and says an agent saved the link', () => {
		const state = formatStateV2(
			profile,
			{ kind: 'link', title: 'Agent pick', source: 'example.com' },
			{ name: 'Meta Muse', agent: true, opened: 2, finished: 10 }
		);
		expect(state).toContain('- Why queues fail');
		expect(state).toContain('- Ten hot takes (Feed)');
		expect(state).toContain('an AI agent called "Meta Muse"');
		expect(state).toContain('opened 2 of the 10');
		expect(state).not.toContain('saved to their own reading list themselves');
		expect(state.indexOf('# The item')).toBeGreaterThan(state.indexOf('Ten hot takes'));
	});

	it('keeps a link you saved described as yours', () => {
		const state = formatStateV2(
			profile,
			{ kind: 'link', title: 'Mine', source: 'example.com' },
			{ name: 'iPhone Shortcut', agent: false, opened: 0, finished: 0 }
		);
		expect(state).toContain('a link they saved to their own reading list themselves');
	});
});

describe('similarity', () => {
	it('scores closeness to the nearest positives', () => {
		expect(cosine([1, 0], [1, 0])).toBeCloseTo(1);
		expect(cosine([1, 0], [0, 1])).toBeCloseTo(0);
		expect(
			similarityScore(
				[1, 0],
				[
					[1, 0],
					[0.9, 0.1],
					[0, 1],
					[0, 1]
				]
			)
		).toBeGreaterThan(0.6);
		expect(similarityScore([1, 0], [])).toBeNull();
	});
});

describe('rankings', () => {
	it('scores pairs with ties counting half', () => {
		expect(
			pairwiseWin([
				{ score: 0.9, hit: true },
				{ score: 0.1, hit: false }
			])
		).toBe(1);
		expect(
			pairwiseWin([
				{ score: 0.5, hit: true },
				{ score: 0.5, hit: false }
			])
		).toBe(0.5);
		expect(pairwiseWin([{ score: 0.5, hit: true }])).toBeNull();
	});

	it('compares only items every model scored', () => {
		const rows = [
			{ model: 'a', item: 'post:1', day: '2026-12-01', score: 0.9, hit: true },
			{ model: 'a', item: 'post:2', day: '2026-12-01', score: 0.1, hit: false },
			{ model: 'a', item: 'post:3', day: '2026-12-01', score: 0.5, hit: true },
			{ model: 'b', item: 'post:1', day: '2026-12-01', score: 0.2, hit: true },
			{ model: 'b', item: 'post:2', day: '2026-12-01', score: 0.8, hit: false }
		];
		const [a, b] = compareRankings(rows, ['a', 'b']);
		expect(a).toMatchObject({ model: 'a', items: 2, pairwise: 1, top10: 0.5 });
		expect(b).toMatchObject({ model: 'b', items: 2, pairwise: 0 });
	});
});
