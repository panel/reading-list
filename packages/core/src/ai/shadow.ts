/**
 * The side-by-side scoring test. Alongside the live scorer (clef-flash, the
 * first-version prompt), these score the same inbox items quietly, each saved
 * in `predictions` under its own model name. Nothing you see changes: the
 * Settings scorecard compares how well each one ranked what you actually
 * opened, and the winner can replace the live scorer later.
 *
 * The "v2" prompt adds what the first one leaves out: who saved a link (an
 * agent or you), what you reacted to most (notes, highlights, shares), and what
 * you passed over in the inbox.
 */
import { sql } from 'drizzle-orm';
import type { Db } from '../db';
import { decide, estimateCall, type AiRunner } from './decide';
import { estimateNeurons, estimateTokens } from './models';
import { loadProfile, type Profile, type ProfileItem } from './profile';
import { loadItem, saveFailure, savePrediction, type ScoreCandidate } from './score';
import { firstWords, formatState, QUESTIONS, type ItemForModel } from './state';
import { reserveNeurons, settleNeurons, usageDay } from './usage';

export const SHADOW_MODELS = {
	'clef-flash-v2': { kind: 'decision', base: 'clef-flash' },
	'clef-v2': { kind: 'decision', base: 'clef' },
	'haiku-5.5-v2': { kind: 'claude', model: 'claude-haiku-5-5' },
	'bge-m3-sim': { kind: 'embedding', model: '@cf/baai/bge-m3', neuronsPerMTokens: 1075 }
} as const;

export type ShadowModel = keyof typeof SHADOW_MODELS;

export const isShadowModel = (value: unknown): value is ShadowModel =>
	typeof value === 'string' && value in SHADOW_MODELS;

/** A Claude model asked for both chances, as whole percentages. */
export type ClaudeScorer = (prompt: { system: string; user: string }) => Promise<{
	pOpen: number;
	pKeep: number;
	inputTokens: number;
	outputTokens: number;
}>;

export interface ShadowOptions {
	/** The daily Workers AI neuron cap (shared with the live scorer). */
	cap: number;
	/** Absent when no Anthropic key is set: the Claude model is skipped. */
	claude?: ClaudeScorer | null;
	/** Most Claude calls per UTC day. */
	claudeDailyCalls?: number;
	now?: Date;
}

export type ShadowResult =
	| { status: 'scored'; pOpen: number | null; pKeep: number | null }
	| { status: 'capped' | 'gone' | 'skipped' }
	| { status: 'failed'; error: string };

/** What the v2 prompt knows about the reader beyond the first version's profile. */
export interface ProfileV2 extends Profile {
	/** Titles you wrote a note on, highlighted or shared, newest first. */
	reacted: ProfileItem[];
	/** Titles you passed over in the inbox and never opened. */
	passed: ProfileItem[];
}

const LIST = 15;

export async function loadProfileV2(db: Db, userId: string, now = Date.now()): Promise<ProfileV2> {
	const [base, reacted, passed] = await Promise.all([
		loadProfile(db, userId, now),
		db.all<ProfileItem>(sql`
			select title, source from (
				select coalesce(h.title, h.url) as title, '' as source, max(h.created_at) as at
				from highlights h where h.user_id = ${userId}
				group by h.item_kind, h.item_id
				union all
				select coalesce(l.title, l.url), coalesce(l.site_name, ''), coalesce(l.cited_at, l.updated_at)
				from links l
				where l.user_id = ${userId} and (l.note is not null or l.cite_count > 0)
				union all
				select fe.title, '', es.cited_at
				from entry_state es join feed_entries fe on fe.id = es.entry_id
				where es.user_id = ${userId} and es.cited_at is not null
			)
			where title is not null
			group by title
			order by max(at) desc limit ${LIST}`),
		db.all<ProfileItem>(sql`
			select title, source from (
				select fe.title as title, '' as source, max(v.day) as day
				from item_views v
				join feed_entries fe on fe.id = v.item_id
				left join entry_state es on es.entry_id = fe.id and es.user_id = v.user_id
				where v.user_id = ${userId} and v.item_kind = 'post' and v.passed = 1
					and es.opened_at is null
				group by fe.id
				union all
				select coalesce(l.title, l.url), coalesce(l.site_name, ''), max(v.day)
				from item_views v
				join links l on l.id = v.item_id
				where v.user_id = ${userId} and v.item_kind = 'link' and v.passed = 1
					and l.opened_at is null
				group by l.id
			)
			where title is not null
			order by day desc limit ${LIST}`)
	]);
	return { ...base, reacted, passed };
}

