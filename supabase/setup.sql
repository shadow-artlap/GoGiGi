-- GoGiGi cloud: run this ONCE in Supabase → SQL Editor → New query → Run.
-- Safe to run again (it only creates what is missing / replaces functions).
--
-- What the server stores:
--   teams / members  : who is in which team (a user is in exactly one team)
--   profiles_sync    : profiles, ENCRYPTED on the PC with the team code
--   groups_sync      : groups,   ENCRYPTED the same way
--   sessions_sync    : browser logins (cookies), ENCRYPTED the same way
--   locks            : "profile X is open on <someone>'s PC" (expires itself)
-- The team code itself is never sent: the server only keeps a one-way hash of
-- it, so nobody with database access can read profiles, proxies or logins.


create table if not exists public.teams (
  id          uuid primary key default gen_random_uuid(),
  name        text not null,
  join_hash   text not null unique,
  created_by  uuid references auth.users on delete set null,
  created_at  timestamptz not null default now()
);

create table if not exists public.members (
  team_id   uuid not null references public.teams on delete cascade,
  user_id   uuid not null references auth.users on delete cascade,
  email     text,
  name      text,
  role      text not null default 'member',
  joined_at timestamptz not null default now(),
  primary key (team_id, user_id)
);
create unique index if not exists members_one_team on public.members(user_id);

create table if not exists public.profiles_sync (
  team_id    uuid not null references public.teams on delete cascade,
  id         text not null,
  enc        text not null,
  deleted    boolean not null default false,
  owner_id   uuid,
  updated_by uuid,
  updated_at timestamptz not null default now(),
  primary key (team_id, id)
);
create index if not exists profiles_sync_upd on public.profiles_sync(team_id, updated_at);

create table if not exists public.groups_sync (
  team_id    uuid not null references public.teams on delete cascade,
  id         text not null,
  enc        text not null,
  deleted    boolean not null default false,
  updated_by uuid,
  updated_at timestamptz not null default now(),
  primary key (team_id, id)
);
create index if not exists groups_sync_upd on public.groups_sync(team_id, updated_at);

create table if not exists public.sessions_sync (
  team_id    uuid not null references public.teams on delete cascade,
  id         text not null,
  enc        text not null,
  device     text,
  updated_by uuid,
  updated_at timestamptz not null default now(),
  primary key (team_id, id)
);

create table if not exists public.locks (
  team_id    uuid not null references public.teams on delete cascade,
  id         text not null,
  user_id    uuid not null,
  holder     text,
  device     text not null,
  expires_at timestamptz not null,
  primary key (team_id, id)
);

