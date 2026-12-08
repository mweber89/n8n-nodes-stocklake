'use strict';

/**
 * Fake Stocklake MCP server + fake n8n execution context.
 *
 * The node talks to Stocklake with one JSON-RPC `tools/call` POST per item.
 * `createFakeMcp` plays the server: it records the exact tool name and arguments
 * of every call and answers with canned responses, in the same envelope the real
 * API uses (structuredContent plus a JSON string in content[0].text).
 *
 * `runNode` drives a node's real `execute()` against it, so a test covers the
 * whole path: node parameters -> tool call -> response -> output items. Nothing
 * here touches the network.
 */

/**
 * @param {Record<string, unknown | ((args: object) => unknown)>} tools
 *   tool name -> canned structured response (or a function of the arguments).
 *   A response of the form `{ __rpcError: {...} }`, `{ __toolError: text }` or
 *   `{ __httpError: {...} }` makes the fake fail the way the real server does.
 *   `{ __toolError: text, __remaining: n }` also reports n as x-ratelimit-remaining, as
 *   the real server does on a refusal at the limit (HTTP 200, isError, headers kept).
 */
function createFakeMcp(tools = {}, { dailyLimit = 200, search = () => [] } = {}) {
	const calls = [];
	const searches = [];
	const timeouts = [];
	let remainingOverride;

	async function handle(options, credentialName) {
		if (options.method === 'GET' && String(options.url).endsWith('/api/search')) {
			searches.push(options.qs?.q);
			return { results: search(options.qs?.q) };
		}
		remainingOverride = undefined;
		const result = await handleToolCall(options, credentialName);
		// Like n8n with returnFullResponse: the body plus the response headers, as sent by the API.
		return options.returnFullResponse
			? {
					statusCode: 200,
					headers: {
						'x-ratelimit-limit': String(dailyLimit),
						'x-ratelimit-remaining': String(
							remainingOverride ?? Math.max(0, dailyLimit - calls.length),
						),
					},
					body: result,
				}
			: result;
	}

	async function handleToolCall(options, credentialName) {
		const body = options.body;
		if (!body || body.method !== 'tools/call') {
			throw new Error(`Fake MCP only understands tools/call, got ${JSON.stringify(body)}`);
		}
		const toolName = body.params.name;
		const toolArguments = body.params.arguments;
		calls.push({
			toolName,
			arguments: toolArguments,
			url: options.url,
			credential: credentialName ?? null,
		});
		timeouts.push(options.timeout);

		if (!(toolName in tools)) {
			return {
				jsonrpc: '2.0',
				id: body.id,
				result: { isError: true, content: [{ type: 'text', text: `Unknown tool: ${toolName}` }] },
			};
		}
		const entry = tools[toolName];
		const payload = typeof entry === 'function' ? entry(toolArguments) : entry;

		if (payload && payload.__httpError) {
			const err = new Error(payload.__httpError.message ?? 'HTTP error');
			Object.assign(err, payload.__httpError);
			throw err;
		}
		if (payload && payload.__rpcError) {
			return { jsonrpc: '2.0', id: body.id, error: payload.__rpcError };
		}
		if (payload && payload.__toolError !== undefined) {
			if (payload.__remaining !== undefined) remainingOverride = payload.__remaining;
			return {
				jsonrpc: '2.0',
				id: body.id,
				result: { isError: true, content: [{ type: 'text', text: payload.__toolError }] },
			};
		}
		return {
			jsonrpc: '2.0',
			id: body.id,
			result: { content: [{ type: 'text', text: JSON.stringify(payload) }], structuredContent: payload },
		};
	}

	return {
		calls,
		searches,
		/** The `timeout` option of every request, in order (undefined when none was set). */
		timeouts,
		httpRequest: (options) => handle(options, null),
		httpRequestWithAuthentication(credentialName, options) {
			return handle(options, credentialName);
		},
	};
}

/** Does one `displayOptions.show` clause accept the current parameter values? */
function showMatches(show, values) {
	return Object.entries(show ?? {}).every(([key, allowed]) => {
		const actual = values[key];
		return allowed.some((candidate) => {
			if (candidate !== null && typeof candidate === 'object' && candidate._cnd) {
				const cnd = candidate._cnd;
				if ('gte' in cnd) return actual >= cnd.gte;
				if ('gt' in cnd) return actual > cnd.gt;
				if ('lte' in cnd) return actual <= cnd.lte;
				if ('lt' in cnd) return actual < cnd.lt;
				if ('eq' in cnd) return actual === cnd.eq;
				if ('not' in cnd) return actual !== cnd.not;
				return false;
			}
			return candidate === actual;
		});
	});
}

/**
 * What n8n does before execute(): every parameter the user did not set takes the
 * default of the property that is visible for the current resource / operation /
 * version. Reproducing it keeps tests honest about the defaults the UI really sends.
 */
function resolveParameters(description, given, typeVersion, asTool = false) {
	const values = { ...given, '@version': typeVersion, '@tool': asTool };
	for (const property of description.properties) {
		if (property.name in values) continue;
		const show = property.displayOptions?.show;
		const hide = property.displayOptions?.hide;
		if (show && !showMatches(show, values)) continue;
		// Like n8n: all of `show` must match, any one entry of `hide` hides the property.
		if (hide && Object.keys(hide).some((key) => showMatches({ [key]: hide[key] }, values))) continue;
		// n8n marks the default of a resource locator as one (`__rl`).
		values[property.name] =
			property.type === 'resourceLocator' && property.default && typeof property.default === 'object'
				? { __rl: true, ...property.default }
				: property.default;
	}
	delete values['@version'];
	delete values['@tool'];
	return values;
}

