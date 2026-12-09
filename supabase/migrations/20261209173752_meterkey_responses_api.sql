alter table public.gateway_usage_events
  drop constraint if exists gateway_usage_events_endpoint_check;

alter table public.gateway_usage_events
  add constraint gateway_usage_events_endpoint_check
  check (endpoint in ('/v1/chat/completions', '/v1/responses'));
