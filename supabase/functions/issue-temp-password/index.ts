// 직원이 회원의 임시 비밀번호를 발급하는 Edge Function.
// 배포: supabase functions deploy issue-temp-password   (JWT 검증은 기본값 그대로 켜 둡니다)
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
const json = (b: unknown) => new Response(JSON.stringify(b), { headers: { ...CORS, 'Content-Type': 'application/json' } });

function makePassword(): string {
  const chars = 'ABCDEFGHJKMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789'; // 헷갈리는 글자(I,l,O,0,1) 제외
  for (;;) {
    const a = crypto.getRandomValues(new Uint32Array(8));
    const p = Array.from(a, (n) => chars[n % chars.length]).join('');
    if (/[0-9]/.test(p) && /[a-z]/.test(p) && /[A-Z]/.test(p)) return p;
  }
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  try {
    const url = Deno.env.get('SUPABASE_URL')!;
    const authHeader = req.headers.get('Authorization') ?? '';
    // 호출한 사람이 누구인지 확인
    const caller = createClient(url, Deno.env.get('SUPABASE_ANON_KEY')!, { global: { headers: { Authorization: authHeader } } });
    const { data: u } = await caller.auth.getUser();
    if (!u?.user) return json({ error: 'forbidden' });
    const admin = createClient(url, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);

    const { member_id } = await req.json();
    if (typeof member_id !== 'string') return json({ error: 'not_member' });

    const { data: me } = await admin.from('profiles').select('id,role,branch').eq('id', u.user.id).maybeSingle();
    if (!me || (me.role !== 'staff' && me.role !== 'admin')) return json({ error: 'forbidden' });

    const { data: t } = await admin.from('profiles').select('id,role,branch,trainer_id').eq('id', member_id).maybeSingle();
    if (!t || t.role !== 'member') return json({ error: 'not_member' });

    // 대표는 모든 회원, 직원은 같은 지점의 (내 회원 또는 담당 미지정) 회원만
    const ok = me.role === 'admin' || (t.branch === me.branch && (t.trainer_id == null || t.trainer_id === me.id));
    if (!ok) return json({ error: 'forbidden' });

    const password = makePassword();
    const { error } = await admin.auth.admin.updateUserById(member_id, { password, user_metadata: { temp_pw: true } });
    if (error) return json({ error: 'failed' });
    return json({ password });
  } catch (_e) {
    return json({ error: 'failed' });
  }
});
