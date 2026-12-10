// Supabase Edge Function: 알림 보내기
//  1) pg_cron이 10분마다 body {} 로 호출          -> 회원에게 "오늘 기록 올려 주세요" (설정한 시각 이후, 아직 안 올렸을 때만)
//  2) feedback 테이블 INSERT (Database Webhook)    -> 회원에게 피드백 도착 알림
//  3) daily_records INSERT/UPDATE (DB 트리거)       -> 그 회원의 담당 트레이너에게 "기록 올렸어요" 알림
// 모든 호출은 x-cron-secret 헤더가 맞아야 한다.
import { createClient } from 'npm:@supabase/supabase-js@2';
import webpush from 'npm:web-push@3.6.7';

webpush.setVapidDetails(
  Deno.env.get('VAPID_SUBJECT')!,        // 예: mailto:admin@도메인
  Deno.env.get('VAPID_PUBLIC_KEY')!,
  Deno.env.get('VAPID_PRIVATE_KEY')!,
);
const sb = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);
const WINDOW_MIN = 60; // 설정 시각 이후 60분 안에 한 번만 보낸다 (크론이 늦어져도 누락 방지)

type Sub = { id: string; member_id: string; endpoint: string; p256dh: string; auth: string; remind_time: string; last_sent: string | null };

async function send(s: Sub, payload: Record<string, string>) {
  try {
    await webpush.sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, JSON.stringify(payload));
    return true;
  } catch (e: any) {
    if (e.statusCode === 404 || e.statusCode === 410) await sb.from('push_subscriptions').delete().eq('id', s.id); // 만료된 구독 정리
    return false;
  }
}

const kstNow = () => {
  const t = new Date().toLocaleString('sv-SE', { timeZone: 'Asia/Seoul' }); // "2026-10-15 20:03:00"
  return { date: t.slice(0, 10), min: +t.slice(11, 13) * 60 + +t.slice(14, 16) };
};

// 1) 회원 기록 알림 (직원 구독은 제외)
async function reminders() {
  const { date, min } = kstNow();
  const { data: subs } = await sb.from('push_subscriptions').select('*').or(`last_sent.is.null,last_sent.lt.${date}`);
  const due = (subs ?? []).filter((s: Sub) => {
    const [h, m] = s.remind_time.split(':').map(Number);
    const diff = min - (h * 60 + m);
    return diff >= 0 && diff < WINDOW_MIN;
  });
  if (!due.length) return { sent: 0 };
  const ids = [...new Set(due.map((s: Sub) => s.member_id))];
  const { data: mem } = await sb.from('profiles').select('id').in('id', ids).eq('role', 'member');
  const memberSet = new Set((mem ?? []).map((r: any) => r.id));
  const { data: done } = await sb.from('daily_records').select('member_id').eq('record_date', date).in('member_id', ids);
  const doneSet = new Set((done ?? []).map((r: any) => r.member_id));
  let sent = 0;
  await Promise.allSettled(due.filter((s: Sub) => memberSet.has(s.member_id)).map(async (s: Sub) => {
    if (doneSet.has(s.member_id)) { await sb.from('push_subscriptions').update({ last_sent: date }).eq('id', s.id); return; }
    const ok = await send(s, { title: '오늘 기록 올리셨나요?', body: '식단과 컨디션을 기록해 주세요.', url: '/', tag: 'daily' });
    if (ok) { sent++; await sb.from('push_subscriptions').update({ last_sent: date }).eq('id', s.id); }
  }));
  return { sent };
}

// 2) 트레이너 피드백 -> 회원
async function feedback(memberId: string) {
  const { data: subs } = await sb.from('push_subscriptions').select('*').eq('member_id', memberId).eq('notify_feedback', true);
  let sent = 0;
  await Promise.allSettled((subs ?? []).map(async (s: Sub) => {
    if (await send(s, { title: '트레이너 피드백이 도착했어요', body: '앱에서 확인해 보세요.', url: '/', tag: 'feedback' })) sent++;
  }));
  return { sent };
}

// 3) 회원이 오늘 기록을 올림 -> 담당 트레이너에게만
async function submitted(rec: { member_id: string; record_date: string; status?: string }) {
  const { date } = kstNow();
  if (rec.record_date !== date) return { skipped: 'not-today' };            // 지난 날 기록을 고친 건 알리지 않는다
  const kind = 'submit-' + (rec.status === 'done' ? 'done' : 'partial');     // 하루에 최대 2번(일부 -> 완료)
  const ins = await sb.from('push_sent').insert({ member_id: rec.member_id, record_date: date, kind });
  if (ins.error) return { skipped: 'already-sent' };                        // 같은 날 같은 종류는 한 번만
  const { data: m } = await sb.from('profiles').select('name, trainer_id').eq('id', rec.member_id).maybeSingle();
  if (!m || !m.trainer_id) return { skipped: 'no-trainer' };
  const { data: subs } = await sb.from('push_subscriptions').select('*').eq('member_id', m.trainer_id).eq('notify_submit', true);
  const body = rec.status === 'done' ? '오늘 기록을 모두 마쳤어요.' : '오늘 기록을 일부 올렸어요.';
  let sent = 0;
  await Promise.allSettled((subs ?? []).map(async (s: Sub) => {
    if (await send(s, { title: `${m.name} 회원이 기록을 올렸어요`, body, url: '/staff', tag: 'submit-' + rec.member_id })) sent++;
  }));
  return { sent };
}

Deno.serve(async (req) => {
  if (req.headers.get('x-cron-secret') !== Deno.env.get('CRON_SECRET')) return new Response('forbidden', { status: 403 });
  const body = await req.json().catch(() => ({}));
  let out;
  if ((body?.type === 'INSERT' || body?.type === 'UPDATE') && body?.table === 'daily_records' && body?.record?.member_id) out = await submitted(body.record);
  else if (body?.type === 'INSERT' && body?.table === 'feedback' && body?.record?.member_id) out = await feedback(body.record.member_id);
  else out = await reminders();
  return Response.json(out);
});
