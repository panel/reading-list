import { describe, expect, it } from 'vitest';
import { listName, listPath } from './back';

const url = (href: string) => new URL(href, 'https://r.test');

describe('listPath', () => {
	it('keeps a list with its filters and order', () => {
		expect(listPath(url('/?feed=abc&sort=likely'))).toBe('/?feed=abc&sort=likely');
		expect(listPath(url('/library?tag=testing'))).toBe('/library?tag=testing');
	});

	it('is not a reader, the API, or nothing', () => {
		expect(listPath(url('/entries/p1'))).toBeNull();
		expect(listPath(url('/links/l1?saved'))).toBeNull();
		expect(listPath(url('/api/links'))).toBeNull();
		expect(listPath(null)).toBeNull();
	});
});

describe('listName', () => {
	it('names the lists', () => {
		expect(listName('/?sort=likely')).toBe('Inbox');
		expect(listName('/library?site=x.com')).toBe('Library');
		expect(listName('/settings/digest?days=7')).toBe('Reading digest');
		expect(listName('/feeds/manage')).toBe('list');
	});
});
