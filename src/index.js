const KEY_PREFIX_LENGTH = 14;
const MAX_REQUEST_BYTES = 1024 * 1024;
const MAX_RESPONSES_REQUEST_BYTES = 4 * 1024 * 1024;
const MAX_OUTPUT_TOKENS = 8192;
const DAY_MS = 24 * 60 * 60 * 1000;

const KEY_COLUMNS = "id,name,key_prefix,status,budget_usd,budget_period,period_spent_usd,period_reserved_usd,budget_period_started_at,expires_on,spent_usd,reserved_usd,allowed_models,created_at,updated_at,last_used_at";

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    let response;
    try {
      if (url.pathname === "/health") {
        response = json({ ok: true, service: "openai-usage-gateway" });
      } else if (url.pathname === "/api/config" && request.method === "GET") {
        response = json({ time_zone: env.APP_TIMEZONE || "Asia/Dhaka" });
      } else if (url.pathname.startsWith("/api/")) {
        response = await routeAdmin(request, env, url);
      } else if (url.pathname === "/mcp") {
        response = await routeMcp(request, env, ctx, url);
      } else if (url.pathname.startsWith("/v1/")) {
        response = await routeOpenAI(request, env, ctx, url);
      } else {
        response = await env.ASSETS.fetch(request);
      }
    } catch {
      response = url.pathname.startsWith("/v1/")
        ? openAIError("The gateway could not complete this request.", 503, "gateway_unavailable")
        : json({ error: "The gateway could not complete this request." }, 503);
    }

    if (url.pathname.startsWith("/v1/")) {
      const headers = new Headers(response.headers);
      headers.set("Access-Control-Allow-Origin", "*");
      headers.set("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
      headers.set("Access-Control-Allow-Headers", "Authorization, Content-Type, OpenAI-Organization, OpenAI-Project");
      headers.set("Access-Control-Max-Age", "86400");
      return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
    }
    const secureHeaders = new Headers(response.headers);
    secureHeaders.set("X-Content-Type-Options", "nosniff");
    secureHeaders.set("X-Frame-Options", "DENY");
    secureHeaders.set("Referrer-Policy", "no-referrer");
    secureHeaders.set("Content-Security-Policy", "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'");
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers: secureHeaders });
  },
};

async function routeAdmin(request, env, url) {
  if (url.pathname === "/api/auth/login" && request.method === "POST") {
    return login(request, env);
  }
  if (url.pathname === "/api/auth/refresh" && request.method === "POST") {
    return refreshSession(request, env);
  }
  if (url.pathname === "/api/auth/logout" && request.method === "POST") {
    const token = bearerToken(request);
    if (token) {
      await authFetch(env, "/auth/v1/logout", {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
      }).catch(() => null);
    }
    return new Response(null, { status: 204, headers: noStoreHeaders() });
  }
  if (url.pathname === "/api/auth/session" && request.method === "GET") {
    const auth = await requireAdmin(request, env);
    return auth.response || json({ email: auth.user.email });
  }

  const auth = await requireAdmin(request, env);
  if (auth.response) return auth.response;

  if (url.pathname === "/api/admin/overview" && request.method === "GET") {
    return overview(env);
  }
  if (url.pathname === "/api/admin/usage" && request.method === "GET") {
    return usage(env, url);
  }
  if (url.pathname === "/api/admin/models" && request.method === "GET") {
    return adminModels(env);
  }
  if (url.pathname === "/api/admin/keys" && request.method === "GET") {
    return listKeys(env);
  }
  if (url.pathname === "/api/admin/keys" && request.method === "POST") {
    return createKey(request, env);
  }

  const match = url.pathname.match(/^\/api\/admin\/keys\/([0-9a-f-]{36})$/i);
  if (match && request.method === "PATCH") {
    return updateKey(request, env, match[1]);
  }

  return json({ error: "Not found" }, 404);
}

async function login(request, env) {
  if (!env.ADMIN_EMAIL) return json({ error: "Set ADMIN_EMAIL in Worker secrets first." }, 503);
  const body = await readJson(request, 12_000);
  if (body.error) return body.error;
  const email = String(body.value.email || "").trim().toLowerCase();
  const password = String(body.value.password || "");
  if (!email || !password) return json({ error: "Email and password are required." }, 400);

  const response = await authFetch(env, "/auth/v1/token?grant_type=password", {
    method: "POST",
    body: JSON.stringify({ email, password }),
  });
  const session = await response.json().catch(() => ({}));
  if (!response.ok || !session.access_token) {
    return json({ error: "Sign-in failed. Check your credentials and Supabase Auth settings." }, 401);
  }
  if (String(session.user?.email || "").toLowerCase() !== env.ADMIN_EMAIL.trim().toLowerCase()) {
    await authFetch(env, "/auth/v1/logout", {
      method: "POST",
      headers: { Authorization: `Bearer ${session.access_token}` },
    }).catch(() => null);
    return json({ error: "This account is not allowed to manage the gateway." }, 403);
  }
  return json({
    access_token: session.access_token,
    refresh_token: session.refresh_token,
    expires_in: session.expires_in,
    email: session.user.email,
  });
}

async function refreshSession(request, env) {
  if (!env.ADMIN_EMAIL) return json({ error: "Set ADMIN_EMAIL in Worker secrets first." }, 503);
  const body = await readJson(request, 12_000);
  if (body.error) return body.error;
  const refreshToken = String(body.value.refresh_token || "");
  if (!refreshToken) return json({ error: "Refresh token is required." }, 400);
  const response = await authFetch(env, "/auth/v1/token?grant_type=refresh_token", {
    method: "POST",
    body: JSON.stringify({ refresh_token: refreshToken }),
  });
  const session = await response.json().catch(() => ({}));
  if (!response.ok || !session.access_token) return json({ error: "Session expired. Sign in again." }, 401);
  if (String(session.user?.email || "").toLowerCase() !== env.ADMIN_EMAIL.trim().toLowerCase()) {
    return json({ error: "This account is not allowed to manage the gateway." }, 403);
  }
  return json({
    access_token: session.access_token,
    refresh_token: session.refresh_token,
    expires_in: session.expires_in,
    email: session.user.email,
  });
}

