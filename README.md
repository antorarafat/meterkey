# Meterkey

Meterkey is a Cloudflare Worker gateway for OpenAI Chat Completions and remote MCP clients. It issues scoped client keys, enforces recurring budgets and expiry dates, and records token usage and estimated cost in Supabase. The dashboard is served by the same Worker.

## Configure local development

1. Add your values to `.dev.vars` (it is ignored by Git):
   - `OPENAI_API_KEY`: an OpenAI API key you are authorized to use for this gateway
   - `SUPABASE_URL`: your Supabase project URL
   - `SUPABASE_PUBLISHABLE_KEY`: used by the Worker to validate Supabase Auth sessions
   - `SUPABASE_SECRET_KEY`: server-side database access; never put this in browser code
   - `ADMIN_EMAIL`: the one Supabase Auth email allowed to manage the dashboard
2. Create the Supabase Auth user for `ADMIN_EMAIL` in the Supabase dashboard and make sure password sign-in is enabled.
3. Install dependencies and start the Worker:

   ```sh
   npm install
   npm run dev
   ```

The database migrations are in `supabase/migrations/` and are applied to the connected Supabase project. Set `APP_TIMEZONE=Asia/Dhaka` in `.dev.vars`; Dhaka time controls displayed calendar dates, expiry, and daily, Monday-start weekly, and monthly budget boundaries. Database timestamps remain stored as UTC instants. The tables have RLS enabled and no browser policies; the Worker accesses them using `SUPABASE_SECRET_KEY`.

## Use a generated key

Sign in to the dashboard with the configured Supabase Auth account and create a key. The full `cfsk_...` token is shown at creation; only its SHA-256 hash is stored. A newly created token remains in browser memory until refresh or sign-out so you can copy connection snippets. Existing keys cannot be recovered, so paste the token you saved.

Use the dashboard’s **Connect** dialog to choose an OpenAI-compatible client or an MCP client. It includes setup guides for CLI/SDKs, Python, JavaScript, cURL, OpenCode, Cline, Codex, ChatGPT desktop, and other MCP clients. ChatGPT web is listed with its current requirements: custom MCP connections need a supported workspace and OAuth, which Meterkey does not yet provide.

Meterkey supports Chat Completions and the Responses API. Chat Completions tool and function requests are not enabled; Codex can connect directly through Responses, or through MCP when you want it as a separate tool.

### Use Codex as a direct model provider

Create a Meterkey key that allows the model you want, then set the token in the shell that starts Codex:

```sh
read -s METERKEY_API_KEY
export METERKEY_API_KEY
```

Add this to `~/.codex/config.toml` (replace the model with one allowed by the key):

```toml
model = "gpt-6-luna"
model_provider = "meterkey"

[model_providers.meterkey]
name = "Meterkey"
base_url = "https://meterkey.indiehive.xyz/v1"
env_key = "METERKEY_API_KEY"
wire_api = "responses"
supports_websockets = false
```

Codex sends its model requests to Meterkey’s `/v1/responses` endpoint. Usage is recorded against this key and its budget. Codex’s API provider requires the Responses API; `wire_api = "responses"` is the supported setting in its current configuration reference.

Use the generated key with an OpenAI-compatible client:

```sh
export OPENAI_BASE_URL='https://meterkey.indiehive.xyz/v1'
export OPENAI_API_KEY='cfsk_your_generated_key'
curl "$OPENAI_BASE_URL/chat/completions" \
  -H "Authorization: Bearer $OPENAI_API_KEY" \
  -H 'Content-Type: application/json' \
  -d '{"model":"gpt-6.2-sol","messages":[{"role":"user","content":"Hello"}]}'
```

For SDKs and other compatible environments, set the base URL to the Worker URL ending in `/v1` and set the API key to the generated `cfsk_...` token. Never put the office OpenAI key in the client.

## Connect through MCP

