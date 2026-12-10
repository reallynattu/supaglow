create table if not exists public.strokes (
  id bigint generated always as identity primary key,
  u text not null check (char_length(u) <= 16),
  c smallint not null check (c between 0 and 7),
  q int not null,
  p jsonb not null check (jsonb_typeof(p) = 'array' and jsonb_array_length(p) <= 400),
  s text not null default 'phone' check (s in ('phone','mouse','curl')),
  created_at timestamptz not null default now()
);

grant select, insert on public.strokes to anon, authenticated, service_role;

alter table public.strokes enable row level security;

drop policy if exists "read strokes" on public.strokes;
create policy "read strokes" on public.strokes
  for select to anon, authenticated using (true);

drop policy if exists "add strokes" on public.strokes;
create policy "add strokes" on public.strokes
  for insert to anon, authenticated with check (true);

insert into storage.buckets (id, name, public)
values ('snapshots', 'snapshots', true)
on conflict (id) do update set public = true;

drop policy if exists "upload snapshots" on storage.objects;
create policy "upload snapshots" on storage.objects
  for insert to anon, authenticated with check (bucket_id = 'snapshots');

drop policy if exists "list snapshots" on storage.objects;
create policy "list snapshots" on storage.objects
  for select to anon, authenticated using (bucket_id = 'snapshots');