async function requireAdmin(request, env) {
  if (!env.SUPABASE_URL || !env.SUPABASE_PUBLISHABLE_KEY || !env.ADMIN_EMAIL) {
    return { response: json({ error: "Dashboard authentication is not configured." }, 503) };
  }
  const token = bearerToken(request);
  if (!token) return { response: json({ error: "Sign in required." }, 401) };
  const response = await authFetch(env, "/auth/v1/user", {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!response.ok) return { response: json({ error: "Session expired. Sign in again." }, 401) };
  const user = await response.json().catch(() => null);
  if (!user || String(user.email || "").toLowerCase() !== env.ADMIN_EMAIL.trim().toLowerCase()) {
    return { response: json({ error: "This account is not allowed to manage the gateway." }, 403) };
  }
  return { user };
}

async function authFetch(env, path, init = {}) {
  return fetch(`${env.SUPABASE_URL.replace(/\/$/, "")}${path}`, {
    ...init,
    headers: {
      apikey: env.SUPABASE_PUBLISHABLE_KEY,
      "Content-Type": "application/json",
      ...init.headers,
    },
    signal: AbortSignal.timeout(15_000),
  });
}

async function routeOpenAI(request, env, ctx, url) {
  if (request.method === "OPTIONS") return new Response(null, { status: 204 });
  if (url.pathname === "/v1/models" && request.method === "GET") {
    const key = await authenticateGatewayKey(request, env);
    if (key.error) return openAIError(key.error, key.status, "invalid_api_key");
    return json({
      object: "list",
      data: key.row.allowed_models.map((model) => ({ id: model, object: "model", created: 0, owned_by: "openai" })),
    });
  }
  if (url.pathname.startsWith("/v1/models/") && request.method === "GET") {
    const key = await authenticateGatewayKey(request, env);
    if (key.error) return openAIError(key.error, key.status, "invalid_api_key");
    const model = decodeURIComponent(url.pathname.slice("/v1/models/".length));
    if (!key.row.allowed_models.includes(model)) return openAIError("The model is not allowed for this API key.", 403, "model_not_allowed");
    return json({ id: model, object: "model", created: 0, owned_by: "openai" });
  }
  if (url.pathname === "/v1/responses" && request.method === "POST") {
    return proxyResponses(request, env, ctx);
  }
  if (url.pathname === "/v1/chat/completions" && request.method === "POST") {
    return proxyChatCompletion(request, env, ctx);
  }
  return openAIError("This gateway supports POST /v1/responses, POST /v1/chat/completions, and GET /v1/models.", 404, "not_found_error");
}

async function routeMcp(request, env, ctx, url) {
  if (request.method === "GET") return new Response(null, { status: 405, headers: { Allow: "POST" } });
  if (request.method !== "POST") return json({ error: "Method not allowed." }, 405, { Allow: "POST" });
  if (!request.headers.get("Content-Type")?.toLowerCase().startsWith("application/json")) {
    return json({ error: "Content-Type must be application/json." }, 415);
  }

  const origin = request.headers.get("Origin");
  if (origin && origin !== url.origin) return json({ error: "Origin is not allowed." }, 403);
  const accept = request.headers.get("Accept") || "";
  if (!accept.includes("application/json") || !accept.includes("text/event-stream")) {
    return json({ error: "Accept must include application/json and text/event-stream." }, 406);
  }

  const key = await authenticateGatewayKey(request, env);
  if (key.error) return json({ error: key.error }, key.status);
  const versionHeader = request.headers.get("MCP-Protocol-Version");
  const supportedVersions = ["2026-07-28", "2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

  const parsed = await readJson(request, MAX_REQUEST_BYTES);
  if (parsed.error) return parsed.error;
  const message = parsed.value;
  const id = message.id;
  if (message.jsonrpc !== "2.0" || typeof message.method !== "string") {
    return json({ jsonrpc: "2.0", id: id ?? null, error: { code: -32600, message: "Invalid JSON-RPC request." } }, 400);
  }
  if (versionHeader && !supportedVersions.includes(versionHeader)) {
    return json({
      jsonrpc: "2.0",
      id: id ?? null,
      error: { code: -32022, message: "Unsupported protocol version.", data: { supportedVersions } },
    }, 400);
  }
  const modernVersion = "2026-07-28";
  const requestMeta = message.params?._meta || {};
  const modern = versionHeader === modernVersion || requestMeta["io.modelcontextprotocol/protocolVersion"] === modernVersion;
  if (modern) {
    const bodyVersion = requestMeta["io.modelcontextprotocol/protocolVersion"];
    if (versionHeader !== modernVersion || bodyVersion !== modernVersion) {
      return json({ jsonrpc: "2.0", id: id ?? null, error: { code: -32020, message: "MCP protocol version header does not match request metadata." } }, 400);
    }
    const methodHeader = request.headers.get("Mcp-Method");
    const nameHeader = request.headers.get("Mcp-Name");
    const expectedName = message.method === "tools/call" ? message.params?.name : undefined;
    if (methodHeader !== message.method || (expectedName !== undefined && nameHeader !== expectedName)) {
      return json({ jsonrpc: "2.0", id: id ?? null, error: { code: -32020, message: "MCP request headers do not match the JSON-RPC body." } }, 400);
    }
  }
  if (id === undefined || id === null) return new Response(null, { status: 202, headers: { "Cache-Control": "no-store" } });

  let result;
  if (modern && message.method === "server/discover") {
    result = {
      resultType: "complete",
      supportedVersions: [modernVersion],
      capabilities: { tools: { listChanged: false } },
      ttlMs: 0,
      cacheScope: "private",
    };
  } else if (message.method === "initialize" && !modern) {
    const requested = message.params?.protocolVersion;
    const legacyVersions = supportedVersions.filter((version) => version !== modernVersion);
    result = {
      protocolVersion: legacyVersions.includes(requested) ? requested : "2025-11-25",
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: "meterkey", version: "1.0.0" },
      instructions: "Use chat_completion only with a model listed by this server. Calls are charged to the Meterkey token's configured budget. Prompts and completions are not stored by Meterkey.",
    };
  } else if (message.method === "ping" && !modern) {
    result = {};
  } else if (message.method === "tools/list") {
    result = { tools: [mcpChatTool(key.row.allowed_models)] };
  } else if (message.method === "tools/call") {
    result = await callMcpTool(message.params || {}, request, env, ctx, key.row);
  } else {
    return json({ jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found." } }, modern ? 404 : 200);
  }

  if (modern) {
    result.resultType = "complete";
    result._meta = {
      ...(result._meta || {}),
      "io.modelcontextprotocol/serverInfo": { name: "meterkey", version: "1.0.0" },
    };
  }
  return json({ jsonrpc: "2.0", id, result }, 200, { "Cache-Control": "no-store" });
}

function mcpChatTool(models) {
  return {
    name: "chat_completion",
    title: "Generate a response with OpenAI",
    description: "Generate one text response using a model allowed by this Meterkey token. The call counts against its configured budget and is recorded as token usage; prompts and responses are not stored.",
    inputSchema: {
      type: "object",
      properties: {
        model: { type: "string", enum: models, description: "An OpenAI model allowed for this token." },
        prompt: { type: "string", minLength: 1, maxLength: 200000, description: "The user prompt." },
        system_prompt: { type: "string", maxLength: 20000, description: "Optional system instructions." },
        max_output_tokens: { type: "integer", minimum: 1, maximum: MAX_OUTPUT_TOKENS, default: 1024 },
      },
      required: ["model", "prompt"],
      additionalProperties: false,
    },
    outputSchema: {
      type: "object",
      properties: {
        model: { type: "string" },
        text: { type: "string" },
        usage: { type: "object", additionalProperties: true },
      },
      required: ["model", "text", "usage"],
      additionalProperties: false,
    },
  };
}

async function callMcpTool(params, request, env, ctx, key) {
  if (params.name !== "chat_completion") {
    return { content: [{ type: "text", text: `Unknown tool: ${String(params.name || "")}` }], isError: true };
  }
  const args = params.arguments || {};
  const model = String(args.model || "");
  const prompt = String(args.prompt || "");
  const systemPrompt = args.system_prompt === undefined ? "" : String(args.system_prompt);
  const maxOutput = Number(args.max_output_tokens ?? 1024);
  if (!key.allowed_models.includes(model)) {
    return { content: [{ type: "text", text: "Choose a model listed by this MCP server and allowed by the Meterkey token." }], isError: true };
  }
  if (!prompt || prompt.length > 200_000 || systemPrompt.length > 20_000 || !Number.isInteger(maxOutput) || maxOutput < 1 || maxOutput > MAX_OUTPUT_TOKENS) {
    return { content: [{ type: "text", text: "The tool arguments are invalid. Check the prompt and max_output_tokens limit." }], isError: true };
  }

  const messages = [];
  if (systemPrompt) messages.push({ role: "system", content: systemPrompt });
  messages.push({ role: "user", content: prompt });
  const chatRequest = new Request(new URL("/v1/chat/completions", request.url), {
    method: "POST",
    headers: {
      Authorization: `Bearer ${bearerToken(request)}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ model, messages, max_completion_tokens: maxOutput }),
  });
  const response = await proxyChatCompletion(chatRequest, env, ctx);
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const message = payload?.error?.message || "The model request failed.";
    return { content: [{ type: "text", text: message }], isError: true };
  }
  const text = payload?.choices?.[0]?.message?.content || payload?.choices?.[0]?.message?.refusal || "The model returned an empty response.";
  return {
    content: [{ type: "text", text }],
    structuredContent: { model, text, usage: payload.usage || {} },
  };
}

async function authenticateGatewayKey(request, env) {
  if (!env.SUPABASE_URL || !env.SUPABASE_SECRET_KEY) {
    return { error: "Gateway storage is not configured.", status: 503 };
  }
  const token = bearerToken(request);
  if (!token || !/^cfsk_[A-Za-z0-9_-]{40,}$/.test(token)) {
    return { error: "Invalid API key.", status: 401 };
  }
  const prefix = token.slice(0, KEY_PREFIX_LENGTH);
  const params = new URLSearchParams({
    select: "id,key_hash,status,budget_usd,budget_period,period_spent_usd,period_reserved_usd,budget_period_started_at,expires_on,spent_usd,reserved_usd,allowed_models",
    key_prefix: `eq.${prefix}`,
    limit: "1",
  });
  const result = await databaseFetch(env, `gateway_keys?${params}`);
  if (!result.ok) return { error: "Gateway storage is temporarily unavailable.", status: 503 };
  const rows = await result.json().catch(() => []);
  const row = rows[0];
  const candidateHash = await sha256(token);
  if (!row || !(await constantTimeEqual(row.key_hash, candidateHash))) {
    return { error: "Invalid API key.", status: 401 };
  }
  if (row.status !== "active") return { error: "This API key is paused or archived.", status: 403 };
  if (row.expires_on && row.expires_on < dateInTimeZone(new Date(), appTimeZone(env))) {
    return { error: "This API key has expired.", status: 403 };
  }
  return { row };
}

async function proxyChatCompletion(request, env, ctx) {
  const keyResult = await authenticateGatewayKey(request, env);
  if (keyResult.error) return openAIError(keyResult.error, keyResult.status, "invalid_api_key");
  const key = keyResult.row;
  const raw = await readBodyCapped(request, MAX_REQUEST_BYTES);
  if (raw.error) return openAIError(raw.error, raw.status, "invalid_request_error");

  let body;
  try {
    body = JSON.parse(raw.text);
  } catch {
    return openAIError("Request body must be valid JSON.", 400, "invalid_request_error");
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return openAIError("Request body must be a JSON object.", 400, "invalid_request_error");
  }
  const model = String(body.model || "");
  if (!model || !key.allowed_models.includes(model)) {
    return openAIError("The requested model is not allowed for this API key.", 403, "model_not_allowed");
  }
  if (!Array.isArray(body.messages) || body.messages.length === 0 || !body.messages.every(isTextMessage)) {
    return openAIError("This first version accepts text-only chat messages.", 400, "unsupported_request");
  }
  if (body.tools || body.functions || body.function_call || body.tool_choice || body.modalities || body.audio) {
    return openAIError("Tool and multimodal requests are not enabled because their costs need separate accounting.", 400, "unsupported_request");
  }
  if (body.prompt_cache_retention) {
    return openAIError("Extended prompt-cache retention is not included in budget accounting.", 400, "unsupported_request");
  }
  if (body.n !== undefined && Number(body.n) !== 1) {
    return openAIError("Only one completion per request is enabled for budget accounting.", 400, "unsupported_request");
  }
  if (body.service_tier && !["auto", "default"].includes(body.service_tier)) {
    return openAIError("Only standard model processing is included in budget accounting.", 400, "unsupported_request");
  }
  body.service_tier = "default";

  const rateResult = await getRate(env, model);
  if (!rateResult) return openAIError("No usage price is configured for this model.", 403, "model_not_priced");
  const requestedOutput = Number(body.max_completion_tokens ?? body.max_tokens ?? 1024);
  if (!Number.isFinite(requestedOutput) || requestedOutput < 1) {
    return openAIError("max_completion_tokens must be a positive integer.", 400, "invalid_request_error");
  }
  const outputLimit = Math.min(Math.floor(requestedOutput), MAX_OUTPUT_TOKENS);
  delete body.max_tokens;
  body.max_completion_tokens = outputLimit;
  const isStreaming = body.stream === true;
  if (isStreaming) {
    body.stream_options = { ...(body.stream_options || {}), include_usage: true };
  }

  const inputByteCeiling = new TextEncoder().encode(JSON.stringify(body)).length;
  const reservation = estimateUpperBound(rateResult, inputByteCeiling, outputLimit);
  const reserved = await databaseRpc(env, "reserve_gateway_budget", {
    p_key_id: key.id,
    p_reservation_usd: reservation.toFixed(10),
  });
  if (!reserved.ok || reserved.value !== true) {
    return openAIError("The key is at its budget limit or another request has reserved the remaining budget.", 429, "insufficient_quota");
  }

  let upstream;
  try {
    upstream = await fetch("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.OPENAI_API_KEY}`,
        "Content-Type": "application/json",
        Accept: isStreaming ? "text/event-stream" : "application/json",
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(120_000),
    });
  } catch {
    await releaseReservation(env, key.id, reservation);
    return openAIError("The upstream OpenAI request failed before a response was received.", 502, "upstream_error");
  }

  if (!upstream.ok) {
    await releaseReservation(env, key.id, reservation);
    return copyUpstream(upstream);
  }

  const upstreamRequestId = upstream.headers.get("x-request-id");
  if (isStreaming && upstream.body) {
    const [clientStream, accountingStream] = upstream.body.tee();
    ctx.waitUntil(accountForStream(env, accountingStream, { ...key, model }, rateResult, reservation, upstreamRequestId, upstream.status));
    return copyUpstream(upstream, clientStream);
  }

  const payload = await upstream.clone().json().catch(() => null);
  const usage = payload?.usage || null;
  const actual = usage
    ? usageCost(rateResult, usage)
    : { input: 0, output: 0, cached: 0, cost: reservation };
  await finalizeReservation(env, key.id, reservation, actual, model, upstreamRequestId, upstream.status);
  return copyUpstream(upstream);
}

async function proxyResponses(request, env, ctx) {
  const keyResult = await authenticateGatewayKey(request, env);
  if (keyResult.error) return openAIError(keyResult.error, keyResult.status, "invalid_api_key");
  const key = keyResult.row;
  const raw = await readBodyCapped(request, MAX_RESPONSES_REQUEST_BYTES);
  if (raw.error) return openAIError(raw.error, raw.status, "invalid_request_error");

  let body;
  try {
    body = JSON.parse(raw.text);
  } catch {
    return openAIError("Request body must be valid JSON.", 400, "invalid_request_error");
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return openAIError("Request body must be a JSON object.", 400, "invalid_request_error");
  }
  const model = String(body.model || "");
  if (!model || !key.allowed_models.includes(model)) {
    return openAIError("The requested model is not allowed for this API key.", 403, "model_not_allowed");
  }
  if (!(typeof body.input === "string" || Array.isArray(body.input))) {
    return openAIError("The Responses API input must be a string or an array.", 400, "invalid_request_error");
  }

  const rateResult = await getRate(env, model);
  if (!rateResult) return openAIError("No usage price is configured for this model.", 403, "model_not_priced");
  const requestedOutput = Number(body.max_output_tokens ?? MAX_OUTPUT_TOKENS);
  if (!Number.isFinite(requestedOutput) || requestedOutput < 1) {
    return openAIError("max_output_tokens must be a positive integer.", 400, "invalid_request_error");
  }
  body.max_output_tokens = Math.min(Math.floor(requestedOutput), MAX_OUTPUT_TOKENS);
  const isStreaming = body.stream === true;
  const inputByteCeiling = new TextEncoder().encode(JSON.stringify(body)).length;
  const reservation = estimateUpperBound(rateResult, inputByteCeiling, body.max_output_tokens);
  const reserved = await databaseRpc(env, "reserve_gateway_budget", {
    p_key_id: key.id,
    p_reservation_usd: reservation.toFixed(10),
  });
  if (!reserved.ok || reserved.value !== true) {
    return openAIError("The key is at its budget limit or another request has reserved the remaining budget.", 429, "insufficient_quota");
  }

  let upstream;
  try {
    upstream = await fetch("https://api.openai.com/v1/responses", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.OPENAI_API_KEY}`,
        "Content-Type": "application/json",
        Accept: isStreaming ? "text/event-stream" : "application/json",
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(120_000),
    });
  } catch {
    await releaseReservation(env, key.id, reservation);
    return openAIError("The upstream OpenAI request failed before a response was received.", 502, "upstream_error");
  }

  if (!upstream.ok) {
    await releaseReservation(env, key.id, reservation);
    return copyUpstream(upstream);
  }

  const upstreamRequestId = upstream.headers.get("x-request-id");
  if (isStreaming && upstream.body) {
    const [clientStream, accountingStream] = upstream.body.tee();
    ctx.waitUntil(accountForStream(env, accountingStream, { ...key, model }, rateResult, reservation, upstreamRequestId, upstream.status, "/v1/responses"));
    return copyUpstream(upstream, clientStream);
  }

  const payload = await upstream.clone().json().catch(() => null);
  const usage = payload?.usage || null;
  const actual = usage
    ? usageCost(rateResult, usage)
    : { input: 0, output: 0, cached: 0, cost: reservation };
  await finalizeReservation(env, key.id, reservation, actual, model, upstreamRequestId, upstream.status, "/v1/responses");
  return copyUpstream(upstream);
}

function isTextMessage(message) {
  if (!message || typeof message !== "object") return false;
  const content = message.content;
  if (typeof content === "string") return true;
  return Array.isArray(content) && content.every((part) => part && part.type === "text" && typeof part.text === "string");
}

function estimateUpperBound(rate, inputByteCeiling, outputTokenCeiling) {
  const input = Number(rate.input_usd_per_million) * inputByteCeiling;
  const output = Number(rate.output_usd_per_million) * outputTokenCeiling;
  return Math.max(0.00000001, ((input + output) / 1_000_000) * 1.05);
}

function usageCost(rate, usage) {
  const input = Math.max(0, Number(usage.prompt_tokens ?? usage.input_tokens ?? 0) || 0);
  const output = Math.max(0, Number(usage.completion_tokens ?? usage.output_tokens ?? 0) || 0);
  const details = usage.prompt_tokens_details || usage.input_tokens_details || {};
  const cached = Math.min(input, Math.max(0, Number(details.cached_tokens || 0) || 0));
  const regularInputRate = Number(rate.input_usd_per_million);
  const cachedInputRate = Number(rate.cached_input_usd_per_million);
  const cost = (input * regularInputRate + output * Number(rate.output_usd_per_million) - cached * (regularInputRate - cachedInputRate)) / 1_000_000;
  return { input, output, cached, cost: Math.max(0, cost) };
}

async function accountForStream(env, stream, key, rate, reservation, requestId, statusCode, endpoint = "/v1/chat/completions") {
  let usage = null;
  try {
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    let pending = "";
    for (;;) {
      const { value, done } = await reader.read();
      pending += decoder.decode(value || new Uint8Array(), { stream: !done });
      const lines = pending.split(/\r?\n/);
      pending = lines.pop() || "";
      for (const line of lines) {
        if (!line.startsWith("data:")) continue;
        const data = line.slice(5).trim();
        if (!data || data === "[DONE]") continue;
        try {
          const event = JSON.parse(data);
          if (event.usage) usage = event.usage;
          else if (event.response?.usage) usage = event.response.usage;
        } catch {
          // Ignore non-JSON SSE events while retaining the stream for the client.
        }
      }
      if (done) break;
    }
    if (pending.startsWith("data:")) {
      const data = pending.slice(5).trim();
      if (data && data !== "[DONE]") {
        try {
          const event = JSON.parse(data);
          if (event.usage) usage = event.usage;
          else if (event.response?.usage) usage = event.response.usage;
        } catch {
          // A final incomplete SSE line does not change the client stream.
        }
      }
    }
  } catch {
    // A disconnected or malformed stream is charged at the reserved ceiling below.
  }
  const actual = usage ? usageCost(rate, usage) : { input: 0, output: 0, cached: 0, cost: reservation };
  await finalizeReservation(env, key.id, reservation, actual, key.model, requestId, statusCode, endpoint);
}

async function releaseReservation(env, keyId, reservation) {
  const result = await databaseRpc(env, "release_gateway_budget", {
    p_key_id: keyId,
    p_reservation_usd: reservation.toFixed(10),
  });
  return result.ok;
}

async function finalizeReservation(env, keyId, reservation, usage, model, requestId, statusCode, endpoint = "/v1/chat/completions") {
  const result = await databaseRpc(env, "finalize_gateway_usage", {
    p_key_id: keyId,
    p_reservation_usd: reservation.toFixed(10),
    p_actual_cost_usd: Math.max(0, usage.cost).toFixed(10),
    p_model: model,
    p_endpoint: endpoint,
    p_input_tokens: usage.input,
    p_output_tokens: usage.output,
    p_cached_input_tokens: usage.cached,
    p_status_code: statusCode,
    p_upstream_request_id: requestId,
  });
  return result.ok;
}

async function listKeys(env) {
  const params = new URLSearchParams({ select: KEY_COLUMNS, order: "created_at.desc" });
  const result = await databaseFetch(env, `gateway_keys?${params}`);
  if (!result.ok) return json({ error: "Could not load API keys." }, 503);
  return json(await result.json());
}

async function createKey(request, env) {
  const body = await readJson(request, 20_000);
  if (body.error) return body.error;
  const name = String(body.value.name || "").trim();
  const budget = body.value.budget_usd === null ? null : Number(body.value.budget_usd);
  const budgetPeriod = String(body.value.budget_period || "monthly");
  const expiresOn = normalizeExpiry(body.value.expires_on);
  const models = normalizeModels(body.value.allowed_models);
  if (name.length < 1 || name.length > 80) return json({ error: "Name must be 1 to 80 characters." }, 400);
  if (budget !== null && (!Number.isFinite(budget) || budget < 0.01 || budget > 1_000_000)) return json({ error: "Budget must be between $0.01 and $1,000,000, or choose unlimited." }, 400);
  if (!isBudgetPeriod(budgetPeriod)) return json({ error: "Choose a daily, weekly, or monthly budget period." }, 400);
  if (body.value.expires_on && !expiresOn) return json({ error: "Expiry date must be a valid date in YYYY-MM-DD format." }, 400);
  if (models.length === 0) return json({ error: "Select at least one model." }, 400);
  if (!(await modelsArePriced(env, models))) return json({ error: "One or more selected models do not have configured prices." }, 400);

  const secret = await newGatewayKey();
  const row = {
    name,
    key_prefix: secret.slice(0, KEY_PREFIX_LENGTH),
    key_hash: await sha256(secret),
    status: "active",
    budget_usd: budget === null ? null : budget.toFixed(10),
    budget_period: budgetPeriod,
    expires_on: expiresOn,
    allowed_models: models,
  };
  const params = new URLSearchParams({ select: KEY_COLUMNS });
  const result = await databaseFetch(env, `gateway_keys?${params}`, {
    method: "POST",
    headers: { Prefer: "return=representation" },
    body: JSON.stringify(row),
  });
  if (!result.ok) return json({ error: "Could not create the API key." }, 503);
  const created = (await result.json())[0];
  return json({ key: created, secret }, 201);
}

async function updateKey(request, env, id) {
  const body = await readJson(request, 20_000);
  if (body.error) return body.error;
  const currentResult = await databaseFetch(env, `gateway_keys?select=${KEY_COLUMNS}&id=eq.${encodeURIComponent(id)}&limit=1`);
  if (!currentResult.ok) return json({ error: "Could not load the API key." }, 503);
  const current = (await currentResult.json())[0];
  if (!current) return json({ error: "API key not found." }, 404);

  const patch = {};
  if (body.value.name !== undefined) {
    const name = String(body.value.name).trim();
    if (name.length < 1 || name.length > 80) return json({ error: "Name must be 1 to 80 characters." }, 400);
    patch.name = name;
  }
  if (body.value.budget_usd !== undefined) {
    const budget = body.value.budget_usd === null ? null : Number(body.value.budget_usd);
    const periodChanged = body.value.budget_period !== undefined && body.value.budget_period !== current.budget_period;
    const currentStart = periodStartISO(current.budget_period, new Date(), appTimeZone(env));
    const currentPeriodIsFresh = sameInstant(current.budget_period_started_at, currentStart);
    const minimum = periodChanged
      ? Number(current.reserved_usd || 0)
      : currentPeriodIsFresh
        ? Number(current.period_spent_usd || 0) + Number(current.period_reserved_usd || 0)
        : 0;
    if (budget !== null && (!Number.isFinite(budget) || budget < 0.01 || budget > 1_000_000 || budget < minimum)) {
      return json({ error: `Budget must be unlimited or at least current period usage and reservations ($${minimum.toFixed(4)}).` }, 400);
    }
    patch.budget_usd = budget === null ? null : budget.toFixed(10);
  }
  if (body.value.budget_period !== undefined) {
    const period = String(body.value.budget_period);
    if (!isBudgetPeriod(period)) return json({ error: "Choose a daily, weekly, or monthly budget period." }, 400);
    if (period !== current.budget_period) {
      const effectiveBudget = patch.budget_usd === undefined ? current.budget_usd : patch.budget_usd;
      const activeReservations = Number(current.reserved_usd || 0);
      if (effectiveBudget !== null && Number(effectiveBudget) < activeReservations) {
        return json({ error: `Budget must be unlimited or at least current reservations ($${activeReservations.toFixed(4)}).` }, 400);
      }
      patch.budget_period = period;
      patch.period_spent_usd = 0;
      patch.period_reserved_usd = Number(current.reserved_usd || 0);
      patch.budget_period_started_at = periodStartISO(period, new Date(), appTimeZone(env));
    }
  }
  if (body.value.expires_on !== undefined) {
    const expiresOn = normalizeExpiry(body.value.expires_on);
    if (body.value.expires_on && !expiresOn) return json({ error: "Expiry date must be a valid date in YYYY-MM-DD format." }, 400);
    patch.expires_on = expiresOn;
  }
  if (body.value.allowed_models !== undefined) {
    const models = normalizeModels(body.value.allowed_models);
    if (models.length === 0) return json({ error: "Keep at least one model enabled." }, 400);
    if (!(await modelsArePriced(env, models))) return json({ error: "One or more selected models do not have configured prices." }, 400);
    patch.allowed_models = models;
  }
  if (body.value.status !== undefined) {
    const status = String(body.value.status);
    if (!["active", "paused", "archived"].includes(status)) return json({ error: "Invalid API key status." }, 400);
    if (current.status === "archived" && status !== "archived") return json({ error: "Archived keys cannot be reactivated." }, 409);
    patch.status = status;
  }
  if (Object.keys(patch).length === 0) return json({ error: "No changes supplied." }, 400);
  patch.updated_at = new Date().toISOString();

  const result = await databaseFetch(env, `gateway_keys?id=eq.${encodeURIComponent(id)}&select=${KEY_COLUMNS}`, {
    method: "PATCH",
    headers: { Prefer: "return=representation" },
    body: JSON.stringify(patch),
  });
  if (!result.ok) return json({ error: "Could not update the API key." }, 503);
  return json((await result.json())[0] || null);
}

async function overview(env) {
  const now = new Date();
  const since = new Date(now.getTime() - 30 * DAY_MS).toISOString();
  const keyParams = new URLSearchParams({ select: KEY_COLUMNS, order: "created_at.desc" });
  const eventParams = new URLSearchParams({
    select: "id,key_id,model,input_tokens,output_tokens,cached_input_tokens,cost_usd,created_at",
    created_at: `gte.${since}`,
    order: "created_at.desc",
    limit: "1000",
  });
  const [keysResponse, eventsResponse, dailyRows] = await Promise.all([
    databaseFetch(env, `gateway_keys?${keyParams}`),
    databaseFetch(env, `gateway_usage_events?${eventParams}`),
    getUsageDailyTotals(env, {
      p_start_at: since,
      p_end_at: now.toISOString(),
      p_timezone: appTimeZone(env),
      p_key_id: null,
      p_model: null,
    }),
  ]);
  if (!keysResponse.ok || !eventsResponse.ok || !dailyRows) return json({ error: "Could not load usage data." }, 503);
  const keys = await keysResponse.json();
  const events = await eventsResponse.json();
  const totals = summarizeDailyUsage(dailyRows);
  return json({
    keys,
    events,
    daily: totals.daily,
    summary: {
      total_keys: keys.length,
      active_keys: keys.filter((key) => key.status === "active").length,
      total_spent_usd: keys.reduce((sum, key) => sum + Number(key.spent_usd), 0),
      total_budget_usd: keys.reduce((sum, key) => sum + Number(key.budget_usd), 0),
      requests: totals.requests,
      requests_30d: totals.requests,
      cost_usd: totals.cost_usd,
      input_tokens: totals.input_tokens,
      output_tokens: totals.output_tokens,
      tokens: totals.tokens,
      tokens_30d: totals.tokens,
    },
    event_limit: 1000,
    pricing_source: "https://developers.openai.com/api/docs/pricing",
  });
}

async function usage(env, url) {
  const timeZone = appTimeZone(env);
  const today = dateInTimeZone(new Date(), timeZone);
  const endDate = normalizeExpiry(url.searchParams.get("to")) || today;
  const startDate = normalizeExpiry(url.searchParams.get("from")) || addCalendarDays(endDate, -29);
  if (!startDate || !endDate || startDate > endDate) {
    return json({ error: "Choose a valid date range with the start on or before the end." }, 400);
  }

  const keyId = url.searchParams.get("key_id") || "";
  if (keyId && !/^[0-9a-f-]{36}$/i.test(keyId)) return json({ error: "Choose a valid API key filter." }, 400);
  const model = String(url.searchParams.get("model") || "").trim();
  if (model.length > 120) return json({ error: "Model filter is too long." }, 400);

  const afterEndDate = addCalendarDays(endDate, 1);
  const startAt = dateAtMidnight(startDate, timeZone);
  const endAt = dateAtMidnight(afterEndDate, timeZone);
  const params = new URLSearchParams({
    select: "id,key_id,model,input_tokens,output_tokens,cached_input_tokens,cost_usd,created_at",
    and: `(created_at.gte.${startAt},created_at.lt.${endAt})`,
    order: "created_at.desc",
    limit: "1000",
  });
  if (keyId) params.set("key_id", `eq.${keyId}`);
  if (model) params.set("model", `eq.${model}`);

  const [result, dailyRows] = await Promise.all([
    databaseFetch(env, `gateway_usage_events?${params}`),
    getUsageDailyTotals(env, {
      p_start_at: startAt,
      p_end_at: endAt,
      p_timezone: timeZone,
      p_key_id: keyId || null,
      p_model: model || null,
    }),
  ]);
  if (!result.ok || !dailyRows) return json({ error: "Could not load usage for these filters." }, 503);
  const events = await result.json();
  const totals = summarizeDailyUsage(dailyRows);

  return json({
    events,
    daily: totals.daily,
    summary: {
      requests: totals.requests,
      cost_usd: totals.cost_usd,
      input_tokens: totals.input_tokens,
      output_tokens: totals.output_tokens,
      tokens: totals.tokens,
      from: startDate,
      to: endDate,
    },
    event_limit: 1000,
  });
}

async function getUsageDailyTotals(env, args) {
  const response = await databaseFetch(env, "rpc/gateway_usage_daily_totals", {
    method: "POST",
    body: JSON.stringify(args),
  });
  if (!response.ok) return null;
  return response.json().catch(() => null);
}

function summarizeDailyUsage(rows) {
  const totals = { daily: [], requests: 0, cost_usd: 0, input_tokens: 0, output_tokens: 0, tokens: 0 };
  for (const row of rows) {
    const requests = Number(row.request_count);
    const input = Number(row.input_tokens);
    const output = Number(row.output_tokens);
    const cost = Number(row.cost_usd);
    totals.daily.push({ day: row.day, requests, cost_usd: cost, tokens: input + output });
    totals.requests += requests;
    totals.cost_usd += cost;
    totals.input_tokens += input;
    totals.output_tokens += output;
  }
  totals.tokens = totals.input_tokens + totals.output_tokens;
  return totals;
}

async function adminModels(env) {
  const [ratesResult, responseResult] = await Promise.allSettled([
    getRates(env),
    fetch("https://api.openai.com/v1/models", {
      headers: { Authorization: `Bearer ${env.OPENAI_API_KEY}` },
      signal: AbortSignal.timeout(15_000),
    }).catch(() => null),
  ]);
  if (ratesResult.status === "rejected") {
    return json({ error: "Could not load model pricing from Supabase. Check database access and retry." }, 503);
  }
  const rates = ratesResult.value;
  const response = responseResult.status === "fulfilled" ? responseResult.value : null;
  if (!response?.ok) {
    const error = response?.status === 401
      ? "OpenAI rejected the configured API key (401). Check that it is valid and active."
      : response?.status === 403
        ? "OpenAI denied access to the model list (403). Check the key’s project permissions."
        : response?.status === 429
          ? "OpenAI rate-limited the model-list request (429). Wait and retry."
          : response
            ? `OpenAI could not return models (HTTP ${response.status}). Retry or check the key’s access.`
            : "Could not reach OpenAI to load models. Check network access and retry.";
    return json({ error }, 502);
  }
  const modelData = await response.json().catch(() => ({}));
  const ratesByModel = new Map(rates.map((rate) => [rate.model, rate]));
  const modelIds = Array.isArray(modelData.data) ? modelData.data.map((model) => model.id).filter(Boolean) : [];
  const models = [...new Set(modelIds)]
    .sort((a, b) => a.localeCompare(b))
    .map((model) => ({ model, ...(ratesByModel.get(model) || {}), priced: ratesByModel.has(model) }));
  return json({
    models,
    pricing_source: rates[0]?.source_url || "https://developers.openai.com/api/docs/pricing",
  });
}

function isBudgetPeriod(period) {
  return ["daily", "weekly", "monthly"].includes(period);
}

function normalizeExpiry(value) {
  if (value === null || value === undefined || value === "") return null;
  const date = String(value);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
  const parsed = new Date(`${date}T00:00:00.000Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === date ? date : null;
}

function appTimeZone(env) {
  return env.APP_TIMEZONE || "Asia/Dhaka";
}

function dateInTimeZone(date, timeZone) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(date);
  const values = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  return `${values.year}-${values.month}-${values.day}`;
}

function addCalendarDays(isoDate, days) {
  const [year, month, day] = isoDate.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, day + days)).toISOString().slice(0, 10);
}

function dateAtMidnight(isoDate, timeZone) {
  const [year, month, day] = isoDate.split("-").map(Number);
  return zonedMidnightISO(year, month - 1, day, timeZone);
}

function periodStartISO(period, now, timeZone) {
  const [year, month, day] = dateInTimeZone(now, timeZone).split("-").map(Number);
  let monthIndex = month - 1;
  let startDay = day;
  if (period === "weekly") {
    const mondayOffset = (new Date(Date.UTC(year, monthIndex, day)).getUTCDay() + 6) % 7;
    startDay -= mondayOffset;
  } else if (period === "monthly") {
    startDay = 1;
  }
  return zonedMidnightISO(year, monthIndex, startDay, timeZone);
}

function sameInstant(left, right) {
  const leftMs = Date.parse(left);
  const rightMs = Date.parse(right);
  return Number.isFinite(leftMs) && Number.isFinite(rightMs) && leftMs === rightMs;
}

function zonedMidnightISO(year, monthIndex, day, timeZone) {
  const target = Date.UTC(year, monthIndex, day);
  let instant = target;
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const parts = Object.fromEntries(formatter.formatToParts(new Date(instant)).map(({ type, value }) => [type, value]));
    const represented = Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day), Number(parts.hour), Number(parts.minute), Number(parts.second));
    instant += target - represented;
  }
  return new Date(instant).toISOString();
}

