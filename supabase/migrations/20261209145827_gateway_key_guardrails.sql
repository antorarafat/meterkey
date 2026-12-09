create index if not exists gateway_keys_prefix_idx
  on public.gateway_keys (key_prefix);

grant usage on schema public to service_role;

do $$
begin
  if not exists (
    select 1
    from pg_constraint
    where conname = 'gateway_keys_budget_guard_check'
      and conrelid = 'public.gateway_keys'::regclass
  ) then
    alter table public.gateway_keys
      add constraint gateway_keys_budget_guard_check
      check (budget_usd >= spent_usd + reserved_usd);
  end if;
end;
$$;
