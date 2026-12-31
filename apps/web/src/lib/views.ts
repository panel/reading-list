import { passedOver } from '@reading-list/core';

/** How long at least half a row must stay on screen to count as seen. */
export const SEEN_AFTER_MS = 1000;

/** The browser's local date, YYYY-MM-DD: one visit per day. */
export function localDay(now = new Date()): string {
	const pad = (n: number) => String(n).padStart(2, '0');
	return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

/**
 * Watches which inbox rows are on screen and which ones you pass over, and
 * reports them to /inbox/views. Rows register with the `track` action; call
 * `acted` when a row is opened, finished or starred. Reports go out with
 * navigator.sendBeacon, so they survive leaving the page.
 */
export function createViewTracker(endpoint: string) {
	const seen = new Set<string>();
	const passed = new Set<string>();
	const handled = new Set<string>();
	const sentSeen = new Set<string>();
	const sentPassed = new Set<string>();
	const timers = new Map<string, ReturnType<typeof setTimeout>>();
	const keyOf = new WeakMap<Element, string>();

	const observer =
		typeof IntersectionObserver === 'undefined'
			? null
			: new IntersectionObserver(
					(entries) => {
						for (const entry of entries) {
							const key = keyOf.get(entry.target);
							if (!key) continue;
							if (entry.intersectionRatio >= 0.5) {
								if (!seen.has(key) && !timers.has(key)) {
									timers.set(
										key,
										setTimeout(() => {
											seen.add(key);
											timers.delete(key);
										}, SEEN_AFTER_MS)
									);
								}
							} else {
								clearTimeout(timers.get(key));
								timers.delete(key);
							}
						}
					},
					{ threshold: [0, 0.5] }
				);

	function flush() {
		if (typeof window === 'undefined') return;
		const newSeen = [...seen].filter((k) => !sentSeen.has(k));
		const newPassed = [...passed].filter((k) => !sentPassed.has(k));
		if (!newSeen.length && !newPassed.length) return;
		const body = JSON.stringify({ day: localDay(), seen: newSeen, passed: newPassed });
		const sent =
			typeof navigator !== 'undefined' && 'sendBeacon' in navigator
				? navigator.sendBeacon(endpoint, new Blob([body], { type: 'application/json' }))
				: false;
		if (!sent) {
			void fetch(endpoint, {
				method: 'POST',
				body,
				headers: { 'content-type': 'application/json' },
				keepalive: true
			}).catch(() => {});
		}
		newSeen.forEach((k) => sentSeen.add(k));
		newPassed.forEach((k) => sentPassed.add(k));
	}

	return {
		/** Svelte action: `use:views.track={key}` on each row. */
		track(node: Element, key: string) {
			keyOf.set(node, key);
			observer?.observe(node);
			return {
				update(next: string) {
					keyOf.set(node, next);
				},
				destroy() {
					observer?.unobserve(node);
				}
			};
		},
		/**
		 * You opened, finished or starred `key`: the seen rows above it in `order`
		 * that you left alone are passed over. Sends the report right away.
		 */
		acted(order: string[], key: string, read: ReadonlySet<string> = new Set()) {
			for (const k of passedOver(order, key, seen, handled, read)) passed.add(k);
			handled.add(key);
			seen.add(key);
			flush();
		},
		flush,
		destroy() {
			flush();
			observer?.disconnect();
			timers.forEach((t) => clearTimeout(t));
		}
	};
}
