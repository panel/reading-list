/**
 * Where a reader returns to: the list you opened the article from (the inbox
 * with its filters and order, the Library, Search, the Archive…), not another
 * article. Remembered for the tab, so Up next and a reload keep it.
 */

const KEY = 'reader:list';

const READER = /^\/(entries|links)\//;

/** The list a reader was opened from, if this page is one: its path and query. */
export function listPath(url: { pathname: string; search: string } | null | undefined) {
	if (!url || READER.test(url.pathname) || url.pathname.startsWith('/api/')) return null;
	return url.pathname + url.search;
}

/** What the list is called, for "Back to …". */
export function listName(path: string): string {
	const pathname = path.split('?')[0];
	if (pathname === '/') return 'Inbox';
	if (pathname === '/library') return 'Library';
	if (pathname === '/archive') return 'Archive';
	if (pathname === '/search') return 'Search';
	if (pathname === '/highlights') return 'Highlights';
	if (pathname === '/settings/digest') return 'Reading digest';
	return 'list';
}

/**
 * The list to go back to after arriving from `from`: that page when it's a
 * list (and remember it), else the one remembered for this tab, else the inbox.
 */
export function rememberList(from: { pathname: string; search: string } | null | undefined) {
	const path = listPath(from);
	try {
		if (path) sessionStorage.setItem(KEY, path);
		else return sessionStorage.getItem(KEY) ?? '/';
	} catch {
		// Storage can be off (private mode): fall back to the inbox.
	}
	return path ?? '/';
}
