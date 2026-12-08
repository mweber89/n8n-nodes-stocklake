'use strict';

const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const { Stocklake } = require('../dist/nodes/Stocklake/Stocklake.node');
const { StocklakeTrigger } = require('../dist/nodes/StocklakeTrigger/StocklakeTrigger.node');
const generic = require('../dist/nodes/Stocklake/GenericFunctions');
const poll = require('../dist/nodes/StocklakeTrigger/poll');
const { insiderSales } = require('../dist/nodes/Stocklake/composites');
const { createFakeMcp, loadNode, runNode, runLoader } = require('./helpers/fakeMcp');
const { runPoll } = require('./helpers/fakePoll');
const loaders = require('../dist/nodes/Stocklake/loadOptions');
const { DAILY_SHORT, DAILY_FIRST, notEnough, limitReply } = require('./fixtures/limitReplies');

/**
 * The limit reply of GH #563 (n8n-nodes-stocklake#11): a tools/call over the daily limit is
 * answered with HTTP 200 and an isError tool result, not 429. "Daily limit reached (" ends
 * the run; "Not enough calls left today (" asks for less and is never halved down to single
 * symbols. The second half of the file pins the fields that can now be null.
 */

const v1 = loadNode(Stocklake, 1);
const v2 = loadNode(Stocklake, 2);
const run = (opts) => runNode(v2, { typeVersion: 2, ...opts });

let waits;
const realSleep = generic.timing.sleep;
beforeEach(() => {
	waits = [];
	generic.timing.sleep = async (ms) => {
		waits.push(ms);
	};
});
afterEach(() => {
	generic.timing.sleep = realSleep;
});

const rl = (value) => ({ __rl: true, mode: 'id', value });
const stock = (symbol = 'AAPL', extra = {}) => ({
	resource: 'stock',
	operation: 'get',
	symbol: rl(symbol),
	...extra,
});
const compare = (symbols, extra = {}) => ({ resource: 'stock', operation: 'compare', symbols, ...extra });
const getMany = (symbols, extra = {}) => ({
	resource: 'stock',
	operation: 'getMany',
	symbolSource: 'manual',
	symbols,
	simplify: false,
	...extra,
});
const tickers = (n) => Array.from({ length: n }, (_, i) => `T${i + 1}`);
const list = (n) => tickers(n).join(',');

const doc = (symbol) => ({ symbol, name: `${symbol} Inc.`, price: 100, prev_close: 98, change_pct: 2, indicators: { rsi: 50 } });
const answer = (args) => ({
	count: args.symbols.length,
	requested: args.symbols.length,
	missing: [],
	duplicates_collapsed: 0,
	symbols: Object.fromEntries(args.symbols.map((s) => [s, doc(s)])),
});

/** A server with `left` calls today: a request that costs more is refused with the batch
 * text, at 0 every request gets the daily text. One call per ticker, as the real one bills. */
function allowance(left) {
	return (args) => {
		const cost = args.symbols.length;
		if (left <= 0) return limitReply(DAILY_SHORT, 0);
		if (cost > left) return limitReply(notEnough(left, cost), left);
		left -= cost;
		return answer(args);
	};
}

// ------------------------------------------------------- Daily limit reached

test('Daily limit reached (200 + isError): the item fails with the reset time, no retry, no wait', async () => {
	const fake = createFakeMcp({ get_stock: limitReply(DAILY_SHORT, 0) });
	await assert.rejects(run({ params: stock(), fake }), (err) => {
		assert.equal(
			err.message,
			"Daily limit reached (100 calls/day for tier 'free'). Resets at 00:00 UTC.",
		);
		assert.match(err.description, /did not retry/);
		assert.match(err.description, /Run the workflow again after 00:00 UTC/);
		return true;
	});
	assert.equal(fake.calls.length, 1);
	assert.deepEqual(waits, []);
});

