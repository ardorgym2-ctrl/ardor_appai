-- 운동 시간(분) 저장용 컬럼. Supabase > SQL Editor 에서 한 번만 실행하세요.
alter table public.daily_records
  add column if not exists workout_min integer
  check (workout_min is null or (workout_min between 1 and 600));
