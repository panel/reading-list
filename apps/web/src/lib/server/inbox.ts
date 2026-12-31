import { and, count, desc, eq, inArray, ne, sql } from 'drizzle-orm';
import { activity, apiTokens, links, type Db, type Link } from '@reading-list/core/db';
import { displayTitle, siteLabel } from '$lib/format';
import {
	categoriesFor,
	KEEP_CANDIDATE,
	compareLikely,
	listPlaces,
	predictionsFor,
	readingMinutes,
	SCORE_MODEL,
	type ReadLength
} from '@reading-list/core';
import {
	entriesByIds,
	getInbox as getPosts,
	inCategory,
	nextUnread,
	ofLength,
	unreadCount,
	type InboxEntry
} from './entries';

/**
 * The inbox: posts from the user's feeds plus the links they've shared in
 * (the "Shared" feed). A shared link is a queued link: sending one in adds it,
 * and Done archives it.
 */
export type InboxItem = {
	kind: 'post' | 'shared';
	id: string;
	url: string | null;
	title: string;
	/** The feed's name, or the site's for a shared link. */
	source: string;
	/** A shared link's own note, else its description; a post's summary. */
	summary: string | null;
	note: boolean;
	imageUrl: string | null;
	/** When it was published, or when the link was (last) shared. */
	date: Date;
	read: boolean;
	starred: boolean;
	/** Category slugs: the first is the main one. Empty until it's been sorted. */
	categories: string[];
	/** Predicted chances of opening it and of starring it (Slice 12), once scored. */
	pOpen: number | null;
	pKeep: number | null;
	/** Likely to be starred: shown as a Library candidate. */
	candidate: boolean;
	/** Reading time, when its length is known (a post, or a link with a readable copy). */
	minutes: number | null;
	/** How far you've read, if you left it partway (a reading place). */
	progress: number | null;
	/** The agent that saved a shared link (its token's name), or null. */
	via: string | null;
};

/**
 * `feed: 'shared'` shows only shared links; a feed id or a folder shows only
 * posts; a category shows posts and shared links in it. A length shows only
 * short or only long reads.
 */
export type InboxFilter = {
	feedId?: string;
	folder?: string;
	category?: string;
	length?: ReadLength | null;
};

/** Newest first, or "Likely reads": by the chance of opening, highest first. */
export type InboxSort = 'newest' | 'likely';

export const SHARED = 'shared';

const sharedWhere = (userId: string) => and(eq(links.userId, userId), eq(links.status, 'queued'));

/** A link's length: its readable copy, else the post it was saved from. */
const linkWords = sql<number | null>`coalesce(
	(select la.words from link_archives la where la.link_id = ${links.id} and la.status = 'ready'),
	(select fe.words from feed_entries fe where fe.id = ${links.sourceEntryId}))`;

const sharedFields = { link: links, words: linkWords };

/** Leave this many in progress at the top of the inbox; older places wait in the list. */
export const CONTINUE_LIMIT = 4;

const minutesOf = (words: number | null) => (words ? readingMinutes(words) : null);

function postItem(entry: InboxEntry): InboxItem {
	return {
		kind: 'post',
		id: entry.id,
		url: entry.url,
		title: entry.title ?? entry.summary?.slice(0, 80) ?? 'Untitled',
		source: entry.feedTitle,
		summary: entry.summary,
		note: false,
		imageUrl: entry.imageUrl,
		date: entry.publishedAt ?? entry.createdAt,
		read: Boolean(entry.readAt),
		starred: Boolean(entry.linkIsReference),
		categories: [],
		pOpen: null,
		pKeep: null,
		candidate: false,
		minutes: minutesOf(entry.words),
		progress: null,
		via: null
	};
}

function sharedItem({ link, words }: { link: Link; words: number | null }): InboxItem {
	return {
		kind: 'shared',
		id: link.id,
		url: link.url,
		title: displayTitle(link),
		source: siteLabel(link),
		summary: link.note ?? link.description,
		note: Boolean(link.note),
		imageUrl: link.imageUrl,
		date: link.queuedAt,
		read: false,
		starred: link.isReference,
		categories: [],
		pOpen: null,
		pKeep: null,
		candidate: false,
		minutes: minutesOf(words),
		progress: null,
		// The saving token's id until getInbox swaps in the agent's name.
		via: link.savedBy
	};
}

const newestFirst = (a: InboxItem, b: InboxItem) =>
	b.date.getTime() - a.date.getTime() || (b.id < a.id ? -1 : b.id > a.id ? 1 : 0);

/**
 * Unread first, then newest first; shared links are always unread. On the
 * whole inbox (any order, not just short reads), what you left partway comes
 * first as `continuing`, most recently read first, and isn't repeated below.
 */
