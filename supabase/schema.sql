-- Пачки: база для входа и кабинета управляющего.
-- Вставить целиком в Supabase → SQL Editor → Run. Повторный запуск безопасен.
--
-- Как устроен вход: человек сам создаёт вход в приложении (имя, логин, пароль). Пока управляющий не
-- подтвердил его в кабинете и не дал район, он ждёт. Управляющий — такой же вход с ролью admin.

-- люди: кто это, что делает, какие районы, пущен ли
create table if not exists public.profiles (
  user_id uuid primary key references auth.users on delete cascade,
  login text not null unique,
  name text not null default '',
  role text not null default 'courier' check (role in ('courier', 'sorter', 'admin')),
  zones text[] not null default '{}',
  status text not null default 'wait' check (status in ('wait', 'ok', 'off')),
  created_at timestamptz not null default now()
);

-- новый вход сразу получает строку «ждёт подтверждения»
create or replace function public.new_profile() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  insert into profiles (user_id, login, name)
  values (new.id,
          lower(coalesce(new.raw_user_meta_data->>'login', split_part(new.email, '@', 1))),
          left(coalesce(new.raw_user_meta_data->>'name', ''), 60))
  on conflict (user_id) do nothing;
  return new;
end $$;
drop trigger if exists on_new_user on auth.users;
create trigger on_new_user after insert on auth.users for each row execute function public.new_profile();

create or replace function public.is_admin() returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from profiles where user_id = auth.uid() and role = 'admin' and status = 'ok')
$$;

create or replace function public.is_ok() returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from profiles where user_id = auth.uid() and status = 'ok')
$$;

-- районы: номер, название, номер трассы на этикетке
create table if not exists public.zones (
  id text primary key,
  name text not null default '',
  route_no text not null default '',
  active boolean not null default true,
  created_at timestamptz not null default now()
);

-- где человек сейчас и как идёт рейс (одна строка на человека)
create table if not exists public.live (
  user_id uuid primary key references auth.users on delete cascade,
  lat double precision,
  lon double precision,
  done int not null default 0,
  fail int not null default 0,
  total int not null default 0,
  next_addr text,
  on_run boolean not null default false,
  at timestamptz not null default now()
);

-- что случилось с каждой пачкой: отчёты за дни и поиск пачки
create table if not exists public.events (
  id bigint generated always as identity primary key,
  user_id uuid not null references auth.users on delete cascade,
  day date not null default ((now() at time zone 'Europe/Warsaw')::date),
  zone_id text,
  parcel_no int,
  code text,
  address text,
  apt text,
  status text not null check (status in ('done', 'fail', 'back', 'go', 'end')),
  reason text,
  lat double precision,
  lon double precision,
  at timestamptz not null default now()
);
create index if not exists events_day_user on public.events (day, user_id);
create index if not exists events_code on public.events (code);

-- доступ: каждый видит своё, управляющий — всё
alter table public.profiles enable row level security;
alter table public.zones enable row level security;
alter table public.live enable row level security;
alter table public.events enable row level security;

drop policy if exists "profile self" on public.profiles;
create policy "profile self" on public.profiles for select using (user_id = auth.uid());
drop policy if exists "profiles admin" on public.profiles;
create policy "profiles admin" on public.profiles for all using (is_admin()) with check (is_admin());

drop policy if exists "zones read" on public.zones;
create policy "zones read" on public.zones for select using (auth.uid() is not null);
drop policy if exists "zones admin" on public.zones;
create policy "zones admin" on public.zones for all using (is_admin()) with check (is_admin());

drop policy if exists "live admin" on public.live;
create policy "live admin" on public.live for select using (is_admin());
drop policy if exists "live self" on public.live;
create policy "live self" on public.live for all using (user_id = auth.uid() and is_ok()) with check (user_id = auth.uid() and is_ok());

drop policy if exists "events admin" on public.events;
create policy "events admin" on public.events for all using (is_admin()) with check (is_admin());
drop policy if exists "events self read" on public.events;
create policy "events self read" on public.events for select using (user_id = auth.uid());
drop policy if exists "events self write" on public.events;
create policy "events self write" on public.events for insert with check (user_id = auth.uid() and is_ok());

-- права на таблицы для вошедших (что именно можно — решают правила выше); гостям — ничего
grant usage on schema public to authenticated;
grant select, insert, update, delete on public.profiles, public.zones, public.live, public.events to authenticated;
grant usage, select on all sequences in schema public to authenticated;
grant execute on function public.is_admin(), public.is_ok() to authenticated;
revoke all on public.profiles, public.zones, public.live, public.events from anon;

-- кабинет видит рейсы вживую без перезагрузки
do $$ begin
  alter publication supabase_realtime add table public.live;
exception when duplicate_object then null; end $$;

-- четыре района, которые уже есть в приложении
insert into public.zones (id, name, route_no) values
  ('1240', '', '1001'),
  ('1250', '', '1002'),
  ('3', 'Powiśle / Solec', ''),
  ('4', 'Siekierki / Czerniaków', '')
on conflict (id) do nothing;

-- ПОСЛЕ того как создашь свой вход в кабинете, сделай себя управляющим (свой логин вместо ВАШ_ЛОГИН):
-- update public.profiles set role = 'admin', status = 'ok' where login = 'ВАШ_ЛОГИН';
