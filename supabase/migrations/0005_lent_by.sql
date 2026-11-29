-- =====================================================================
-- 0005_lent_by
-- Records which club member handed a component out ("Given by").
--
--   * New nullable column, so every existing loan is kept unchanged
--     (older loans simply show "Not recorded").
--   * issue_component() gains an optional p_lent_by argument. The old
--     6-argument version is replaced, not overloaded, so calls without
--     p_lent_by (an old browser tab) still work and are never ambiguous.
-- =====================================================================
begin;

alter table public.issues
  add column lent_by text
  check (lent_by is null or (lent_by = btrim(lent_by) and char_length(lent_by) between 1 and 120));

drop function public.issue_component(bigint, integer, text, text, date, uuid);

create function public.issue_component(
  p_component_id bigint, p_units integer, p_borrower_name text, p_roll_number text,
  p_issued_on date, p_request_id uuid default null, p_lent_by text default null)
returns bigint
language plpgsql security definer set search_path = '' as $$
declare
  v_id     bigint;
  v_name   text := regexp_replace(btrim(coalesce(p_borrower_name, '')), '\s+', ' ', 'g');
  v_roll   text := upper(regexp_replace(coalesce(p_roll_number, ''), '\s+', '', 'g'));
  v_lender text := nullif(regexp_replace(btrim(coalesce(p_lent_by, '')), '\s+', ' ', 'g'), '');
begin
  if not public.is_staff() then raise exception 'Not authorised.' using errcode = '42501'; end if;
  if p_component_id is null then raise exception 'Choose a component.' using errcode = 'P0001'; end if;
  if p_units is null or p_units < 1 then raise exception 'Units must be at least 1.' using errcode = 'P0001'; end if;
  if v_name = '' then raise exception 'Borrower''s full name is required.' using errcode = 'P0001'; end if;
  if v_roll = '' then raise exception 'Roll number is required.' using errcode = 'P0001'; end if;
  if p_issued_on is null then raise exception 'Issue date is required.' using errcode = 'P0001'; end if;
  if char_length(v_lender) > 120 then raise exception '"Given by" must be 120 characters or less.' using errcode = 'P0001'; end if;

  -- Serialise writes for this component before touching the issues table.
  perform 1 from public.components where id = p_component_id for no key update;
  if not found then raise exception 'That component no longer exists.' using errcode = 'P0001'; end if;

  if p_request_id is not null then
    select id into v_id from public.issues where client_request_id = p_request_id;
    if found then return v_id; end if;
  end if;

  insert into public.issues (component_id, units, borrower_name, roll_number, issued_on, client_request_id, lent_by)
  values (p_component_id, p_units, v_name, v_roll, p_issued_on, p_request_id, v_lender)
  returning id into v_id;
  return v_id;
end $$;

revoke execute on function public.issue_component(bigint, integer, text, text, date, uuid, text) from public, anon;
grant execute on function public.issue_component(bigint, integer, text, text, date, uuid, text) to authenticated;

notify pgrst, 'reload schema';

insert into public.app_migrations (version) values ('0005_lent_by');
commit;