Meterkey exposes a Streamable HTTP MCP endpoint at `https://meterkey.indiehive.xyz/mcp`. It supports the stateless MCP `2026-07-28` discovery flow and the earlier `initialize` handshake. It provides a `chat_completion` tool scoped to the models on that Meterkey key; each tool call uses the same budget and usage accounting as the OpenAI-compatible endpoint.

For Codex, set the generated Meterkey token in your shell and add this to `~/.codex/config.toml`:

```toml
[mcp_servers.meterkey]
url = "https://meterkey.indiehive.xyz/mcp"
bearer_token_env_var = "METERKEY_API_KEY"
```

```sh
export METERKEY_API_KEY='cfsk_your_generated_key'
```

Codex CLI, its IDE extension, and the Codex desktop app use the same MCP config. Other Streamable HTTP MCP clients can connect to the same `/mcp` URL with `Authorization: Bearer <cfsk token>`.

## Deploy to Cloudflare

Set `ADMIN_EMAIL` and `APP_TIMEZONE=Asia/Dhaka` in `.dev.vars` first. The Worker is configured for the custom domain `meterkey.indiehive.xyz`. For the initial deployment, upload the local secrets with the Worker in one command:

```sh
npm run deploy -- --secrets-file .dev.vars
```

Wrangler uploads the values as Worker secrets. For later rotations, use `npx wrangler secret put <NAME>` or update them in the Cloudflare dashboard. Keep the Supabase secret key and OpenAI key in Worker secrets; never add either to frontend code or commit them.

## Scope and accounting

- Supported endpoints: `POST /v1/responses`, `POST /v1/chat/completions`, `GET /v1/models`, `GET /v1/models/{model}`, and `POST /mcp`.
- Requests are text-only. Tool calls, images, audio, other OpenAI APIs, and non-standard service tiers are rejected until their costs are accounted for.
- The Worker caps generated output at 8,192 tokens per request so it can reserve budget before forwarding the request. Chat Completions defaults to 1,024 output tokens when omitted; Responses defaults to 8,192.
- Responses request bodies can be up to 4 MiB. Chat Completions and MCP request bodies remain capped at 1 MiB.
- A key can have a daily, weekly (Dhaka Monday start), or monthly (Dhaka calendar month) budget, or no budget cap. An optional expiry date is enforced using the Dhaka calendar date. Pausing blocks requests immediately; archiving is permanent.
- The Worker reserves an upper-bound estimate before forwarding a request, then records the usage returned by OpenAI. Streaming requests ask OpenAI to include usage in the final stream event.
- The dashboard stores model, token counts, request ID, timestamp, and estimated cost. It does not store prompts or completions.
- Dashboard request, token, and spend totals include all matching usage events; the activity ledger displays only the latest 1,000 matches.
- Prices are seeded from the standard-rate table at [OpenAI API pricing](https://developers.openai.com/api/docs/pricing). Rates can change, and office pricing may differ; dashboard spend is an estimate, not the office billing ledger. Update `gateway_model_rates` when rates change.
- The dashboard lists models returned by OpenAI for the configured key. Models without a Meterkey price are visible but cannot be allowed on a key until their current standard rates are added to Supabase. `GET /v1/models` returns only models allowed for that Meterkey token.

If your OpenAI key exposes a model that is not in the seeded price table, add its current standard rates in Supabase SQL Editor before creating a key:

```sql
insert into public.gateway_model_rates (
  model, input_usd_per_million, output_usd_per_million,
  cached_input_usd_per_million, source_url
) values (
  'model-id', 1.00, 5.00, 0.10, 'https://developers.openai.com/api/docs/pricing'
)
on conflict (model) do update set
  input_usd_per_million = excluded.input_usd_per_million,
  output_usd_per_million = excluded.output_usd_per_million,
  cached_input_usd_per_million = excluded.cached_input_usd_per_million,
  source_url = excluded.source_url,
  updated_at = now();
```
