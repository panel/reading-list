/**
 * Slice 12e: putting predictions to use. Reads the open/keep scores for
 * inbox items, ranks by them, and measures how well they've matched what the
 * user actually did (the scorecard in Settings).
 */
import { and, eq, inArray, isNull } from 'drizzle-orm';
import { sql } from 'drizzle-orm';
import { predictions, type Db } from '../db';
import { SCORE_MODEL } from './score';

/** Items scored at least this likely to be starred are marked as Library candidates. */
export const KEEP_CANDIDATE = 0.5;

export interface Scores {
	pOpen: number | null;
	pKeep: number | null;
}

/** Scores for these items, keyed `kind:id`. */
export async function predictionsFor(
	db: Db,
	userId: string,
	items: { kind: 'post' | 'link'; id: string }[],
	model = SCORE_MODEL
): Promise<Map<string, Scores>> {
	const out = new Map<string, Scores>();
	for (const kind of ['post', 'link'] as const) {
		const ids = items.filter((i) => i.kind === kind).map((i) => i.id);
		// D1 allows 100 bound parameters per statement.
		for (let i = 0; i < ids.length; i += 90) {
			const rows = await db
				.select({ itemId: predictions.itemId, pOpen: predictions.pOpen, pKeep: predictions.pKeep })
				.from(predictions)
				.where(
					and(
						eq(predictions.userId, userId),
						eq(predictions.itemKind, kind),
						eq(predictions.model, model),
						isNull(predictions.error),
						inArray(predictions.itemId, ids.slice(i, i + 90))
					)
				);
			for (const r of rows) out.set(`${kind}:${r.itemId}`, { pOpen: r.pOpen, pKeep: r.pKeep });
		}
	}
	return out;
}

/**
 * "Likely reads" order: by the chance of opening it, highest first, exactly
 * as the rows show it ("90% likely" above "58% likely"), newest first among
 * equals. Items not scored yet come after the scored ones, newest first.
 */
export function compareLikely(
	a: { pOpen: number | null; date: Date },
	b: { pOpen: number | null; date: Date }
): number {
	const score = (p: number | null) => p ?? -1;
	return score(b.pOpen) - score(a.pOpen) || b.date.getTime() - a.date.getTime();
}

export interface Bucket {
	/** Lower bound of the predicted probability, e.g. 0.2 for 20–40%. */
	from: number;
	to: number;
	items: number;
	/** How many of them actually happened (opened, or starred). */
	happened: number;
}

export interface Scorecard {
	/** Items with a prediction whose outcome is known (opened or cleared). */
	decided: number;
	open: Bucket[];
	keep: Bucket[];
}

const EDGES = [0, 0.2, 0.4, 0.6, 0.8, 1.0001];

function buckets(pairs: { p: number; happened: boolean }[]): Bucket[] {
	return EDGES.slice(0, -1).map((from, i) => {
		const to = EDGES[i + 1];
		const inside = pairs.filter((x) => x.p >= from && x.p < to);
		return {
			from,
			to: Math.min(1, to),
			items: inside.length,
			happened: inside.filter((x) => x.happened).length
		};
	});
}

/** Groups predictions by score and counts what actually happened. Pure, for testing. */
export function scorecardFrom(
	rows: { pOpen: number | null; pKeep: number | null; opened: boolean; starred: boolean }[]
): Scorecard {
	return {
		decided: rows.length,
		open: buckets(
			rows.filter((r) => r.pOpen !== null).map((r) => ({ p: r.pOpen!, happened: r.opened }))
		),
		keep: buckets(
			rows.filter((r) => r.pKeep !== null).map((r) => ({ p: r.pKeep!, happened: r.starred }))
		)
	};
}

/**
 * How the predictions have done: every scored item whose fate is known (it was
 * opened, or cleared without opening), with whether it was opened and starred.
 * Posts' outcomes come from live state or entry_history once pruned.
 */
export async function scorecard(db: Db, userId: string, model = SCORE_MODEL): Promise<Scorecard> {
	const rows = await db.all<{
		p_open: number | null;
		p_keep: number | null;
		opened: number;
		starred: number;
	}>(sql`
		select p.p_open, p.p_keep,
			case when p.item_kind = 'post'
				then coalesce(es.opened_at, eh.opened_at) is not null
				else l.opened_at is not null end as opened,
			case when p.item_kind = 'post'
				then exists (select 1 from links k where k.user_id = p.user_id
					and k.source_entry_id = p.item_id and k.is_reference = 1)
				else coalesce(l.is_reference, 0) end as starred
		from predictions p
		left join entry_state es on p.item_kind = 'post'
			and es.user_id = p.user_id and es.entry_id = p.item_id
		left join entry_history eh on p.item_kind = 'post'
			and eh.user_id = p.user_id and eh.entry_id = p.item_id
		left join links l on p.item_kind = 'link' and l.id = p.item_id and l.user_id = p.user_id
		where p.user_id = ${userId} and p.model = ${model} and p.error is null
			and case when p.item_kind = 'post'
				then coalesce(es.opened_at, eh.opened_at, es.dismissed_at, eh.dismissed_at) is not null
				else l.opened_at is not null or l.status = 'archived' end`);
	return scorecardFrom(
		rows.map((r) => ({
			pOpen: r.p_open,
			pKeep: r.p_keep,
			opened: Boolean(r.opened),
			starred: Boolean(r.starred)
		}))
	);
}