/** Who saved a shared link, and how often you've opened that saver's links. */
export interface SaverRecord {
	name: string;
	agent: boolean;
	opened: number;
	finished: number;
}

async function loadSaver(db: Db, userId: string, linkId: string): Promise<SaverRecord | null> {
	const [row] = await db.all<{
		name: string | null;
		scopes: string | null;
		actor: string | null;
		opened: number;
		finished: number;
	}>(sql`
		select t.name as name, t.scopes as scopes,
			(select a.actor from activity a where a.token_id = l.saved_by limit 1) as actor,
			(select count(*) from links o where o.user_id = l.user_id and o.saved_by = l.saved_by
				and o.opened_at is not null) as opened,
			(select count(*) from links o where o.user_id = l.user_id and o.saved_by = l.saved_by
				and (o.opened_at is not null or o.status = 'archived')) as finished
		from links l
		left join api_tokens t on t.id = l.saved_by
		where l.id = ${linkId} and l.user_id = ${userId} and l.saved_by is not null`);
	if (!row) return null;
	const shortcut = row.scopes?.trim() === 'links:write';
	return {
		name: row.name ?? row.actor ?? 'an agent',
		agent: !shortcut,
		opened: Number(row.opened),
		finished: Number(row.finished)
	};
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const list = (items: ProfileItem[]) =>
	items.length
		? items.map((i) => `- ${clip(i.title, 140)}${i.source ? ` (${i.source})` : ''}`).join('\n')
		: '- (none yet)';

/**
 * The v2 state: the first version's, with the reader's strongest reactions and
 * passes added, and a shared link described by who actually saved it.
 */
export function formatStateV2(
	profile: ProfileV2,
	item: ItemForModel,
	saver: SaverRecord | null
): string {
	const base = formatState(profile, item);
	const [reader, theItem] = base.split('\n# The item\n');
	const savedLine =
		item.kind !== 'link'
			? null
			: saver?.agent
				? `Kind: a link an AI agent called "${saver.name}" saved to their reading list on its own. They opened ${saver.opened} of the ${saver.finished} links this agent saved that they've dealt with.`
				: 'Kind: a link they saved to their own reading list themselves';
	const itemLines = theItem
		.split('\n')
		.map((line) => (savedLine && line.startsWith('Kind: ') ? savedLine : line));
	return [
		reader,
		'Titles they wrote notes on, highlighted or shared (their strongest reactions):',
		list(profile.reacted),
		'',
		'Titles they scrolled past in the inbox and chose not to open:',
		list(profile.passed),
		'',
		'# The item',
		...itemLines
	].join('\n');
}

const CLAUDE_SYSTEM = `You rank articles for one person's reading inbox. You get their reading history and one new item. Estimate two chances, each as a whole percentage from 0 to 100: "open", that they open and read it rather than clear it unread, and "keep", that they star it to keep as a long-term reference. Judge from their history, not from how catchy the title is. Answer with the JSON object only.`;

/** Cosine similarity of two vectors (0 when either is empty or flat). */
export function cosine(a: number[], b: number[]): number {
	let dot = 0;
	let na = 0;
	let nb = 0;
	for (let i = 0; i < Math.min(a.length, b.length); i++) {
		dot += a[i] * b[i];
		na += a[i] * a[i];
		nb += b[i] * b[i];
	}
	return na && nb ? dot / Math.sqrt(na * nb) : 0;
}

/**
 * The similarity floor: the mean of the item's three closest matches among
 * what you reacted to or starred. Not a probability, only a ranking.
 */
export function similarityScore(item: number[], positives: number[][]): number | null {
	if (!item.length || !positives.length) return null;
	const sims = positives.map((p) => cosine(item, p)).sort((a, b) => b - a);
	const top = sims.slice(0, 3);
	return Math.max(0, Math.min(1, top.reduce((n, s) => n + s, 0) / top.length));
}

function readVectors(response: unknown): number[][] {
	const body = (response as { result?: unknown })?.result ?? response;
	const data = (body as { data?: unknown })?.data;
	return Array.isArray(data) ? data.filter((v): v is number[] => Array.isArray(v)) : [];
}

async function claudeCallsToday(db: Db, model: string, now: Date) {
	const start = Date.parse(`${usageDay(now)}T00:00:00Z`);
	const [row] = await db.all<{ n: number }>(sql`
		select count(*) as n from predictions where model = ${model} and updated_at >= ${start}`);
	return Number(row?.n ?? 0);
}

/** Scores one item with one shadow model and records the result. */
export async function scoreShadow(
	db: Db,
	ai: AiRunner,
	c: ScoreCandidate,
	model: ShadowModel,
	{ cap, claude = null, claudeDailyCalls = 150, now = new Date() }: ShadowOptions
): Promise<ShadowResult> {
	const spec = SHADOW_MODELS[model];
	if (spec.kind === 'claude' && !claude) return { status: 'skipped' };
	const item = await loadItem(db, c);
	if (!item) return { status: 'gone' };
	const key = { userId: c.userId, itemKind: c.kind, itemId: c.itemId, model };
	const [profile, saver] = await Promise.all([
		loadProfileV2(db, c.userId, now.getTime()),
		c.kind === 'link' ? loadSaver(db, c.userId, c.itemId) : null
	]);

	if (spec.kind === 'embedding') {
		const positives = [...profile.reacted, ...profile.starred].map((p) => p.title).slice(0, 30);
		if (!positives.length) return { status: 'skipped' };
		const itemText = `${item.title}\n${item.text ? firstWords(item.text, 300) : ''}`;
		const texts = [itemText, ...positives];
		const tokens = estimateTokens(texts.join('\n'));
		const estimate = Math.ceil((tokens * spec.neuronsPerMTokens) / 1_000_000);
		if (!(await reserveNeurons(db, estimate, cap, now))) return { status: 'capped' };
		try {
			const vectors = readVectors(await ai.run(spec.model, { text: texts }));
			const score = similarityScore(vectors[0] ?? [], vectors.slice(1));
			await savePrediction(db, key, {
				pOpen: score,
				pKeep: score,
				answers: null,
				inputTokens: tokens,
				neurons: estimate,
				now
			});
			return { status: 'scored', pOpen: score, pKeep: score };
		} catch (err) {
			await settleNeurons(db, estimate, 0, now);
			const error = err instanceof Error ? err.message : String(err);
			await saveFailure(db, key, error, now);
			return { status: 'failed', error };
		}
	}

	const state = formatStateV2(profile, item, saver);

	if (spec.kind === 'claude') {
		if ((await claudeCallsToday(db, model, now)) >= claudeDailyCalls) return { status: 'capped' };
		try {
			const out = await claude!({ system: CLAUDE_SYSTEM, user: state });
			const pOpen = Math.max(0, Math.min(1, out.pOpen / 100));
			const pKeep = Math.max(0, Math.min(1, out.pKeep / 100));
			await savePrediction(db, key, {
				pOpen,
				pKeep,
				answers: JSON.stringify({ open: out.pOpen, keep: out.pKeep, output: out.outputTokens }),
				inputTokens: out.inputTokens,
				neurons: null,
				now
			});
			return { status: 'scored', pOpen, pKeep };
		} catch (err) {
			const error = err instanceof Error ? err.message : String(err);
			await saveFailure(db, key, error, now);
			return { status: 'failed', error };
		}
	}

	const estimate = estimateCall(spec.base, state, QUESTIONS);
	if (!(await reserveNeurons(db, estimate.neurons, cap, now))) return { status: 'capped' };
	try {
		const { answers, inputTokens } = await decide(ai, spec.base, state, QUESTIONS);
		const neurons =
			inputTokens === null ? estimate.neurons : estimateNeurons(spec.base, inputTokens);
		await settleNeurons(db, estimate.neurons, neurons, now);
		const pOpen = answers.open?.type === 'noul' ? answers.open.p : null;
		const pKeep = answers.keep?.type === 'noul' ? answers.keep.p : null;
		await savePrediction(db, key, {
			pOpen,
			pKeep,
			answers: JSON.stringify(answers),
			inputTokens: inputTokens ?? estimate.tokens,
			neurons,
			now
		});
		return { status: 'scored', pOpen, pKeep };
	} catch (err) {
		await settleNeurons(db, estimate.neurons, 0, now);
		const error = err instanceof Error ? err.message : String(err);
		await saveFailure(db, key, error, now);
		return { status: 'failed', error };
	}
}