test('the first Daily limit reached of a day carries a Pro offer: the node error leaves it out', async () => {
	const fake = createFakeMcp({ get_stock: limitReply(DAILY_FIRST, 0) });
	await assert.rejects(run({ params: stock(), fake }), (err) => {
		assert.equal(
			err.message,
			"Daily limit reached (100 calls/day for tier 'free'). Resets at 00:00 UTC.",
		);
		assert.doesNotMatch(`${err.message} ${err.description}`, /Pro gives|free trial|example\.test/);
		return true;
	});
});

test('Daily limit reached: the reset time of the response header is added when there is one', async () => {
	const fake = createFakeMcp({ get_stock: limitReply(DAILY_SHORT, 0) });
	const reset = Math.floor(Date.now() / 1000) + 5 * 3600;
	const plain = {
		...fake,
		httpRequest: async (o) => {
			const full = await fake.httpRequest({ ...o, returnFullResponse: true });
			full.headers['x-ratelimit-reset'] = String(reset);
			return full;
		},
		httpRequestWithAuthentication: undefined,
	};
	await assert.rejects(run({ params: stock(), fake: plain }), (err) => {
		assert.match(err.description, /about 5 hours/);
		return true;
	});
});

test('Daily limit reached ends the run: later items fail at once, without a request (Continue On Fail)', async () => {
	const fake = createFakeMcp({ get_stock: limitReply(DAILY_SHORT, 0) });
	const params = ['AAPL', 'MSFT', 'NVDA'].map((s) => stock(s));
	const output = await run({ params, fake, continueOnFail: true });
	assert.equal(fake.calls.length, 1, 'only the first item reached the API');
	assert.equal(output[0].length, 3);
	output[0].forEach((item, i) => {
		assert.match(item.json.error, /^Daily limit reached \(100 calls\/day/);
		assert.match(item.json.errorDescription, /00:00 UTC/);
		assert.deepEqual(item.pairedItem, { item: i });
	});
});

test('Daily limit reached without Continue On Fail ends the run on the first item', async () => {
	const fake = createFakeMcp({ get_stock: limitReply(DAILY_SHORT, 0) });
	await assert.rejects(run({ params: ['AAPL', 'MSFT'].map((s) => stock(s)), fake }), /Daily limit reached/);
	assert.equal(fake.calls.length, 1);
});

test('node version 1 stops on it too (it has no retries of its own)', async () => {
	const fake = createFakeMcp({ get_stock: limitReply(DAILY_SHORT, 0) });
	await assert.rejects(
		runNode(v1, { typeVersion: 1, params: stock(), fake }),
		/Daily limit reached \(100 calls\/day/,
	);
	assert.equal(fake.calls.length, 1);
});

test('Compare at the daily limit: one request, the run ends, nothing is halved', async () => {
	const fake = createFakeMcp({ get_stocks: () => limitReply(DAILY_SHORT, 0) });
	await assert.rejects(run({ params: compare(list(8)), fake }), /Daily limit reached/);
	assert.equal(fake.calls.length, 1);
	assert.deepEqual(waits, []);
});

test('Get Many at the daily limit: one request, the run ends', async () => {
	const fake = createFakeMcp({ get_stocks: () => limitReply(DAILY_SHORT, 0) });
	await assert.rejects(run({ params: getMany(list(30)), fake }), /Daily limit reached/);
	assert.equal(fake.calls.length, 1);
});

test('Check Holdings at the daily limit: one request, the run ends', async () => {
	const fake = createFakeMcp({ get_stocks: () => limitReply(DAILY_SHORT, 0) });
	const lots = tickers(30).map((symbol) => ({ symbol, quantity: 1 }));
	await assert.rejects(
		run({
			params: lots.map((h) => ({
				resource: 'portfolio',
				operation: 'checkHoldings',
				holdingSymbol: h.symbol,
				holdingQuantity: h.quantity,
				holdingCost: '',
			})),
			items: lots.map((json) => ({ json })),
			fake,
		}),
		/Daily limit reached/,
	);
	assert.equal(fake.calls.length, 1);
});

test('Snapshot at the daily limit: the stock call decides, nothing else is asked', async () => {
	const fake = createFakeMcp({ get_stock: limitReply(DAILY_SHORT, 0) });
	await assert.rejects(
		run({ params: { resource: 'stock', operation: 'snapshot', symbol: rl('AAPL') }, fake }),
		/Daily limit reached/,
	);
	assert.equal(fake.calls.length, 1);
});

// ------------------------------------------------------- Not enough calls left

test('Not enough calls left today: says to ask for fewer symbols, no retry, no wait', async () => {
	const fake = createFakeMcp({ get_stocks: () => limitReply(notEnough(11, 25), 11) });
	await assert.rejects(run({ params: getMany(list(25)), fake }), (err) => {
		assert.match(err.message, /^Not enough calls left today \(11 of 100 for tier 'free'\)/);
		assert.match(err.message, /Ask for fewer symbols/);
		assert.match(err.description, /11 calls are left today/);
		assert.match(err.description, /lower Limit, or send fewer symbols/);
		assert.match(err.description, /did not retry/);
		assert.doesNotMatch(err.message, /Resets at 00:00 UTC/);
		return true;
	});
	assert.equal(fake.calls.length, 1);
	assert.deepEqual(waits, []);
});

test('Not enough calls left does not end the run: the next item still asks, and a smaller one fits', async () => {
	const fake = createFakeMcp({ get_stocks: allowance(5) });
	const params = [getMany(list(8)), getMany(list(3))];
	const output = await run({ params, fake, continueOnFail: true });
	assert.equal(fake.calls.length, 2);
	assert.match(output[0][0].json.error, /^Not enough calls left today \(5 of 100/);
	assert.deepEqual(output[0][0].pairedItem, { item: 0 });
	assert.equal(output[0].length, 4, 'the refused item and the three rows of the second');
	assert.deepEqual(output[0].slice(1).map((i) => i.json.symbol), ['T1', 'T2', 'T3']);
});

test('Compare with fewer calls left than tickers: asks once more for what fits, marks the rest failed', async () => {
	const fake = createFakeMcp({ get_stocks: allowance(4) });
	const output = await run({ params: compare(list(10)), fake });
	// 1 refused request + 1 request for the 4 that fit: not 2N-1 = 19.
	assert.equal(fake.calls.length, 2);
	assert.deepEqual(fake.calls[0].arguments.symbols, tickers(10));
	assert.deepEqual(fake.calls[1].arguments.symbols, tickers(4));
	const rows = output[0].map((i) => i.json);
	assert.deepEqual(rows.slice(0, 4).map((r) => r.symbol), tickers(4));
	const failed = rows.slice(4);
	assert.deepEqual(failed.map((r) => r.symbol), tickers(10).slice(4));
	for (const row of failed) {
		assert.equal(row.found, false);
		assert.match(row.error, /^Not enough calls left today \(4 of 100/);
		assert.match(row.error, /Ask for fewer symbols/);
	}
});

test('Compare when even the smaller ask is refused: two requests at most, then the refusal is the error', async () => {
	const fake = createFakeMcp({ get_stocks: () => limitReply(notEnough(4, 10), 4) });
	await assert.rejects(run({ params: compare(list(10)), fake }), /Not enough calls left today/);
	assert.equal(fake.calls.length, 2);
});

test('Compare at one call left: the single symbol that fits is read, the others fail', async () => {
	const fake = createFakeMcp({ get_stocks: allowance(1) });
	const output = await run({ params: compare(list(3)), fake });
	assert.equal(fake.calls.length, 2);
	assert.deepEqual(output[0].map((i) => i.json.symbol), ['T1', 'T2', 'T3']);
	assert.equal(output[0][0].json.found, undefined);
	assert.equal(output[0][1].json.found, false);
});

test('Check Holdings with fewer calls left than holdings: reads what fits, no halving, the rest listed as failed', async () => {
	const fake = createFakeMcp({ get_stocks: allowance(2), get_earnings_calendar: { results: [], count: 0 } });
	const lots = tickers(5).map((symbol) => ({ symbol, quantity: 1 }));
	const output = await run({
		params: lots.map((h) => ({
			resource: 'portfolio',
			operation: 'checkHoldings',
			holdingSymbol: h.symbol,
			holdingQuantity: h.quantity,
			holdingCost: '',
		})),
		items: lots.map((json) => ({ json })),
		fake,
		options: {},
	});
	const quotes = fake.calls.filter((c) => c.toolName === 'get_stocks');
	assert.equal(quotes.length, 2);
	const rows = output[0].map((i) => i.json);
	assert.equal(rows.filter((r) => r.kind === 'holding' && r.found !== false).length, 2);
	assert.equal(rows.filter((r) => r.found === false).length, 3);
	assert.match(rows.find((r) => r.found === false).error, /Not enough calls left today/);
});

test('Check Holdings: a daily limit in a later batch keeps the quotes already read (60 holdings, 30 calls)', async () => {
	const fake = createFakeMcp({
		get_stocks: allowance(30),
		get_earnings_calendar: { results: [], count: 0 },
	});
	const lots = tickers(60).map((symbol) => ({ symbol, quantity: 1 }));
	const output = await run({
		params: lots.map((h) => ({
			resource: 'portfolio',
			operation: 'checkHoldings',
			holdingSymbol: h.symbol,
			holdingQuantity: h.quantity,
			holdingCost: '',
		})),
		items: lots.map((json) => ({ json })),
		fake,
	});
	const rows = output[0].map((i) => i.json);
	const holdings = rows.filter((r) => r.kind === 'holding');
	// 25 in the first batch, 5 of the second (what was left), nothing of the rest.
	assert.equal(holdings.filter((r) => r.found !== false).length, 30);
	const failed = holdings.filter((r) => r.found === false);
	assert.equal(failed.length, 30);
	assert.ok(failed.some((r) => /^Not enough calls left today/.test(r.error)));
	assert.ok(failed.some((r) => /^Daily limit reached/.test(r.error)));
	const summary = rows.find((r) => r.kind === 'summary');
	assert.equal(summary.failed, 30);
	// Batch 1 (25), batch 2 refused and asked again (5), batch 3 refused as daily: 4 requests,
	// and no request after the run stopped.
	assert.equal(fake.calls.filter((c) => c.toolName === 'get_stocks').length, 4);
});

test('Compare: a daily limit with nothing read still fails the run', async () => {
	const fake = createFakeMcp({ get_stocks: () => limitReply(DAILY_SHORT, 0) });
	await assert.rejects(run({ params: compare(list(5)), fake }), /Daily limit reached/);
});

// ------------------------------------------------ other answers are not mistaken for it

test('a tool error that merely mentions a limit is not a stop', async () => {
	const fake = createFakeMcp({
		get_stock: () => ({ __toolError: 'Invalid symbol: the daily limit reached text is not first' }),
	});
	const out = await run({ params: ['AAPL', 'MSFT'].map((s) => stock(s)), fake, continueOnFail: true });
	assert.equal(fake.calls.length, 2, 'the second item still reached the API');
	assert.equal(out[0].length, 2);
});

test('a pacing 429 is still retried and a 429 used-up allowance still stops (unchanged)', async () => {
	let n = 0;
	const fake = createFakeMcp({
		get_stock: () =>
			n++ === 0
				? { __httpError: { message: 'x', response: { status: 429, headers: { 'retry-after': '1' }, data: { error: 'Too many requests' } } } }
				: { symbol: 'AAPL' },
	});
	await run({ params: stock(), fake });
	assert.deepEqual(waits, [1000]);

	const daily = createFakeMcp({
		get_stock: () => ({
			__httpError: {
				message: 'x',
				response: { status: 429, headers: { 'x-ratelimit-remaining': '0' }, data: { error: "Daily limit reached (100 calls/day for tier 'free')" } },
			},
		}),
	});
	await assert.rejects(run({ params: stock(), fake: daily }), /Daily limit reached/);
	assert.equal(daily.calls.length, 1);
});

test('limitRefusal reads only an isError result whose text starts with one of the two sentences', () => {
	const refusal = (text, isError = true) =>
		generic.limitRefusal({ isError, content: [{ type: 'text', text }] }, undefined);
	assert.equal(refusal(DAILY_SHORT).kind, 'daily');
	assert.equal(refusal(`  ${DAILY_FIRST}`).kind, 'daily');
	assert.equal(refusal(notEnough(7)).kind, 'batch');
	assert.equal(refusal(notEnough(7)).remaining, 7);
	assert.equal(refusal(DAILY_SHORT, false), undefined);
	assert.equal(refusal('Unknown tool: get_nope'), undefined);
	assert.equal(refusal(JSON.stringify({ error: 'pro_required' })), undefined);
	assert.equal(generic.limitRefusal(undefined, undefined), undefined);
	assert.equal(generic.limitRefusal({ isError: true }, undefined), undefined);
});

// ------------------------------------------------------- fields that can now be null

test('Get Insider Activity: null counts, null values and the new coverage fields pass through', async () => {
	const response = {
		symbol: 'AAPL',
		days: 90,
		coverage: 'partial',
		coverage_note: 'Only the last 60 days are covered for this stock.',
		insider_buys: null,
		insider_sells: null,
		insider_buy_value: null,
		insider_sell_value: null,
		inst_ownership: null,
		inst_ownership_note: 'Reported above 100, not shown.',
		transactions: [{ date: '2026-11-03', name: 'A', type: 'BUY', shares: null, price: null, value: null }],
	};
	const fake = createFakeMcp({ get_insider_activity: response });
	const output = await run({
		params: { resource: 'stock', operation: 'getInsiderActivity', symbol: rl('AAPL') },
		fake,
	});
	assert.equal(output[0].length, 1);
	assert.equal(output[0][0].json.insider_buys, null);
	assert.equal(output[0][0].json.inst_ownership, null);
	assert.equal(output[0][0].json.coverage, 'partial');
	assert.equal(output[0][0].json.coverage_note, response.coverage_note);
});

test('Get Research: a null institutional_pct with its note passes through', async () => {
	const response = {
		symbol: 'COIN',
		sentiment: { institutional_pct: null, institutional_pct_note: 'Above 100: not shown.' },
	};
	const fake = createFakeMcp({ get_stock_research: response });
	const output = await run({
		params: { resource: 'stock', operation: 'getResearch', symbol: rl('COIN') },
		fake,
	});
	assert.deepEqual(output[0][0].json.sentiment, response.sentiment);
});

test('insiderSales ignores null values, null shares and a missing list', () => {
	const now = new Date('2026-11-06T12:00:00Z');
	assert.deepEqual(insiderSales({ insider_sells: null, insider_sell_value: null, transactions: null }, now), {
		valueUsd: 0,
		count: 0,
	});
	const sale = (extra) => ({ type: 'SELL', date: '2026-11-01', ...extra });
	assert.deepEqual(
		insiderSales(
			{ transactions: [sale({ value: null, shares: null, price: null }), sale({ value: null, shares: 10, price: 5 }), sale({ value: 100 })] },
			now,
		),
		{ valueUsd: 150, count: 3 },
	);
});

test('Check Holdings reads an insider answer with null counts and values without failing', async () => {
	const fake = createFakeMcp({
		get_stocks: (args) => ({
			...answer(args),
			symbols: Object.fromEntries(args.symbols.map((s) => [s, { ...doc(s), rating: { score: 6 } }])),
		}),
		get_earnings_calendar: { results: [], count: 0 },
		get_insider_activity: {
			symbol: 'AAPL',
			coverage: 'none',
			insider_buys: null,
			insider_sells: null,
			insider_buy_value: null,
			insider_sell_value: null,
			transactions: [],
		},
	});
	const output = await run({
		params: [{ resource: 'portfolio', operation: 'checkHoldings', holdingSymbol: 'AAPL', holdingQuantity: 3, holdingCost: '' }],
		items: [{ json: {} }],
		fake,
	});
	const rows = output[0].map((i) => i.json);
	assert.equal(rows[0].symbol, 'AAPL');
	assert.deepEqual(rows[0].flags, []);
	assert.equal(rows[1].kind, 'summary');
	assert.equal(rows[1].failed, 0);
});

test('Get History: an empty series of a brand-new listing returns no rows, and its note shows in the metadata', async () => {
	const response = { symbol: 'NEWCO', count: 0, history: [], note: 'Listed 2 days ago: no completed session yet.' };
	const fake = createFakeMcp({ get_stock_history: response });
	const plain = await run({ params: { resource: 'stock', operation: 'getHistory', symbol: rl('NEWCO') }, fake });
	assert.deepEqual(plain[0], []);
	const withMeta = await run({
		params: { resource: 'stock', operation: 'getHistory', symbol: rl('NEWCO'), options: { includeMetadata: true } },
		fake,
	});
	assert.equal(withMeta[0].length, 1);
	assert.equal(withMeta[0][0].json._meta.note, response.note);
	assert.equal(withMeta[0][0].json._meta.count, 0);
});

test('Get History: a note next to rows is metadata, not a row, and the days argument is passed as given', async () => {
	const fake = createFakeMcp({
		get_stock_history: (args) => ({
			symbol: args.symbol,
			count: 1,
			days: 365,
			note: 'Days limited to 365.',
			history: [{ date: '2026-11-05', open: 1, high: 2, low: 1, close: 2, volume: null }],
		}),
	});
	const output = await run({
		params: { resource: 'stock', operation: 'getHistory', symbol: rl('AAPL'), days: 365, options: { includeMetadata: true } },
		fake,
	});
	assert.equal(fake.calls[0].arguments.days, 365);
	assert.equal(output[0].length, 1);
	assert.equal(output[0][0].json.close, 2);
	assert.equal(output[0][0].json.volume, null);
	assert.equal(output[0][0].json._meta.note, 'Days limited to 365.');
});

test('Trigger: an insider answer with null counts and null transaction fields does not fail the check', async () => {
	const trigger = new StocklakeTrigger();
	let now = Date.parse('2026-11-06T15:00:00Z');
	poll.clock.now = () => now;
	const fake = createFakeMcp({
		get_insider_activity: () => ({
			symbol: 'AAPL',
			coverage: 'partial',
			insider_buys: null,
			insider_sells: null,
			insider_buy_value: null,
			insider_sell_value: null,
			transactions: [
				{ date: null, name: null, type: 'BUY', shares: null, price: null, value: null },
				{ date: '2026-11-03', name: 'B', type: null, shares: 10, price: 5, value: 50 },
			],
		}),
	});
	const opts = { fake, staticData: {}, params: { event: 'insider', symbols: 'AAPL', minPurchaseUsd: 1000 } };
	assert.equal(await runPoll(trigger, opts), null);
	now += 3_600_000;
	assert.equal(await runPoll(trigger, opts), null);
});

// ------------------------------------------------------- dropdown loaders at the limit

test('watchlist loader: a limit refusal is a failed load (short cache), not an empty watchlist for 5 minutes', async () => {
	loaders.clearOptionCache();
	let refused = true;
	const fake = createFakeMcp(
		{
			get_watchlist: () =>
				refused
					? limitReply(DAILY_SHORT, 0)
					: { count: 1, items: [{ symbol: 'RKLB', name: 'Rocket Lab' }] },
		},
		{ dailyLimit: 5000 },
	);
	const first = await runLoader(loaders.searchSymbolsWithWatchlist, { fake, filter: '' });
	assert.deepEqual(first.results, []);

	const realNow = Date.now;
	try {
		// Past the 60 s failure cache, far inside the 5 minute success cache.
		Date.now = () => realNow() + 61_000;
		refused = false;
		const second = await runLoader(loaders.searchSymbolsWithWatchlist, { fake, filter: '' });
		assert.deepEqual(second.results.map((r) => r.value), ['RKLB']);
	} finally {
		Date.now = realNow;
		loaders.clearOptionCache();
	}
});

test('option loaders: a limit refusal falls back to the shipped lists', async () => {
	loaders.clearOptionCache();
	const fake = createFakeMcp({ get_screener: () => limitReply(DAILY_SHORT, 0) });
	const sectors = await runLoader(loaders.getSectors, { fake });
	assert.ok(sectors.length > 5, 'the shipped sector list is offered');
	loaders.clearOptionCache();
});