export interface RankingRow {
	model: string;
	/** `kind:id` of the item. */
	item: string;
	/** Arrival day (YYYY-MM-DD), for the top-10 count. */
	day: string;
	score: number;
	/** Opened or starred. */
	hit: boolean;
}

export interface ModelRanking {
	model: string;
	/** Items every compared model scored, whose fate is known. */
	items: number;
	/** Of each day's ten highest-scored items, the share you opened or starred. */
	top10: number | null;
	/** How often an opened item outranked a cleared one (0.5 is a coin toss). */
	pairwise: number | null;
}

/** Share of (hit, miss) pairs where the hit scored higher; ties count half. */
export function pairwiseWin(pairs: { score: number; hit: boolean }[]): number | null {
	const hits = pairs.filter((p) => p.hit).length;
	const misses = pairs.length - hits;
	if (!hits || !misses) return null;
	// Rank-sum (Mann-Whitney U) with average ranks for ties.
	const sorted = [...pairs].sort((a, b) => a.score - b.score);
	let rankSum = 0;
	for (let i = 0; i < sorted.length;) {
		let j = i;
		while (j + 1 < sorted.length && sorted[j + 1].score === sorted[i].score) j++;
		const avg = (i + j + 2) / 2;
		for (let k = i; k <= j; k++) if (sorted[k].hit) rankSum += avg;
		i = j + 1;
	}
	return (rankSum - (hits * (hits + 1)) / 2) / (hits * misses);
}

/**
 * Compares models on the items all of them scored: the top-10 hit rate per
 * arrival day and the pairwise win rate. Pure, for testing.
 */
export function compareRankings(rows: RankingRow[], models: string[]): ModelRanking[] {
	const byItem = new Map<string, Map<string, RankingRow>>();
	for (const r of rows) {
		if (!models.includes(r.model)) continue;
		const m = byItem.get(r.item) ?? new Map<string, RankingRow>();
		m.set(r.model, r);
		byItem.set(r.item, m);
	}
	const common = [...byItem.values()].filter((m) => models.every((model) => m.has(model)));
	return models.map((model) => {
		const scored = common.map((m) => m.get(model)!);
		const days = new Map<string, RankingRow[]>();
		for (const r of scored) days.set(r.day, [...(days.get(r.day) ?? []), r]);
		let taken = 0;
		let hits = 0;
		for (const dayRows of days.values()) {
			const top = [...dayRows].sort((a, b) => b.score - a.score).slice(0, 10);
			taken += top.length;
			hits += top.filter((r) => r.hit).length;
		}
		return {
			model,
			items: scored.length,
			top10: taken ? hits / taken : null,
			pairwise: pairwiseWin(scored)
		};
	});
}

/**
 * The side-by-side test's scoreboard: every model's p_open on the items they
 * all scored, judged against what you did. Only items you opened or cleared
 * count, so posts you never saw (or a day you didn't open the app) leave no
 * mark; "Mark all read" doesn't count as clearing.
 */
export async function modelComparison(
	db: Db,
	userId: string,
	models: string[]
): Promise<ModelRanking[]> {
	const rows = await db.all<{
		model: string;
		item_kind: string;
		item_id: string;
		created_at: number;
		p_open: number;
		hit: number;
	}>(sql`
		select p.model, p.item_kind, p.item_id, p.created_at, p.p_open,
			case when p.item_kind = 'post'
				then coalesce(es.opened_at, eh.opened_at) is not null
					or exists (select 1 from links k where k.user_id = p.user_id
						and k.source_entry_id = p.item_id and k.is_reference = 1)
				else l.opened_at is not null or coalesce(l.is_reference, 0) = 1 end as hit
		from predictions p
		left join entry_state es on p.item_kind = 'post'
			and es.user_id = p.user_id and es.entry_id = p.item_id
		left join entry_history eh on p.item_kind = 'post'
			and eh.user_id = p.user_id and eh.entry_id = p.item_id
		left join links l on p.item_kind = 'link' and l.id = p.item_id and l.user_id = p.user_id
		where p.user_id = ${userId} and p.error is null and p.p_open is not null
			and p.model in (${sql.join(
				models.map((m) => sql`${m}`),
				sql`, `
			)})
			and case when p.item_kind = 'post'
				then coalesce(es.opened_at, eh.opened_at, es.dismissed_at, eh.dismissed_at) is not null
				else l.opened_at is not null or l.status = 'archived' end`);
	// Arrival day: when the live model first scored it (the earliest prediction).
	const first = new Map<string, number>();
	for (const r of rows) {
		const key = `${r.item_kind}:${r.item_id}`;
		first.set(key, Math.min(first.get(key) ?? Infinity, Number(r.created_at)));
	}
	return compareRankings(
		rows.map((r) => {
			const item = `${r.item_kind}:${r.item_id}`;
			return {
				model: r.model,
				item,
				day: new Date(first.get(item)!).toISOString().slice(0, 10),
				score: Number(r.p_open),
				hit: Boolean(r.hit)
			};
		}),
		models
	);
}