-- server clock decides updated_at (PCs' clocks can be wrong)
create or replace function public.gg_touch() returns trigger language plpgsql as $$
begin new.updated_at := now(); new.updated_by := auth.uid(); return new; end $$;
drop trigger if exists t_touch on public.profiles_sync;
create trigger t_touch before insert or update on public.profiles_sync for each row execute function public.gg_touch();
drop trigger if exists t_touch on public.groups_sync;
create trigger t_touch before insert or update on public.groups_sync for each row execute function public.gg_touch();
drop trigger if exists t_touch on public.sessions_sync;
create trigger t_touch before insert or update on public.sessions_sync for each row execute function public.gg_touch();

create or replace function public.my_team() returns uuid
language sql stable security definer set search_path = public as $$
  select team_id from public.members where user_id = auth.uid()
$$;

-- ---- row level security: you only ever see your own team ------------------
alter table public.teams         enable row level security;
alter table public.members       enable row level security;
alter table public.profiles_sync enable row level security;
alter table public.groups_sync   enable row level security;
alter table public.sessions_sync enable row level security;
alter table public.locks         enable row level security;

drop policy if exists p_sel on public.teams;
create policy p_sel on public.teams for select to authenticated using (id = public.my_team());
drop policy if exists p_sel on public.members;
create policy p_sel on public.members for select to authenticated using (team_id = public.my_team());
drop policy if exists p_sel on public.locks;
create policy p_sel on public.locks for select to authenticated using (team_id = public.my_team());

drop policy if exists p_all on public.profiles_sync;
create policy p_all on public.profiles_sync for all to authenticated
  using (team_id = public.my_team()) with check (team_id = public.my_team());
drop policy if exists p_all on public.groups_sync;
create policy p_all on public.groups_sync for all to authenticated
  using (team_id = public.my_team()) with check (team_id = public.my_team());
drop policy if exists p_all on public.sessions_sync;
create policy p_all on public.sessions_sync for all to authenticated
  using (team_id = public.my_team()) with check (team_id = public.my_team());

-- ---- functions the app calls ---------------------------------------------
create or replace function public.create_team(p_name text, p_hash text, p_email text, p_display text)
returns json language plpgsql security definer set search_path = public as $$
declare t uuid;
begin
  if auth.uid() is null then raise exception 'not_signed_in'; end if;
  if length(coalesce(p_hash, '')) < 32 then raise exception 'bad_hash'; end if;
  delete from public.members where user_id = auth.uid();
  insert into public.teams(name, join_hash, created_by)
    values (coalesce(nullif(trim(p_name), ''), 'ทีมของฉัน'), p_hash, auth.uid()) returning id into t;
  insert into public.members(team_id, user_id, email, name, role) values (t, auth.uid(), p_email, p_display, 'owner');
  return json_build_object('id', t, 'name', (select name from public.teams where id = t));
end $$;

create or replace function public.join_team(p_hash text, p_email text, p_display text)
returns json language plpgsql security definer set search_path = public as $$
declare t public.teams;
begin
  if auth.uid() is null then raise exception 'not_signed_in'; end if;
  select * into t from public.teams where join_hash = p_hash;
  if t.id is null then raise exception 'bad_code'; end if;
  if not exists (select 1 from public.members where team_id = t.id and user_id = auth.uid()) then
    delete from public.members where user_id = auth.uid();
    insert into public.members(team_id, user_id, email, name) values (t.id, auth.uid(), p_email, p_display);
  else
    update public.members set email = p_email, name = coalesce(nullif(p_display, ''), name)
      where team_id = t.id and user_id = auth.uid();
  end if;
  return json_build_object('id', t.id, 'name', t.name);
end $$;

create or replace function public.leave_team() returns void
language sql security definer set search_path = public as $$
  delete from public.members where user_id = auth.uid();
$$;

-- one PC at a time per profile; a lock not renewed for p_ttl seconds expires
create or replace function public.acquire_lock(p_id text, p_device text, p_holder text, p_ttl int default 180)
returns json language plpgsql security definer set search_path = public as $$
declare t uuid := public.my_team(); l public.locks;
begin
  if t is null then raise exception 'no_team'; end if;
  insert into public.locks(team_id, id, user_id, holder, device, expires_at)
    values (t, p_id, auth.uid(), p_holder, p_device, now() + make_interval(secs => p_ttl))
  on conflict (team_id, id) do update
    set user_id = excluded.user_id, holder = excluded.holder, device = excluded.device, expires_at = excluded.expires_at
    where public.locks.expires_at < now()
       or (public.locks.user_id = auth.uid() and public.locks.device = p_device);
  select * into l from public.locks where team_id = t and id = p_id;
  return json_build_object('ok', l.user_id = auth.uid() and l.device = p_device,
                           'holder', l.holder, 'expires_at', l.expires_at);
end $$;

create or replace function public.release_lock(p_id text, p_device text) returns void
language sql security definer set search_path = public as $$
  delete from public.locks
   where team_id = public.my_team() and id = p_id and user_id = auth.uid() and device = p_device;
$$;

revoke all on function public.create_team(text, text, text, text) from public, anon;
revoke all on function public.join_team(text, text, text) from public, anon;
revoke all on function public.leave_team() from public, anon;
revoke all on function public.acquire_lock(text, text, text, int) from public, anon;
revoke all on function public.release_lock(text, text) from public, anon;
grant execute on function public.create_team(text, text, text, text) to authenticated;
grant execute on function public.join_team(text, text, text) to authenticated;
grant execute on function public.leave_team() to authenticated;
grant execute on function public.acquire_lock(text, text, text, int) to authenticated;
grant execute on function public.release_lock(text, text) to authenticated;

-- Newer Supabase projects don't expose new tables to the API automatically:
-- signed-in users get exactly these rights (rows still filtered by RLS above).
grant usage on schema public to authenticated;
grant select on public.teams, public.members, public.locks to authenticated;
grant select, insert, update, delete on public.profiles_sync, public.groups_sync, public.sessions_sync to authenticated;
