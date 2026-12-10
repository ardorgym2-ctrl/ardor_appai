-- 알림 기능용 SQL (Supabase > SQL Editor 에서 한 번만 실행)
-- 실행 전에 아래 '여기에_비밀문자열' 을 두 군데가 아니라 딱 한 군데(ardor_push_call 함수 안)만 바꿔 주세요.
-- 같은 문자열을 Edge Function 비밀값 CRON_SECRET 에도 똑같이 넣어야 해요.
-- 이 파일은 비밀 문자열을 넣은 채로 GitHub에 올리지 마세요. (저장소가 공개예요)

-- 0) 예약 작업에 필요한 확장 (이미 켜져 있으면 그냥 지나가요)
create extension if not exists pg_cron;
create extension if not exists pg_net;

-- 1) 직원이 '담당 회원 기록 알림'을 켰는지
alter table public.push_subscriptions add column if not exists notify_submit boolean not null default false;

-- 2) 같은 알림을 같은 날 두 번 보내지 않기 위한 기록 (서버만 읽고 씀)
create table if not exists public.push_sent (
  member_id    uuid not null references public.profiles(id) on delete cascade,
  record_date  date not null,
  kind         text not null,
  created_at   timestamptz not null default now(),
  primary key (member_id, record_date, kind)
);
alter table public.push_sent enable row level security;
revoke all on public.push_sent from anon, authenticated;

-- 3) 알림 함수 호출 (비밀 문자열은 여기 한 곳에만)
create or replace function public.ardor_push_call(p_body jsonb) returns void
language plpgsql security definer set search_path = public as $$
begin
  perform net.http_post(
    url := 'https://simmnjuqxrwvqbcywyut.supabase.co/functions/v1/send-reminders',
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-cron-secret', 'dkfmejwla100djrdmfgidgorkwk'),
    body := p_body
  );
end $$;
revoke all on function public.ardor_push_call(jsonb) from public, anon, authenticated;

-- 4) 회원이 기록을 저장하면 담당 트레이너 알림 (실패해도 회원 저장은 절대 막지 않는다)
create or replace function public.trg_notify_submit() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  begin
    perform public.ardor_push_call(jsonb_build_object('type', tg_op, 'table', 'daily_records',
      'record', jsonb_build_object('member_id', new.member_id, 'record_date', new.record_date, 'status', new.status)));
  exception when others then null;
  end;
  return new;
end $$;
revoke all on function public.trg_notify_submit() from public, anon, authenticated;

drop trigger if exists notify_submit on public.daily_records;
create trigger notify_submit after insert or update on public.daily_records
  for each row execute function public.trg_notify_submit();

-- 5) 10분마다 '기록 올려 주세요' 알림 확인 (설정한 시각 이후, 아직 안 올린 회원에게만)
do $$ begin perform cron.unschedule('ardor-reminders'); exception when others then null; end $$;
select cron.schedule('ardor-reminders', '*/10 * * * *', $$ select public.ardor_push_call('{}'::jsonb) $$);
