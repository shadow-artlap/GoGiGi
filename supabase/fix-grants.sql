-- Run once if setup.sql was run before this was added to it.
grant usage on schema public to authenticated;
grant select on public.teams, public.members, public.locks to authenticated;
grant select, insert, update, delete on public.profiles_sync, public.groups_sync, public.sessions_sync to authenticated;
