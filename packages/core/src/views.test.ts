import { describe, expect, it } from 'vitest';
import { MAX_VIEWS_PER_REPORT, parseViewReport, passedOver } from './views';

describe('parseViewReport', () => {
	it('reads seen and passed refs, and counts a pass as seen', () => {
		expect(
			parseViewReport({ day: '2026-12-30', seen: ['post:01ABC'], passed: ['link:01XYZ'] })
		).toEqual({
			day: '2026-12-30',
			seen: [
				{ kind: 'post', id: '01ABC' },
				{ kind: 'link', id: '01XYZ' }
			],
			passed: [{ kind: 'link', id: '01XYZ' }]
		});
	});

	it('drops refs it cannot read and repeats', () => {
		const report = parseViewReport({
			day: '2026-12-30',
			seen: ['post:01ABC', 'post:01ABC', 'note:01ABC', 'post:', 'post:a:b', 42, 'link:bad id']
		});
		expect(report?.seen).toEqual([{ kind: 'post', id: '01ABC' }]);
		expect(report?.passed).toEqual([]);
	});

	it('rejects a bad day or shape', () => {
		expect(parseViewReport({ day: 'today', seen: [] })).toBeNull();
		expect(parseViewReport({ day: '2026-13-45', seen: [] })).toBeNull();
		expect(parseViewReport({ day: '2026-12-30', seen: 'post:01ABC' })).toBeNull();
		expect(parseViewReport({ day: '2026-12-30', seen: [], passed: 'x' })).toBeNull();
		expect(parseViewReport(null)).toBeNull();
	});

	it('caps a report', () => {
		const seen = Array.from({ length: MAX_VIEWS_PER_REPORT + 50 }, (_, i) => `post:id${i}`);
		expect(parseViewReport({ day: '2026-12-30', seen })?.seen).toHaveLength(MAX_VIEWS_PER_REPORT);
	});
});

describe('passedOver', () => {
	const order = ['post:a', 'link:b', 'post:c', 'post:d'];

	it('passes the seen rows above the one acted on', () => {
		const seen = new Set(['post:a', 'link:b', 'post:c', 'post:d']);
		expect(passedOver(order, 'post:c', seen, new Set())).toEqual(['post:a', 'link:b']);
	});

	it('ignores rows never on screen, already handled, or read', () => {
		const seen = new Set(['link:b', 'post:c']);
		expect(passedOver(order, 'post:d', seen, new Set(['post:c']))).toEqual(['link:b']);
		expect(passedOver(order, 'post:d', seen, new Set(), new Set(['link:b']))).toEqual(['post:c']);
	});

	it('passes nothing when acting on the top row or one not in the list', () => {
		const seen = new Set(order);
		expect(passedOver(order, 'post:a', seen, new Set())).toEqual([]);
		expect(passedOver(order, 'post:zz', seen, new Set())).toEqual([]);
	});
});