async function modelsArePriced(env, models) {
  const rates = await getRates(env);
  const known = new Set(rates.map((rate) => rate.model));
  return models.every((model) => known.has(model));
}

function normalizeModels(models) {
  if (!Array.isArray(models)) return [];
  return [...new Set(models.map((model) => String(model).trim()).filter((model) => model && model.length <= 120))];
}

async function getRates(env) {
  const params = new URLSearchParams({
    select: "model,input_usd_per_million,output_usd_per_million,cached_input_usd_per_million,source_url,updated_at",
    order: "model.asc",
  });
  const response = await databaseFetch(env, `gateway_model_rates?${params}`);
  if (!response.ok) throw new Error("model rates unavailable");
  return response.json();
}

async function getRate(env, model) {
  const params = new URLSearchParams({
    select: "model,input_usd_per_million,output_usd_per_million,cached_input_usd_per_million,source_url,updated_at",
    model: `eq.${model}`,
    limit: "1",
  });
  const response = await databaseFetch(env, `gateway_model_rates?${params}`);
  if (!response.ok) return null;
  return (await response.json())[0] || null;
}

async function databaseFetch(env, path, init = {}) {
  try {
    return await fetch(`${env.SUPABASE_URL.replace(/\/$/, "")}/rest/v1/${path}`, {
      ...init,
      headers: {
        apikey: env.SUPABASE_SECRET_KEY,
        "Content-Type": "application/json",
        ...init.headers,
      },
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    return new Response(null, { status: 503 });
  }
}

async function databaseRpc(env, name, args) {
  const response = await databaseFetch(env, `rpc/${name}`, { method: "POST", body: JSON.stringify(args) });
  if (!response.ok) return { ok: false };
  if (name === "reserve_gateway_budget") return { ok: true, value: await response.json().catch(() => false) };
  return { ok: true };
}

async function readJson(request, maxBytes) {
  const result = await readBodyCapped(request, maxBytes);
  if (result.error) return { error: json({ error: result.error }, result.status) };
  try {
    const value = JSON.parse(result.text);
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error();
    return { value };
  } catch {
    return { error: json({ error: "Request body must be a JSON object." }, 400) };
  }
}

async function readBodyCapped(request, maxBytes) {
  const declared = Number(request.headers.get("content-length") || 0);
  if (declared > maxBytes) return { error: "Request body is too large.", status: 413 };
  if (!request.body) return { text: "" };
  const reader = request.body.getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel();
      return { error: "Request body is too large.", status: 413 };
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { text: new TextDecoder().decode(bytes) };
}

async function newGatewayKey() {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return `cfsk_${btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "")}`;
}

async function sha256(value) {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(bytes)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function constantTimeEqual(left, right) {
  if (typeof left !== "string" || left.length !== right.length) return false;
  let difference = 0;
  for (let i = 0; i < left.length; i += 1) difference |= left.charCodeAt(i) ^ right.charCodeAt(i);
  return difference === 0;
}

function bearerToken(request) {
  const match = request.headers.get("Authorization")?.match(/^Bearer\s+(.+)$/i);
  return match?.[1]?.trim() || "";
}

function copyUpstream(response, body = response.body) {
  const headers = new Headers();
  for (const name of ["content-type", "cache-control", "x-request-id", "openai-processing-ms"]) {
    const value = response.headers.get(name);
    if (value) headers.set(name, value);
  }
  headers.set("Cache-Control", "no-store");
  return new Response(body, { status: response.status, statusText: response.statusText, headers });
}

function openAIError(message, status, code) {
  return json({ error: { message, type: status === 401 ? "authentication_error" : "invalid_request_error", code } }, status);
}

function noStoreHeaders() {
  return { "Cache-Control": "no-store" };
}

function json(value, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...noStoreHeaders(), ...extraHeaders },
  });
}
