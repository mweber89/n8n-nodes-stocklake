'use strict';

/**
 * What Stocklake answers a tools/call with when the account is over its daily limit
 * (GH #563): HTTP 200, `isError: true`, plain text, no structuredContent, not billed.
 * The texts have the shape the server sends (mcpserver/external/auth.py, offer.py,
 * limit_reply.py); the offer paragraph is a stand-in for the Pro offer the first
 * "Daily limit reached" of a UTC day may carry. Used by the fake-server tests and by
 * scripts/check-api.js.
 */

const SHORT_RESET = 'Calls reset at 00:00 UTC, in 5 hours.';

/** "Daily limit reached", as every refusal after the first one of the day. */
const DAILY_SHORT = `Daily limit reached (100 calls/day for tier 'free'). ${SHORT_RESET}`;

/** The first "Daily limit reached" of a UTC day: the same start, then the offer. */
const DAILY_FIRST =
	"Daily limit reached (100 calls/day for tier 'free'). " +
	`${SHORT_RESET} Pro gives 5,000 calls a day and the AI research. ` +
	'Start a free trial at https://stocklake.example.test/upgrade.';

/** A batch that costs more than what is left; `left` calls still fit. */
const notEnough = (left, cost = 25, limit = 100) =>
	`Not enough calls left today (${left} of ${limit} for tier 'free'): this request can cost up to ${cost}, ` +
	'one call per ticker. A smaller request still fits. ' +
	SHORT_RESET;

/** A canned tool answer for createFakeMcp: the 200 + isError refusal, with the header
 * the server keeps on it. */
const limitReply = (text, remaining) => ({ __toolError: text, __remaining: remaining });

module.exports = { DAILY_SHORT, DAILY_FIRST, notEnough, limitReply };
