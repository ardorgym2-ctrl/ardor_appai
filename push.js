// 알림 켜기/끄기 모듈 (앱이 필요할 때 import('/push.js') 로 불러 써요)
// enablePush(sb, 공개키, 설정) -> { ok:true } 또는 { ok:false, why:'kakao'|'ios-not-installed'|'unsupported'|'denied'|'dismissed'|'db' }
const toKey = (s) => {
  const raw = atob((s + '='.repeat((4 - (s.length % 4)) % 4)).replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(raw, (c) => c.charCodeAt(0));
};

// 앱이 넘기는 설정 중 DB 열에 해당하는 것만 골라낸다
const colsOf = (prefs) => {
  const o = {};
  if (prefs && typeof prefs.remind_time === 'string' && /^\d\d:\d\d$/.test(prefs.remind_time)) o.remind_time = prefs.remind_time;
  if (prefs && typeof prefs.notify_feedback === 'boolean') o.notify_feedback = prefs.notify_feedback;
  if (prefs && typeof prefs.notify_submit === 'boolean') o.notify_submit = prefs.notify_submit;
  return o;
};

async function currentSub() {
  if (!('serviceWorker' in navigator)) return null;
  const reg = await navigator.serviceWorker.getRegistration();
  return reg ? reg.pushManager.getSubscription() : null;
}

export async function enablePush(sb, vapidPublicKey, prefs) {
  const ua = navigator.userAgent || '';
  if (/KAKAOTALK/i.test(ua)) return { ok: false, why: 'kakao' };
  const ios = /iPhone|iPad|iPod/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const standalone = (window.matchMedia && matchMedia('(display-mode: standalone)').matches) || navigator.standalone === true;
  if (ios && !standalone) return { ok: false, why: 'ios-not-installed' };
  if (!('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) return { ok: false, why: 'unsupported' };

  let perm = Notification.permission;
  if (perm === 'default') perm = await Notification.requestPermission();
  if (perm === 'denied') return { ok: false, why: 'denied' };
  if (perm !== 'granted') return { ok: false, why: 'dismissed' };

  const reg = await navigator.serviceWorker.register('/sw.js');
  await navigator.serviceWorker.ready;
  const key = toKey(vapidPublicKey);
  const subscribe = () => reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });

  let sub = await reg.pushManager.getSubscription();
  if (!sub) sub = await subscribe();

  const { data } = await sb.auth.getSession();
  const uid = data && data.session && data.session.user && data.session.user.id;
  if (!uid) return { ok: false, why: 'db' };

  const save = (s) => {
    const j = s.toJSON();
    return sb.from('push_subscriptions').upsert(
      Object.assign({ member_id: uid, endpoint: j.endpoint, p256dh: j.keys.p256dh, auth: j.keys.auth }, colsOf(prefs)),
      { onConflict: 'endpoint' }
    );
  };
  let r = await save(sub);
  if (r.error) {
    // 같은 폰을 다른 계정이 쓰던 흔적이면 구독을 새로 만들어 다시 저장한다
    try { await sub.unsubscribe(); sub = await subscribe(); r = await save(sub); } catch (e) { return { ok: false, why: 'db' }; }
    if (r.error) return { ok: false, why: 'db' };
  }
  return { ok: true };
}

export async function disablePush(sb) {
  const sub = await currentSub();
  if (!sub) return;
  try { await sb.from('push_subscriptions').delete().eq('endpoint', sub.endpoint); } catch (e) { /* 서버 정리는 실패해도 기기 쪽은 끈다 */ }
  await sub.unsubscribe();
}

export async function updatePushPrefs(sb, prefs) {
  const sub = await currentSub();
  const c = colsOf(prefs);
  if (!sub || !Object.keys(c).length) return;
  await sb.from('push_subscriptions').update(c).eq('endpoint', sub.endpoint);
}