export async function getInbox(
	db: Db,
	userId: string,
	{ feedId, folder, category, length }: InboxFilter = {},
	limit = 60,
	sort: InboxSort = 'newest'
) {
	const wantShared = !folder && (!feedId || feedId === SHARED);
	const wantPosts = feedId !== SHARED;
	const wantContinuing = !feedId && !folder && !category && length !== 'short';
	const [posts, shared, [{ sharedTotal }], places] = await Promise.all([
		wantPosts ? getPosts(db, userId, { feedId, folder, category, length, limit }) : null,
		wantShared
			? db
					.select(sharedFields)
					.from(links)
					.where(
						and(
							sharedWhere(userId),
							category ? inCategory(userId, 'link', links.id, category) : undefined,
							ofLength(linkWords, length)
						)
					)
					.orderBy(desc(links.queuedAt), desc(links.id))
					.limit(limit)
			: [],
		db.select({ sharedTotal: count() }).from(links).where(sharedWhere(userId)),
		listPlaces(db, userId)
	]);
	const progress = new Map(places.map((p) => [`${p.itemKind}:${p.itemId}`, p.progress]));
	const [continuing, shelf] = wantContinuing
		? await Promise.all([inProgress(db, userId, places), dontMiss(db, userId)])
		: [[], []];
	const shelved = new Set([...continuing, ...shelf].map((i) => `${i.kind}:${i.id}`));

	const postItems = (posts?.entries ?? []).map(postItem);
	const items = [
		...[...postItems.filter((p) => !p.read), ...shared.map(sharedItem)].sort(newestFirst),
		...postItems.filter((p) => p.read)
	]
		.filter((i) => !shelved.has(`${i.kind}:${i.id}`))
		.slice(0, limit);
	const listed = [...continuing, ...shelf, ...items];
	const refs = listed.map((i) => ({
		kind: i.kind === 'post' ? ('post' as const) : ('link' as const),
		id: i.id
	}));
	const [placed, scores, saverNames] = await Promise.all([
		categoriesFor(db, userId, refs),
		predictionsFor(db, userId, refs),
		listed.some((i) => i.kind === 'shared') ? agentSavers(db, userId) : new Map<string, string>()
	]);
	listed.forEach((item, i) => {
		const key = `${refs[i].kind}:${item.id}`;
		item.categories = placed.get(key)?.slugs ?? [];
		item.pOpen = scores.get(key)?.pOpen ?? null;
		item.pKeep = scores.get(key)?.pKeep ?? null;
		item.candidate = !item.starred && (item.pKeep ?? 0) >= KEEP_CANDIDATE;
		item.progress = progress.get(key) ?? null;
		if (item.kind === 'shared') item.via = item.via ? (saverNames.get(item.via) ?? null) : null;
	});
	if (sort === 'likely') {
		// Unread first as always; within each, the likeliest reads first.
		items.sort((a, b) => Number(a.read) - Number(b.read) || compareLikely(a, b));
	}
	return {
		items,
		continuing,
		shelf,
		unread: (posts?.unread ?? 0) + (wantShared ? shared.length : 0),
		shared: sharedTotal
	};
}

/**
 * The long reads you left partway, most recently read first: posts you haven't
 * dismissed and links still in the inbox (Done takes either off, and Undo puts
 * it back, place and all).
 */
async function inProgress(
	db: Db,
	userId: string,
	places: Awaited<ReturnType<typeof listPlaces>>
): Promise<InboxItem[]> {
	const ids = (kind: 'post' | 'link') =>
		places.filter((p) => p.itemKind === kind).map((p) => p.itemId);
	const [posts, shared] = await Promise.all([
		entriesByIds(db, userId, ids('post')),
		ids('link').length
			? db
					.select(sharedFields)
					.from(links)
					.where(and(sharedWhere(userId), inArray(links.id, ids('link'))))
			: []
	]);
	const found = new Map<string, InboxItem>([
		...posts.map((e) => [`post:${e.id}`, postItem(e)] as const),
		...shared.map((l) => [`link:${l.link.id}`, sharedItem(l)] as const)
	]);
	return places
		.map((p) => found.get(`${p.itemKind}:${p.itemId}`))
		.filter((i): i is InboxItem => Boolean(i))
		.slice(0, CONTINUE_LIMIT);
}

/**
 * The top of the inbox other than this item: the newest unread post or shared
 * link. Finishing a link or reading a post moves on to it.
 */
export async function nextInboxItem(db: Db, userId: string, excludeId: string) {
	const [post, [link]] = await Promise.all([
		nextUnread(db, userId, excludeId),
		db
			.select(sharedFields)
			.from(links)
			.where(and(sharedWhere(userId), ne(links.id, excludeId)))
			.orderBy(desc(links.queuedAt), desc(links.id))
			.limit(1)
	]);
	const candidates = [post && postItem(post), link && sharedItem(link)].filter(
		(i): i is InboxItem => Boolean(i)
	);
	return candidates.sort(newestFirst)[0] ?? null;
}

