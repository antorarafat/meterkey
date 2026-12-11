create or replace function public.gateway_usage_daily_totals(
  p_start_at timestamptz,
  p_end_at timestamptz,
  p_timezone text,
  p_key_id uuid default null,
  p_model text default null
)
returns table (
  day date,
  request_count bigint,
  input_tokens bigint,
  output_tokens bigint,
  cost_usd numeric
)
language sql
stable
security invoker
set search_path = pg_catalog, public
as $$
  select
    (usage_event.created_at at time zone p_timezone)::date as day,
    count(*) as request_count,
    coalesce(sum(usage_event.input_tokens), 0) as input_tokens,
    coalesce(sum(usage_event.output_tokens), 0) as output_tokens,
    coalesce(sum(usage_event.cost_usd), 0) as cost_usd
  from public.gateway_usage_events as usage_event
  where usage_event.created_at >= p_start_at
    and usage_event.created_at < p_end_at
    and (p_key_id is null or usage_event.key_id = p_key_id)
    and (p_model is null or usage_event.model = p_model)
  group by 1
  order by 1;
$$;

revoke all on function public.gateway_usage_daily_totals(timestamptz, timestamptz, text, uuid, text)
  from public, anon, authenticated;
grant execute on function public.gateway_usage_daily_totals(timestamptz, timestamptz, text, uuid, text)
  to service_role;
