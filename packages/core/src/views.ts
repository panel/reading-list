/**
 * What you had on screen in the inbox, and what you passed over (the skip-past
 * signal). Only rows that were actually on screen count: a day you didn't open
 * the app, or a row you never scrolled to, leaves nothing behind, so time away
 * never counts against an item.
 *
 * - **Seen:** at least half the row was on screen for about a second.
 * - **Passed:** seen, and that day you opened, finished or starred a row below
 *   it while leaving it alone. A pass on an item you later open doesn't count.
 *
 * Both are stored once per item per visit (a day you opened the inbox), so
 * scrolling up and down all evening is still one visit.
 */
import { sql } from 'drizzle-orm';
import type { BatchItem } from 'drizzle-orm/batch';
import { itemViews, visits, type Db } from './db';

export type ViewKind = 'post' | 'link';

export interface ViewRef {
	kind: ViewKind;
	id: string;
}

export interface ViewReport {
	/** The browser's local date, YYYY-MM-DD. */
	day: string;
	seen: ViewRef[];
	passed: ViewRef[];
}

export interface ViewCounts {
	/** Visits on which it was on screen. */
	visits: number;
	/** Visits on which it was passed over. */
	passes: number;
}

/** Item views older than this are dropped by the nightly prune. */
export const VIEW_KEEP_DAYS = 180;
/** The most rows one report may carry: a long scroll, not a flood. */
export const MAX_VIEWS_PER_REPORT = 200;

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const ID = /^[0-9A-Za-z_-]{1,64}$/;

function parseRef(value: unknown): ViewRef | null {
	if (typeof value !== 'string') return null;
	const [kind, id, ...rest] = value.split(':');
	if (rest.length || (kind !== 'post' && kind !== 'link') || !ID.test(id ?? '')) return null;
	return { kind, id };
}

/**
 * Reads a report from the inbox page: `{ day, seen, passed }` with refs written
 * `post:<id>` or `link:<id>`. Unreadable refs are dropped; a bad day or shape
 * gives null. A passed row also counts as seen.
 */
export function parseViewReport(body: unknown): ViewReport | null {
	if (!body || typeof body !== 'object') return null;
	const { day, seen, passed } = body as Record<string, unknown>;
	if (typeof day !== 'string' || !DAY.test(day) || Number.isNaN(Date.parse(day))) return null;
	if (!Array.isArray(seen) || (passed !== undefined && !Array.isArray(passed))) return null;
	const unique = (values: unknown[]) => {
		const out = new Map<string, ViewRef>();
		for (const v of values) {
			const ref = parseRef(v);
			if (ref) out.set(`${ref.kind}:${ref.id}`, ref);
		}
		return out;
	};
	const passedRefs = unique((passed as unknown[] | undefined) ?? []);
	const seenRefs = unique(seen);
	for (const [key, ref] of passedRefs) seenRefs.set(key, ref);
	return {
		day,
		seen: [...seenRefs.values()].slice(0, MAX_VIEWS_PER_REPORT),
		passed: [...passedRefs.values()].slice(0, MAX_VIEWS_PER_REPORT)
	};
}

/**
 * Which seen rows a click passed over: the seen, unread rows above the one you
 * acted on, in the list's order. Rows you already acted on this visit aren't
 * passed. Pure, for the inbox page and tests.
 */
export function passedOver(
	order: string[],
	actedOn: string,
	seen: ReadonlySet<string>,
	handled: ReadonlySet<string>,
	read: ReadonlySet<string> = new Set()
): string[] {
	const at = order.indexOf(actedOn);
	if (at <= 0) return [];
	return order.slice(0, at).filter((key) => seen.has(key) && !handled.has(key) && !read.has(key));
}

/** Stores a report: the visit, one row per item seen, and the passes. */
export async function recordViews(db: Db, userId: string, report: ViewReport): Promise<void> {
	const passed = new Set(report.passed.map((r) => `${r.kind}:${r.id}`));
	const rows = report.seen.map((r) => ({
		userId,
		itemKind: r.kind,
		itemId: r.id,
		day: report.day,
		passed: passed.has(`${r.kind}:${r.id}`)
	}));
	const statements: [BatchItem<'sqlite'>, ...BatchItem<'sqlite'>[]] = [
		db
			.insert(visits)
			.values({ userId, day: report.day, rowsSeen: rows.length })
			.onConflictDoUpdate({
				target: [visits.userId, visits.day],
				set: { rowsSeen: sql`max(${visits.rowsSeen}, excluded.rows_seen)` }
			})
	];
	// D1 allows 100 bound parameters per statement: 5 per row.
	for (let i = 0; i < rows.length; i += 18) {
		statements.push(
			db
				.insert(itemViews)
				.values(rows.slice(i, i + 18))
				.onConflictDoUpdate({
					target: [itemViews.userId, itemViews.itemKind, itemViews.itemId, itemViews.day],
					set: { passed: sql`max(${itemViews.passed}, excluded.passed)` }
				})
		);
	}
	await db.batch(statements);
}

/**
 * How many visits each item was on screen and passed over, keyed `kind:id`.
 * Items never seen are absent.
 */
export async function viewCounts(
	db: Db,
	userId: string,
	refs: ViewRef[]
): Promise<Map<string, ViewCounts>> {
	const out = new Map<string, ViewCounts>();
	for (const kind of ['post', 'link'] as const) {
		const ids = refs.filter((r) => r.kind === kind).map((r) => r.id);
		for (let i = 0; i < ids.length; i += 90) {
			const chunk = ids.slice(i, i + 90);
			const rows = await db.all<{ item_id: string; visits: number; passes: number }>(sql`
				select item_id, count(*) as visits, sum(passed) as passes
				from item_views
				where user_id = ${userId} and item_kind = ${kind}
					and item_id in (${sql.join(
						chunk.map((id) => sql`${id}`),
						sql`, `
					)})
				group by item_id`);
			for (const r of rows)
				out.set(`${kind}:${r.item_id}`, { visits: Number(r.visits), passes: Number(r.passes) });
		}
	}
	return out;
}

/** Drops item views past VIEW_KEEP_DAYS. Returns how many went. */
export async function pruneViews(db: Db, now = new Date()): Promise<number> {
	const cutoff = now.getTime() - VIEW_KEEP_DAYS * 24 * 60 * 60 * 1000;
	const gone = await db.all<{ day: string }>(sql`
		delete from item_views where created_at < ${cutoff} returning day`);
	return gone.length;
}
