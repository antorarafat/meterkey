create table if not exists public.gateway_keys (
  id uuid primary key default gen_random_uuid(),
  name text not null check (length(trim(name)) between 1 and 80),
  key_prefix text not null,
  key_hash text not null unique,
  status text not null default 'active'
    check (status in ('active', 'paused', 'archived')),
  budget_usd numeric(18, 10) not null check (budget_usd > 0),
  spent_usd numeric(18, 10) not null default 0 check (spent_usd >= 0),
  reserved_usd numeric(18, 10) not null default 0 check (reserved_usd >= 0),
  allowed_models text[] not null check (cardinality(allowed_models) > 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  last_used_at timestamptz
);

create index if not exists gateway_keys_status_created_idx
  on public.gateway_keys (status, created_at desc);

create table if not exists public.gateway_model_rates (
  model text primary key,
  input_usd_per_million numeric(16, 8) not null check (input_usd_per_million >= 0),
  output_usd_per_million numeric(16, 8) not null check (output_usd_per_million >= 0),
  cached_input_usd_per_million numeric(16, 8) not null check (cached_input_usd_per_million >= 0),
  source_url text not null,
  updated_at timestamptz not null default now()
);

create table if not exists public.gateway_usage_events (
  id uuid primary key default gen_random_uuid(),
  key_id uuid not null references public.gateway_keys (id) on delete restrict,
  model text not null,
  endpoint text not null check (endpoint = '/v1/chat/completions'),
  input_tokens integer not null default 0 check (input_tokens >= 0),
  output_tokens integer not null default 0 check (output_tokens >= 0),
  cached_input_tokens integer not null default 0 check (
    cached_input_tokens >= 0 and cached_input_tokens <= input_tokens
  ),
  cost_usd numeric(18, 10) not null default 0 check (cost_usd >= 0),
  status_code integer not null check (status_code between 200 and 299),
  upstream_request_id text,
  created_at timestamptz not null default now()
);

create index if not exists gateway_usage_events_key_created_idx
  on public.gateway_usage_events (key_id, created_at desc);
create index if not exists gateway_usage_events_created_idx
  on public.gateway_usage_events (created_at desc);

alter table public.gateway_keys enable row level security;
alter table public.gateway_model_rates enable row level security;
alter table public.gateway_usage_events enable row level security;

revoke all on public.gateway_keys, public.gateway_model_rates, public.gateway_usage_events
  from public, anon, authenticated;
grant select, insert, update, delete on public.gateway_keys to service_role;
grant select, insert, update, delete on public.gateway_model_rates to service_role;
grant select, insert, update, delete on public.gateway_usage_events to service_role;

create or replace function public.reserve_gateway_budget(
  p_key_id uuid,
  p_reservation_usd numeric
)
returns boolean
language plpgsql
security invoker
set search_path = pg_catalog, public
as $$
declare
  v_reserved_id uuid;
begin
  if p_reservation_usd is null or p_reservation_usd < 0 then
    return false;
  end if;

  update public.gateway_keys
  set reserved_usd = reserved_usd + p_reservation_usd,
      last_used_at = statement_timestamp(),
      updated_at = statement_timestamp()
  where id = p_key_id
    and status = 'active'
    and spent_usd + reserved_usd + p_reservation_usd <= budget_usd
  returning id into v_reserved_id;

  return v_reserved_id is not null;
end;
$$;

create or replace function public.release_gateway_budget(
  p_key_id uuid,
  p_reservation_usd numeric
)
returns void
language sql
security invoker
set search_path = pg_catalog, public
as $$
  update public.gateway_keys
  set reserved_usd = greatest(0, reserved_usd - greatest(0, p_reservation_usd)),
      updated_at = statement_timestamp()
  where id = p_key_id;
$$;

create or replace function public.finalize_gateway_usage(
  p_key_id uuid,
  p_reservation_usd numeric,
  p_actual_cost_usd numeric,
  p_model text,
  p_endpoint text,
  p_input_tokens integer,
  p_output_tokens integer,
  p_cached_input_tokens integer,
  p_status_code integer,
  p_upstream_request_id text
)
returns uuid
language plpgsql
security invoker
set search_path = pg_catalog, public
as $$
declare
  v_event_id uuid;
begin
  update public.gateway_keys
  set reserved_usd = greatest(0, reserved_usd - greatest(0, p_reservation_usd)),
      spent_usd = spent_usd + greatest(0, p_actual_cost_usd),
      updated_at = statement_timestamp()
  where id = p_key_id;

  if not found then
    raise exception 'Gateway key not found';
  end if;

  insert into public.gateway_usage_events (
    key_id, model, endpoint, input_tokens, output_tokens,
    cached_input_tokens, cost_usd, status_code, upstream_request_id
  ) values (
    p_key_id, p_model, p_endpoint, greatest(0, p_input_tokens),
    greatest(0, p_output_tokens), greatest(0, p_cached_input_tokens),
    greatest(0, p_actual_cost_usd), p_status_code, p_upstream_request_id
  ) returning id into v_event_id;

  return v_event_id;
end;
$$;

revoke all on function public.reserve_gateway_budget(uuid, numeric) from public, anon, authenticated;
revoke all on function public.release_gateway_budget(uuid, numeric) from public, anon, authenticated;
revoke all on function public.finalize_gateway_usage(uuid, numeric, numeric, text, text, integer, integer, integer, integer, text)
  from public, anon, authenticated;
grant execute on function public.reserve_gateway_budget(uuid, numeric) to service_role;
grant execute on function public.release_gateway_budget(uuid, numeric) to service_role;
grant execute on function public.finalize_gateway_usage(uuid, numeric, numeric, text, text, integer, integer, integer, integer, text)
  to service_role;

insert into public.gateway_model_rates (
  model, input_usd_per_million, output_usd_per_million,
  cached_input_usd_per_million, source_url
) values
  ('gpt-6.2-astra', 8.00, 40.00, 0.40, 'https://developers.openai.com/api/docs/pricing'),
  ('gpt-6.2-sol', 2.00, 10.00, 0.10, 'https://developers.openai.com/api/docs/pricing'),
  ('gpt-6-astra', 10.00, 50.00, 1.00, 'https://developers.openai.com/api/docs/pricing'),
  ('gpt-6.1-sol', 2.00, 10.00, 0.10, 'https://developers.openai.com/api/docs/pricing')
on conflict (model) do nothing;
