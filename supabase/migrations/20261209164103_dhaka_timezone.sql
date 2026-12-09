-- Keep timestamptz values in UTC, but apply budgets and expiry by Dhaka calendar time.
create or replace function public.gateway_budget_period_start(p_period text, p_now timestamptz)
returns timestamptz
language sql
immutable
strict
set search_path = pg_catalog
as $$
  select case p_period
    when 'daily' then date_trunc('day', p_now at time zone 'Asia/Dhaka') at time zone 'Asia/Dhaka'
    when 'weekly' then date_trunc('week', p_now at time zone 'Asia/Dhaka') at time zone 'Asia/Dhaka'
    when 'monthly' then date_trunc('month', p_now at time zone 'Asia/Dhaka') at time zone 'Asia/Dhaka'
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
     and v_key.expires_on < (statement_timestamp() at time zone 'Asia/Dhaka')::date then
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

revoke all on function public.gateway_budget_period_start(text, timestamptz) from public, anon, authenticated;
revoke all on function public.reserve_gateway_budget(uuid, numeric) from public, anon, authenticated;
grant execute on function public.gateway_budget_period_start(text, timestamptz) to service_role;
grant execute on function public.reserve_gateway_budget(uuid, numeric) to service_role;