/** Unread posts plus shared links, for the navigation badge. */
export async function inboxCount(db: Db, userId: string): Promise<number> {
	const [posts, [{ n }]] = await Promise.all([
		unreadCount(db, userId),
		db.select({ n: count() }).from(links).where(sharedWhere(userId))
	]);
	return posts + n;
}

/** Shared links show on the Don't-miss shelf only once they're likely keepers... */
export const SHELF_MIN_KEEP = 0.35;
/** ...have been in the inbox this long (so the newest don't jump the queue)... */
export const SHELF_MIN_AGE_MS = 2 * 24 * 60 * 60 * 1000;
/** ...and you haven't passed them over twice, or seen them on this many visits. */
export const SHELF_MAX_PASSES = 2;
export const SHELF_MAX_VISITS = 5;
export const SHELF_SIZE = 3;

/**
 * The Don't-miss shelf: up to three unread items you'd likely star, at least
 * two days in the inbox, that you haven't passed over twice. Never-seen items
 * qualify (buried isn't rejected); one that sat on screen for five visits
 * without being opened drops off, so the shelf rotates. Done on a shelf row
 * ("Not for me") is the usual Done.
 */
async function dontMiss(db: Db, userId: string, now = Date.now()): Promise<InboxItem[]> {
	const cutoff = now - SHELF_MIN_AGE_MS;
	const rows = await db.all<{ kind: 'post' | 'link'; item_id: string }>(sql`
		select kind, item_id from (
			select 'post' as kind, fe.id as item_id, p.p_keep as p_keep
			from feed_entries fe
			join subscriptions s on s.feed_id = fe.feed_id and s.user_id = ${userId}
			join predictions p on p.user_id = s.user_id and p.item_kind = 'post'
				and p.item_id = fe.id and p.model = ${SCORE_MODEL} and p.error is null
			left join entry_state es on es.entry_id = fe.id and es.user_id = s.user_id
			where es.read_at is null and es.dismissed_at is null and es.opened_at is null
				and fe.created_at <= ${cutoff}
				and not exists (select 1 from links k where k.user_id = s.user_id
					and k.source_entry_id = fe.id and k.is_reference = 1)
			union all
			select 'link', l.id, p.p_keep
			from links l
			join predictions p on p.user_id = l.user_id and p.item_kind = 'link'
				and p.item_id = l.id and p.model = ${SCORE_MODEL} and p.error is null
			where l.user_id = ${userId} and l.status = 'queued' and l.is_reference = 0
				and l.opened_at is null and l.queued_at <= ${cutoff}
		) c
		where c.p_keep >= ${SHELF_MIN_KEEP}
			and (select count(*) from item_views v where v.user_id = ${userId}
				and v.item_kind = c.kind and v.item_id = c.item_id and v.passed = 1) < ${SHELF_MAX_PASSES}
			and (select count(*) from item_views v where v.user_id = ${userId}
				and v.item_kind = c.kind and v.item_id = c.item_id) < ${SHELF_MAX_VISITS}
		order by c.p_keep desc, c.item_id desc
		limit ${SHELF_SIZE}`);
	if (!rows.length) return [];
	const ids = (kind: 'post' | 'link') => rows.filter((r) => r.kind === kind).map((r) => r.item_id);
	const [posts, shared] = await Promise.all([
		entriesByIds(db, userId, ids('post')),
		ids('link').length
			? db
					.select(sharedFields)
					.from(links)
					.where(and(sharedWhere(userId), inArray(links.id, ids('link'))))
			: []
	]);
	const found = new Map<string, InboxItem>([
		...posts.map((e) => [`post:${e.id}`, postItem(e)] as const),
		...shared.map((l) => [`link:${l.link.id}`, sharedItem(l)] as const)
	]);
	return rows
		.map((r) => found.get(`${r.kind}:${r.item_id}`))
		.filter((i): i is InboxItem => Boolean(i));
}

/**
 * Names of the agents that saved links, by token id. A token with only
 * `links:write` is the iPhone Shortcut (you sharing a link), so it's left out.
 * A revoked token keeps the name the activity log recorded.
 */
async function agentSavers(db: Db, userId: string): Promise<Map<string, string>> {
	const [tokens, logged] = await Promise.all([
		db
			.select({ id: apiTokens.id, name: apiTokens.name, scopes: apiTokens.scopes })
			.from(apiTokens)
			.where(eq(apiTokens.userId, userId)),
		db
			.selectDistinct({ id: activity.tokenId, name: activity.actor })
			.from(activity)
			.where(and(eq(activity.userId, userId), eq(activity.action, 'link.save')))
	]);
	const out = new Map<string, string>();
	for (const t of logged) if (t.id) out.set(t.id, t.name);
	for (const t of tokens) {
		if (isShortcutToken(t.scopes)) out.delete(t.id);
		else out.set(t.id, t.name);
	}
	return out;
}

/** The Shortcut preset: saving links and nothing else. */
export const isShortcutToken = (scopes: string) =>
	scopes.trim().split(/\s+/).sort().join(' ') === 'links:write';
