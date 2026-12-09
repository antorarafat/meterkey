alter table public.gateway_keys
  alter column budget_usd drop not null,
  add column if not exists budget_period text not null default 'monthly'
    check (budget_period in ('daily', 'weekly', 'monthly')),
  add column if not exists period_spent_usd numeric(18, 10) not null default 0
    check (period_spent_usd >= 0),
  add column if not exists period_reserved_usd numeric(18, 10) not null default 0
    check (period_reserved_usd >= 0),
  add column if not exists budget_period_started_at timestamptz,
  add column if not exists expires_on date;

alter table public.gateway_keys
  drop constraint if exists gateway_keys_budget_guard_check;

create or replace function public.gateway_budget_period_start(p_period text, p_now timestamptz)
returns timestamptz
language sql
immutable
strict
set search_path = pg_catalog
as $$
  select case p_period
    when 'daily' then date_trunc('day', p_now at time zone 'UTC') at time zone 'UTC'
    when 'weekly' then date_trunc('week', p_now at time zone 'UTC') at time zone 'UTC'
    when 'monthly' then date_trunc('month', p_now at time zone 'UTC') at time zone 'UTC'
    else null
  end;
$$;

update public.gateway_keys gk
set budget_period_started_at = public.gateway_budget_period_start(gk.budget_period, statement_timestamp()),
    period_spent_usd = coalesce((
      select sum(usage_event.cost_usd)
      from public.gateway_usage_events usage_event
      where usage_event.key_id = gk.id
        and usage_event.created_at >= public.gateway_budget_period_start(gk.budget_period, statement_timestamp())
    ), 0),
    period_reserved_usd = gk.reserved_usd;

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
  v_key public.gateway_keys%rowtype;
  v_period_start timestamptz;
  v_period_spent numeric(18, 10);
  v_period_reserved numeric(18, 10);
begin
  if p_reservation_usd is null or p_reservation_usd < 0 then
    return false;
  end if;

  select * into v_key
  from public.gateway_keys
  where id = p_key_id
  for update;

  if not found or v_key.status <> 'active' then
    return false;
  end if;
  if v_key.expires_on is not null
     and v_key.expires_on < (statement_timestamp() at time zone 'UTC')::date then
    return false;
  end if;

  v_period_start := public.gateway_budget_period_start(v_key.budget_period, statement_timestamp());
  if v_key.budget_period_started_at is distinct from v_period_start then
    v_period_spent := 0;
    v_period_reserved := 0;
  else
    v_period_spent := v_key.period_spent_usd;
    v_period_reserved := v_key.period_reserved_usd;
  end if;

  if v_key.budget_usd is not null
     and v_period_spent + v_period_reserved + p_reservation_usd > v_key.budget_usd then
    return false;
  end if;

  update public.gateway_keys
  set reserved_usd = reserved_usd + p_reservation_usd,
      period_spent_usd = v_period_spent,
      period_reserved_usd = v_period_reserved + p_reservation_usd,
      budget_period_started_at = v_period_start,
      last_used_at = statement_timestamp(),
      updated_at = statement_timestamp()
  where id = p_key_id;

  return true;
end;
$$;

create or replace function public.release_gateway_budget(
  p_key_id uuid,
  p_reservation_usd numeric
)
returns void
language plpgsql
security invoker
set search_path = pg_catalog, public
as $$
declare
  v_key public.gateway_keys%rowtype;
  v_period_start timestamptz;
begin
  select * into v_key
  from public.gateway_keys
  where id = p_key_id
  for update;

  if not found then
    return;
  end if;

  v_period_start := public.gateway_budget_period_start(v_key.budget_period, statement_timestamp());
  update public.gateway_keys
  set reserved_usd = greatest(0, reserved_usd - greatest(0, p_reservation_usd)),
      period_spent_usd = case
        when v_key.budget_period_started_at is distinct from v_period_start then 0
        else period_spent_usd
      end,
      period_reserved_usd = case
        when v_key.budget_period_started_at is distinct from v_period_start then 0
        else greatest(0, period_reserved_usd - greatest(0, p_reservation_usd))
      end,
      budget_period_started_at = v_period_start,
      updated_at = statement_timestamp()
  where id = p_key_id;
end;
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
  v_key public.gateway_keys%rowtype;
  v_period_start timestamptz;
  v_event_id uuid;
begin
  select * into v_key
  from public.gateway_keys
  where id = p_key_id
  for update;

  if not found then
    raise exception 'Gateway key not found';
  end if;

  v_period_start := public.gateway_budget_period_start(v_key.budget_period, statement_timestamp());
  update public.gateway_keys
  set reserved_usd = greatest(0, reserved_usd - greatest(0, p_reservation_usd)),
      spent_usd = spent_usd + greatest(0, p_actual_cost_usd),
      period_spent_usd = (case
        when v_key.budget_period_started_at is distinct from v_period_start then 0
        else period_spent_usd
      end) + greatest(0, p_actual_cost_usd),
      period_reserved_usd = case
        when v_key.budget_period_started_at is distinct from v_period_start then 0
        else greatest(0, period_reserved_usd - greatest(0, p_reservation_usd))
      end,
      budget_period_started_at = v_period_start,
      updated_at = statement_timestamp()
  where id = p_key_id;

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

revoke all on function public.gateway_budget_period_start(text, timestamptz) from public, anon, authenticated;
revoke all on function public.reserve_gateway_budget(uuid, numeric) from public, anon, authenticated;
revoke all on function public.release_gateway_budget(uuid, numeric) from public, anon, authenticated;
revoke all on function public.finalize_gateway_usage(uuid, numeric, numeric, text, text, integer, integer, integer, integer, text)
  from public, anon, authenticated;
grant execute on function public.gateway_budget_period_start(text, timestamptz) to service_role;
grant execute on function public.reserve_gateway_budget(uuid, numeric) to service_role;
grant execute on function public.release_gateway_budget(uuid, numeric) to service_role;
grant execute on function public.finalize_gateway_usage(uuid, numeric, numeric, text, text, integer, integer, integer, integer, text)
  to service_role;

insert into public.gateway_model_rates (
  model, input_usd_per_million, output_usd_per_million,
  cached_input_usd_per_million, source_url
) values
  ('gpt-5.4-mini', 0.75, 4.50, 0.075, 'https://developers.openai.com/api/docs/pricing'),
  ('gpt-5.4-nano', 0.20, 1.25, 0.02, 'https://developers.openai.com/api/docs/pricing'),
  ('gpt-6-luna', 0.10, 0.50, 0.01, 'https://developers.openai.com/api/docs/pricing')
on conflict (model) do update set
  input_usd_per_million = excluded.input_usd_per_million,
  output_usd_per_million = excluded.output_usd_per_million,
  cached_input_usd_per_million = excluded.cached_input_usd_per_million,
  source_url = excluded.source_url,
  updated_at = statement_timestamp();
