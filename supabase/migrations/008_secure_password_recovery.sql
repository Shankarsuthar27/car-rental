-- Apply after 007. Existing password hashes remain usable; pending recovery attempts
-- from the old, partly in-memory protocol must be restarted.
begin;

alter table public.system_auth_credentials add column account_email text;
create index system_auth_account_email_idx on public.system_auth_credentials(account_email);
create index reset_email_created_idx on public.password_resets(email, created_at desc);
update public.password_resets set expires_at = now(), reset_token_hash = null,
  reset_token_expires_at = null where verified_at is not null or expires_at > now();

-- Older installations stored the employee's login identifiers as separate rows.
-- Do not attach another account's email address as a short-name alias.
do $$
declare
  employee record;
  meta jsonb;
  address text;
begin
  for employee in select employee_code, emergency_contact from public.employees loop
    begin
      meta := employee.emergency_contact::jsonb;
    exception when invalid_text_representation then continue;
    end;
    address := lower(trim(meta->>'email'));
    if address is null or position('@' in address) < 2 then continue; end if;
    update public.system_auth_credentials set account_email = address
      where email = address or (position('@' in email) = 0 and email in
        (lower(meta->>'username'), lower(meta->>'short_username'), lower(employee.employee_code)));
  end loop;
end $$;

-- Store attempts for all addresses so cooldown responses do not disclose membership.
create function public.begin_password_reset(p_email text, p_otp_hash text, p_minutes int,
  p_owner text, p_recovery text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  is_owner boolean := p_email in (p_owner, p_recovery);
  addresses text[] := case when is_owner then array[p_owner,p_recovery] else array[p_email] end;
  last_at timestamptz;
  first_at timestamptz;
  requests int;
  cooldown int;
  auth_id uuid;
  eligible boolean;
  request_id uuid;
begin
  perform pg_advisory_xact_lock(hashtextextended(addresses[1], 0));
  select min(created_at), max(created_at), count(*) into first_at, last_at, requests
    from public.password_resets where email = any(addresses) and created_at > now() - interval '10 minutes';
  cooldown := greatest(0, ceil(extract(epoch from last_at + interval '45 seconds' - now()))::int);
  if requests >= 4 then
    cooldown := greatest(cooldown, ceil(extract(epoch from first_at + interval '10 minutes' - now()))::int);
  end if;
  if cooldown > 0 then return jsonb_build_object('cooldown', cooldown); end if;

  select id into auth_id from auth.users where lower(email) = p_email and deleted_at is null;
  eligible := is_owner or auth_id is not null or exists (
    select 1 from public.system_auth_credentials where email = p_email and (account_email is null or account_email = p_email)
  );
  delete from public.password_resets where email = any(addresses) and created_at <= now() - interval '10 minutes';
  update public.password_resets set expires_at = now(), reset_token_hash = null,
    reset_token_expires_at = null where email = any(addresses);
  insert into public.password_resets(email, user_id, otp_hash, expires_at)
    values (p_email, auth_id, p_otp_hash, case when eligible then now() + make_interval(mins => p_minutes) else now() end)
    returning id into request_id;
  return jsonb_build_object('cooldown', 0, 'send', eligible, 'id', request_id);
end $$;

-- Serialize attempts and issue at most one token per code.
create function public.verify_password_reset_code(p_email text, p_otp_hash text,
  p_token_hash text, p_minutes int) returns integer
language plpgsql security invoker set search_path = '' as $$
declare
  r public.password_resets%rowtype;
begin
  select * into r from public.password_resets where email = p_email
    order by created_at desc limit 1 for update;
  if not found or r.expires_at <= clock_timestamp() or r.verified_at is not null or r.attempts >= 5 then return 0; end if;
  if r.otp_hash <> p_otp_hash then
    update public.password_resets set attempts = attempts + 1 where id = r.id;
    return 4 - r.attempts;
  end if;
  update public.password_resets set verified_at = now(), reset_token_hash = p_token_hash,
    reset_token_expires_at = now() + make_interval(mins => p_minutes) where id = r.id;
  return 5;
end $$;

-- One transaction: consume the verified token and rotate the bcrypt verifier
-- for the same account in both stores. No plaintext password enters this RPC.
create function public.finish_password_reset(p_token_hash text, p_password_hash text,
  p_owner text, p_recovery text) returns boolean
language plpgsql security definer set search_path = '' as $$
declare
  r public.password_resets%rowtype;
  addresses text[];
  is_owner boolean;
  updated_local int;
begin
  select * into r from public.password_resets where reset_token_hash = p_token_hash for update;
  if not found or r.verified_at is null or r.reset_token_expires_at is null
    or r.reset_token_expires_at <= clock_timestamp() then return false; end if;
  is_owner := r.email in (p_owner, p_recovery);
  addresses := case when is_owner then array[p_owner,p_recovery] else array[r.email] end;

  if r.user_id is not null and not exists (
    select 1 from auth.users where id = r.user_id and lower(email) = r.email and deleted_at is null for update
  ) then return false; end if;

  if is_owner then
    insert into public.system_auth_credentials(email, account_email, password_hash, updated_at)
      values (p_owner, p_owner, p_password_hash, now())
      on conflict (email) do update set account_email = excluded.account_email,
        password_hash = excluded.password_hash, updated_at = excluded.updated_at;
  end if;
  update public.system_auth_credentials set password_hash = p_password_hash, updated_at = now()
    where email = any(addresses) or (account_email = any(addresses)
      and email not in (p_owner, p_recovery, 'jalorecarrentel'));
  get diagnostics updated_local = row_count;
  if not is_owner and r.user_id is null and updated_local = 0 then return false; end if;

  -- Auth-only accounts stay Auth-only: do not create a local staff credential.
  update auth.users set encrypted_password = p_password_hash, updated_at = now()
    where deleted_at is null and (id = r.user_id or (is_owner and lower(email) = any(addresses)));
  update public.password_resets set reset_token_hash = null, reset_token_expires_at = null where id = r.id;
  return true;
end $$;

revoke all on function public.begin_password_reset(text,text,int,text,text),
  public.verify_password_reset_code(text,text,text,int),
  public.finish_password_reset(text,text,text,text) from public, anon, authenticated;
grant execute on function public.begin_password_reset(text,text,int,text,text),
  public.verify_password_reset_code(text,text,text,int),
  public.finish_password_reset(text,text,text,text) to service_role;
commit;