/**
 * What n8n does for a tool: a value that is a `$fromAI()` expression takes what the agent
 * sent for that key, or the default written in the call; without either the agent's call
 * is refused (the tool schema requires the argument).
 */
function fillFromAI(value, args) {
	if (typeof value === 'string' && /^=\s*\{\{\s*\$fromAI\(/.test(value)) {
		const [call] = extractFromAICalls(value);
		if (args[call.key] !== undefined) return args[call.key];
		if (call.defaultValue !== undefined) return call.defaultValue;
		throw new Error(`The agent did not send the required argument "${call.key}"`);
	}
	if (Array.isArray(value)) return value.map((v) => fillFromAI(v, args));
	if (value && typeof value === 'object') {
		return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, fillFromAI(v, args)]));
	}
	return value;
}

const { extractFromAICalls } = require('n8n-workflow');

/** The node instance for one version, whether the class is versioned or not. */
function loadNode(NodeClass, version) {
	const instance = new NodeClass();
	if (instance.nodeVersions) return instance.nodeVersions[version];
	return instance;
}

/**
 * Runs `node.execute()` for the given items.
 *
 * @param {object} node          node instance for the version under test
 * @param {object} opts
 * @param {object | object[]} opts.params  user-set parameters (one object, or one per item)
 * @param {object} opts.fake     from createFakeMcp
 * @param {number} opts.typeVersion
 * @param {object[]} [opts.items]
 * @param {boolean} [opts.continueOnFail]
 * @param {boolean} [opts.apiKeyCredential]  whether an API-key credential is attached
 * @param {object[]} [opts.hints]  filled with the execution hints the node adds
 * @param {boolean} [opts.asTool]  run as the Stocklake Tool of an AI agent (`@tool` is true)
 * @param {object} [opts.toolArguments]  what the agent sent, for the `$fromAI()` values
 */
async function runNode(node, opts) {
	const { fake, typeVersion, continueOnFail = false, apiKeyCredential = false } = opts;
	const items = opts.items ?? (Array.isArray(opts.params) ? opts.params.map(() => ({ json: {} })) : [{ json: {} }]);
	const hints = opts.hints ?? [];
	// With no input items the parameters of item 0 still exist, as in n8n.
	const perItem = Array.isArray(opts.params) ? opts.params : items.length > 0 ? items.map(() => opts.params) : [opts.params];
	const { asTool = false, toolArguments = {} } = opts;
	const resolved = perItem.map((p) => {
		const values = resolveParameters(node.description, p, typeVersion, asTool);
		return asTool ? fillFromAI(values, toolArguments) : values;
	});

	const context = {
		getInputData: () => items,
		getNodeParameter(name, itemIndex, fallback, options) {
			const values = resolved[itemIndex];
			if (!(name in values)) return fallback;
			const value = values[name];
			if (options?.extractValue && value !== null && typeof value === 'object' && value.__rl) {
				return value.value;
			}
			return value;
		},
		getNode: () => ({
			name: 'Stocklake',
			type: 'n8n-nodes-stocklake.stocklake',
			typeVersion,
			credentials: apiKeyCredential ? { stocklakeApi: { id: '1', name: 'Stocklake API' } } : undefined,
		}),
		continueOnFail: () => continueOnFail,
		addExecutionHints: (...added) => hints.push(...added),
		helpers: {
			httpRequest: fake.httpRequest,
			httpRequestWithAuthentication: fake.httpRequestWithAuthentication,
			prepareBinaryData: async (buffer, fileName, mimeType) => ({
				data: buffer.toString('base64'),
				mimeType,
				fileName,
				fileExtension: String(fileName).split('.').pop(),
				fileSize: String(buffer.length),
			}),
			returnJsonArray: (data) => (Array.isArray(data) ? data : [data]).map((json) => ({ json })),
			constructExecutionMetaData: (data, { itemData }) =>
				data.map((d) => ({ ...d, pairedItem: itemData })),
		},
	};

	const output = await node.execute.call(context);
	return output;
}

/**
 * Runs a loadOptions / listSearch function the way the n8n editor does.
 *
 * @param {Function} method  the node's loader (called with an ILoadOptionsFunctions `this`)
 * @param {object} opts
 * @param {object} opts.fake  from createFakeMcp
 * @param {'apiKey'|'oAuth2'|'guest'} [opts.auth]  guest = apiKey authentication, no credential
 * @param {string} [opts.credentialId]
 * @param {string} [opts.filter]  search text for listSearch methods
 */
async function runLoader(method, { fake, auth = 'apiKey', credentialId = 'cred-1', filter } = {}) {
	const credentials =
		auth === 'oAuth2'
			? { stocklakeOAuth2Api: { id: credentialId, name: 'Stocklake OAuth2' } }
			: auth === 'apiKey'
				? { stocklakeApi: { id: credentialId, name: 'Stocklake API' } }
				: undefined;
	const context = {
		getNodeParameter: (name, fallback) =>
			name === 'authentication' ? (auth === 'oAuth2' ? 'oAuth2' : 'apiKey') : fallback,
		getNode: () => ({ name: 'Stocklake', type: 'n8n-nodes-stocklake.stocklake', credentials }),
		helpers: {
			httpRequest: fake.httpRequest,
			httpRequestWithAuthentication: fake.httpRequestWithAuthentication,
		},
	};
	return await method.call(context, filter);
}

module.exports = {
	createFakeMcp,
	fillFromAI,
	loadNode,
	resolveParameters,
	runNode,
	runLoader,
};
