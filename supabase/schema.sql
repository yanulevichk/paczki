-- Пачки: база для кабинета администратора.
-- Вставить целиком в Supabase → SQL Editor → Run. Повторный запуск безопасен.

create extension if not exists pgcrypto with schema extensions;

-- кто администратор: настоящая учётка с почтой и паролем
create table if not exists public.admins (
  user_id uuid primary key references auth.users on delete cascade
);

create or replace function public.is_admin() returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from admins where user_id = auth.uid())
$$;

-- районы: номер, название, номер трассы на этикетке, граница на карте
create table if not exists public.zones (
  id text primary key,
  name text not null default '',
  route_no text not null default '',
  boundary jsonb,
  active boolean not null default true,
  created_at timestamptz not null default now()
);

-- курьеры и сортировщики; пин хранится только отпечатком
create table if not exists public.couriers (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  role text not null default 'courier' check (role in ('courier', 'sorter')),
  zones text[] not null default '{}',
  pin_hash text,
  active boolean not null default true,
  created_at timestamptz not null default now()
);

-- телефон курьера: анонимная сессия, привязанная к курьеру после верного пина
create table if not exists public.devices (
  user_id uuid primary key references auth.users on delete cascade,
  courier_id uuid not null references public.couriers on delete cascade,
  created_at timestamptz not null default now()
);

create or replace function public.my_courier() returns uuid
language sql stable security definer set search_path = public as $$
  select d.courier_id from devices d join couriers c on c.id = d.courier_id
  where d.user_id = auth.uid() and c.active
$$;

-- где курьер сейчас и сколько отдал (одна строка на курьера)
create table if not exists public.live (
  courier_id uuid primary key references public.couriers on delete cascade,
  lat double precision,
  lon double precision,
  done int not null default 0,
  fail int not null default 0,
  total int not null default 0,
  next_addr text,
  at timestamptz not null default now()
);

-- что случилось с каждой пачкой: для отчётов за дни
create table if not exists public.events (
  id bigint generated always as identity primary key,
  courier_id uuid not null references public.couriers on delete cascade,
  day date not null default ((now() at time zone 'Europe/Warsaw')::date),
  zone_id text,
  parcel_no int,
  address text,
  apt text,
  status text not null check (status in ('done', 'fail', 'via', 'retry')),
  reason text,
  note text,
  lat double precision,
  lon double precision,
  at timestamptz not null default now()
);
create index if not exists events_day_courier on public.events (day, courier_id);

-- неверные пины: не больше 30 за 10 минут на всех
create table if not exists public.login_fails (
  id bigint generated always as identity primary key,
  at timestamptz not null default now()
);

-- вход курьера по пину
create or replace function public.courier_login(p_pin text, p_zones text[])
returns json language plpgsql security definer set search_path = public, extensions as $$
declare c couriers;
begin
  if auth.uid() is null then raise exception 'no session'; end if;
  if (select count(*) from login_fails where at > now() - interval '10 minutes') >= 30 then
    raise exception 'too many tries';
  end if;
  select * into c from couriers
   where active and pin_hash is not null and pin_hash = crypt(p_pin, pin_hash) and zones @> p_zones
   limit 1;
  if c.id is null then
    insert into login_fails default values;
    return null;
  end if;
  insert into devices (user_id, courier_id) values (auth.uid(), c.id)
    on conflict (user_id) do update set courier_id = excluded.courier_id, created_at = now();
  return json_build_object('id', c.id, 'name', c.name, 'role', c.role, 'zones', c.zones);
end $$;

-- пин курьеру ставит только администратор
create or replace function public.set_pin(p_courier uuid, p_pin text)
returns void language plpgsql security definer set search_path = public, extensions as $$
begin
  if not is_admin() then raise exception 'admins only'; end if;
  if p_pin !~ '^[0-9]{4,8}$' then raise exception 'pin: 4-8 digits'; end if;
  update couriers set pin_hash = crypt(p_pin, gen_salt('bf')) where id = p_courier;
end $$;

-- доступ: каждый видит только своё, администратор — всё
alter table public.admins enable row level security;
alter table public.zones enable row level security;
alter table public.couriers enable row level security;
alter table public.devices enable row level security;
alter table public.live enable row level security;
alter table public.events enable row level security;
alter table public.login_fails enable row level security;

drop policy if exists "admin sees self" on public.admins;
create policy "admin sees self" on public.admins for select using (user_id = auth.uid());

drop policy if exists "zones read" on public.zones;
create policy "zones read" on public.zones for select using (auth.uid() is not null);
drop policy if exists "zones admin" on public.zones;
create policy "zones admin" on public.zones for all using (is_admin()) with check (is_admin());

drop policy if exists "couriers admin" on public.couriers;
create policy "couriers admin" on public.couriers for all using (is_admin()) with check (is_admin());
drop policy if exists "courier self" on public.couriers;
create policy "courier self" on public.couriers for select using (id = my_courier());
-- отпечаток пина не отдаётся никому
revoke select on public.couriers from anon, authenticated;
grant select (id, name, role, zones, active, created_at) on public.couriers to authenticated;

drop policy if exists "devices admin" on public.devices;
create policy "devices admin" on public.devices for select using (is_admin());
drop policy if exists "devices self" on public.devices;
create policy "devices self" on public.devices for select using (user_id = auth.uid());

drop policy if exists "live admin" on public.live;
create policy "live admin" on public.live for select using (is_admin());
drop policy if exists "live self" on public.live;
create policy "live self" on public.live for all using (courier_id = my_courier()) with check (courier_id = my_courier());

drop policy if exists "events admin" on public.events;
create policy "events admin" on public.events for all using (is_admin()) with check (is_admin());
drop policy if exists "events self read" on public.events;
create policy "events self read" on public.events for select using (courier_id = my_courier());
drop policy if exists "events self write" on public.events;
create policy "events self write" on public.events for insert with check (courier_id = my_courier());

-- карта «кто где» обновляется сама
do $$ begin
  alter publication supabase_realtime add table public.live;
exception when duplicate_object then null; end $$;

-- четыре района, которые уже есть в приложении; границы перенесу из приложения
insert into public.zones (id, name, route_no) values
  ('1240', '', '1001'),
  ('1250', '', '1002'),
  ('3', 'Powiśle / Solec', ''),
  ('4', 'Siekierki / Czerniaków', '')
on conflict (id) do nothing;
