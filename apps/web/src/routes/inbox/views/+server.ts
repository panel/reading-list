import { error } from '@sveltejs/kit';
import { parseViewReport, recordViews } from '@reading-list/core';
import type { RequestHandler } from './$types';

/**
 * The inbox page reports which rows were on screen and which it passed over
 * (sent with navigator.sendBeacon as you leave, or as you act on a row).
 */
export const POST: RequestHandler = async ({ locals, request }) => {
	let body: unknown;
	try {
		body = JSON.parse(await request.text());
	} catch {
		error(400, 'Expected JSON');
	}
	const report = parseViewReport(body);
	if (!report) error(400, 'Unreadable view report');
	if (report.seen.length) await recordViews(locals.db, locals.user.id, report);
	return new Response(null, { status: 204 });
};
