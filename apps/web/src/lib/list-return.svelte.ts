import { afterNavigate, goto } from '$app/navigation';
import { listName, listPath, rememberList } from './back';

function sameOrigin(href: string) {
	try {
		const url = new URL(href);
		return url.origin === location.origin ? url : null;
	} catch {
		return null;
	}
}

/**
 * For a reader: the list it was opened from, and a way back to it. Call while
 * the component is set up. Straight from the list, going back is a step back
 * in history, so the list keeps its scroll position; otherwise (after Up next,
 * or a reload) it opens the remembered list afresh.
 */
export function useListReturn() {
	const state = $state({ href: '/', direct: false });
	afterNavigate(({ from }) => {
		// Opened with a full page load (as the inbox's rows are), SvelteKit doesn't
		// know where from: the browser's referrer does, if it's this app.
		const came = from?.url ?? sameOrigin(document.referrer);
		state.direct = Boolean(listPath(came));
		state.href = rememberList(came);
	});
	return {
		get href() {
			return state.href;
		},
		get name() {
			return listName(state.href);
		},
		/** Back to the list; pass the click to keep a link from navigating itself. */
		go(event?: Event) {
			event?.preventDefault();
			if (state.direct) history.back();
			// eslint-disable-next-line svelte/no-navigation-without-resolve -- a path remembered from the list itself
			else goto(state.href, { invalidateAll: true });
		}
	};
}
