import { createClient } from 'npm:@supabase/supabase-js@2';

// ---------- CORS ----------
const ALLOWED_ORIGINS = ['https://ommarhassan.github.io', 'http://localhost:5173'];

const corsHeaders = (req: Request) => {
  const origin = req.headers.get('origin') ?? '';
  return {
    'Access-Control-Allow-Origin': ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0],
    'Access-Control-Allow-Headers': 'authorization, apikey, content-type, x-client-info',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    Vary: 'Origin',
  };
};

const jsonReply = (req: Request) => {
  const headers = { ...corsHeaders(req), 'Content-Type': 'application/json' };
  return (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers });
};

// ---------- Ticket signature check ----------
const enc = new TextEncoder();

const fromB64Url = (s: string) =>
  Uint8Array.from(
    atob(s.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(s.length / 4) * 4, '=')),
    (c) => c.charCodeAt(0),
  );

async function getKey() {
  const secret = Deno.env.get('TICKET_SIGNING_SECRET');
  if (!secret || secret.length < 32) throw new Error('TICKET_SIGNING_SECRET missing or too short');
  return crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']);
}

/** Returns the ticket id if the signature is valid, otherwise null. */
async function verifyTicketToken(token: string): Promise<string | null> {
  const i = token.lastIndexOf('.');
  if (i < 1) return null;
  const id = token.slice(0, i);
  try {
    const ok = await crypto.subtle.verify('HMAC', await getKey(), fromB64Url(token.slice(i + 1)), enc.encode(id));
    return ok ? id : null;
  } catch {
    return null;
  }
}

// ---------- Handler ----------
// mode "check"   : بيقرا حالة التذكرة/الاشتراك من غير ما يخصم حاجة
// mode "consume" : بيخصم دخلة/رحلة واحدة بشكل ذرّي (ده اللي البوابة بتستخدمه)
Deno.serve(async (req) => {
  const reply = jsonReply(req);

  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders(req) });
  if (req.method !== 'POST') return reply({ error: 'Method not allowed' }, 405);

  const admin = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);

  // 1) لازم يكون مسجّل دخول وأدمن (موظف البوابة)
  const jwt = (req.headers.get('Authorization') ?? '').replace('Bearer ', '');
  const { data: userData, error: userError } = await admin.auth.getUser(jwt);
  if (userError || !userData.user) return reply({ error: 'Not signed in' }, 401);
  const user = userData.user;

  const { data: profile } = await admin.from('profiles').select('role').eq('id', user.id).maybeSingle();
  if (profile?.role !== 'admin') return reply({ error: 'Staff only' }, 403);

  // 2) المدخلات
  const body = await req.json().catch(() => ({}));
  const rawToken = typeof body?.token === 'string' ? body.token.trim().slice(0, 200) : '';
  const mode = body?.mode === 'consume' ? 'consume' : 'check';

  // 3) التوقيع
  const ticketId = await verifyTicketToken(rawToken);
  if (!ticketId) return reply({ ok: false, reason: 'invalid' });

  // الاشتراك QR بتاعه بيبدأ بـ SUB-
  const isSubscription = ticketId.startsWith('SUB-');

  // 3.5) حجز مسبق: التذكرة ماتشتغلش قبل بداية يومها.
  // valid_from فاضي = تذكرة عادية صالحة من وقت الشراء. ده بيتفحص قبل أي خصم، فمفيش دخلة بتتسحب.
  if (!isSubscription) {
    const { data: slot } = await admin.from('tickets').select('valid_from').eq('id', ticketId).maybeSingle();
    if (slot?.valid_from && new Date(slot.valid_from).getTime() > Date.now()) {
      if (mode === 'consume') {
        const { error: scanError } = await admin.from('ticket_scans').insert({
          ticket_id: ticketId,
          scanned_by: user.id,
          result: 'not_yet',
        });
        if (scanError) console.error('scan log failed', scanError.message);
      }
      return reply({ ok: false, reason: 'not_yet', valid_from: slot.valid_from });
    }
  }

  // 4) خصم دخلة/رحلة (ذرّي)
  if (mode === 'consume') {
    const { data, error } = await admin.rpc(
      isSubscription ? 'consume_subscription_trip' : 'consume_ticket_entry',
      { p_id: ticketId },
    );
    if (error || !data) {
      console.error('consume failed', error?.message);
      return reply({ error: 'Gate error' }, 500);
    }
    const { error: scanError } = await admin.from('ticket_scans').insert({
      ticket_id: ticketId,
      scanned_by: user.id,
      result: data.ok ? 'ok' : data.reason,
    });
    // تسجيل المسح مش لازم يوقف البوابة
    if (scanError) console.error('scan log failed', scanError.message);
    return reply(data);
  }

  // 5) قراءة الحالة بس (من غير خصم)
  if (isSubscription) {
    const { data: s } = await admin
      .from('subscriptions')
      .select('holder_name, plan, zone, trips_total, trips_used, expires_at')
      .eq('id', ticketId)
      .maybeSingle();
    if (!s) return reply({ ok: false, reason: 'invalid' });
    if (new Date(s.expires_at).getTime() <= Date.now()) return reply({ ok: false, reason: 'expired' });
    if (s.trips_used >= s.trips_total) return reply({ ok: false, reason: 'used' });
    return reply({
      ok: true,
      kind: 'subscription',
      rider_name: s.holder_name,
      plan: s.plan,
      zone: s.zone,
      trips_total: s.trips_total,
      trips_left: s.trips_total - s.trips_used,
    });
  }

  const { data: t } = await admin
    .from('tickets')
    .select('rider_name, from_station, to_station, kind, passengers, entries_used, exp')
    .eq('id', ticketId)
    .maybeSingle();
  if (!t) return reply({ ok: false, reason: 'invalid' });
  if (new Date(t.exp).getTime() <= Date.now()) return reply({ ok: false, reason: 'expired' });
  if (t.entries_used >= t.passengers) return reply({ ok: false, reason: 'used' });
  return reply({
    ok: true,
    rider_name: t.rider_name,
    from: t.from_station,
    to: t.to_station,
    kind: t.kind,
    passengers: t.passengers,
    entries_used: t.entries_used,
  });
});