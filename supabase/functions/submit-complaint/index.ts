import { createClient } from 'npm:@supabase/supabase-js@2';

// ---------- CORS ----------
const ALLOWED_ORIGINS = ['https://ommarhassan.github.io', 'http://localhost:5173'];
const SITE_URL = 'https://ommarhassan.github.io/monoraily.com/';

const corsHeaders = (req: Request) => {
  const origin = req.headers.get('origin') ?? '';
  return {
    'Access-Control-Allow-Origin': ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0],
    'Access-Control-Allow-Headers': 'authorization, apikey, content-type, x-client-info',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    Vary: 'Origin',
  };
};

// ---------- Rules (same limits as the complaints table) ----------
const CATEGORY_LABELS: Record<string, string> = {
  complaint: 'شكوى',
  suggestion: 'اقتراح',
  inquiry: 'استفسار',
  payment: 'مشكلة دفع',
  lost_item: 'مفقودات',
};
const MAX_PER_HOUR = 5;

/** Everything a user types goes into an email: escape it so it can never inject HTML. */
const esc = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

const clean = (value: unknown, max: number) => String(value ?? '').trim().slice(0, max);

// ---------- Email to the owner (Resend) ----------
async function notifyAdmin(c: {
  ref: string;
  category: string;
  name: string;
  email: string;
  userId: string;
  ticketId: string | null;
  subject: string;
  message: string;
}) {
  const apiKey = Deno.env.get('RESEND_API_KEY');
  const to = Deno.env.get('ADMIN_NOTIFY_EMAIL');
  if (!apiKey || !to) {
    console.error('Email not configured: RESEND_API_KEY or ADMIN_NOTIFY_EMAIL is missing');
    return false;
  }

  const label = CATEGORY_LABELS[c.category] ?? c.category;
  const when = new Intl.DateTimeFormat('ar-EG', {
    dateStyle: 'medium',
    timeStyle: 'short',
    timeZone: 'Africa/Cairo',
  }).format(new Date());

  const row = (k: string, v: string) =>
    `<tr><td style="padding:8px 12px;background:#f4f6fb;font-weight:700;white-space:nowrap">${k}</td>` +
    `<td style="padding:8px 12px">${v}</td></tr>`;

  const html = `
  <div dir="rtl" style="font-family:Segoe UI,Tahoma,Arial,sans-serif;max-width:620px;margin:auto;color:#14183a">
    <h2 style="margin:0 0 6px">رسالة جديدة على MonoGo</h2>
    <p style="margin:0 0 16px;color:#5b6285">${esc(label)} · الرقم المرجعي <b>${esc(c.ref)}</b></p>
    <table style="border-collapse:collapse;width:100%;border:1px solid #dfe3f1">
      ${row('الاسم', esc(c.name))}
      ${row('الإيميل', esc(c.email))}
      ${row('كود الحساب', `<code>${esc(c.userId)}</code>`)}
      ${row('كود التذكرة / الاشتراك', c.ticketId ? `<code>${esc(c.ticketId)}</code>` : '—')}
      ${row('النوع', esc(label))}
      ${row('الموضوع', esc(c.subject))}
      ${row('الوقت (القاهرة)', esc(when))}
    </table>
    <h3 style="margin:18px 0 6px">نص الرسالة</h3>
    <div style="white-space:pre-wrap;border:1px solid #dfe3f1;border-radius:10px;padding:12px 14px;line-height:1.8">${esc(c.message)}</div>
    <p style="margin-top:18px">
      <a href="${SITE_URL}#admin" style="background:#2430a0;color:#fff;padding:10px 18px;border-radius:10px;text-decoration:none">افتح لوحة الأدمن للرد</a>
    </p>
    <p style="color:#5b6285;font-size:13px">لو عملت Reply على الإيميل ده، الرد هيروح لإيميل صاحب الرسالة.</p>
  </div>`;

  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      from: 'MonoGo <onboarding@resend.dev>',
      to: [to],
      reply_to: c.email,
      subject: `[MonoGo] ${label} ${c.ref}: ${c.subject}`.slice(0, 200),
      html,
    }),
  });
  if (!res.ok) {
    console.error('Resend error', res.status, await res.text().catch(() => ''));
    return false;
  }
  return true;
}

// ---------- Handler ----------
Deno.serve(async (req) => {
  const headers = { ...corsHeaders(req), 'Content-Type': 'application/json' };
  const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers });

  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders(req) });
  if (req.method !== 'POST') return reply({ error: 'Method not allowed' }, 405);

  const admin = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);

  // 1) who is sending?
  const jwt = (req.headers.get('Authorization') ?? '').replace('Bearer ', '');
  const { data: userData, error: userError } = await admin.auth.getUser(jwt);
  if (userError || !userData.user) return reply({ error: 'Not signed in' }, 401);
  const user = userData.user;

  // 2) input
  let input: Record<string, unknown>;
  try {
    input = await req.json();
  } catch {
    return reply({ error: 'Invalid JSON' }, 400);
  }

  const category = clean(input.category, 20);
  const subject = clean(input.subject, 120);
  const message = clean(input.message, 2000);
  const ticketId = clean(input.ticket_id, 60).toUpperCase() || null;

  if (!CATEGORY_LABELS[category]) return reply({ error: 'invalid_category' }, 400);
  if (subject.length < 3) return reply({ error: 'subject_too_short' }, 400);
  if (message.length < 10) return reply({ error: 'message_too_short' }, 400);

  const email = user.email ?? '';
  if (email.length < 5) return reply({ error: 'no_email' }, 400);

  const { data: profile } = await admin.from('profiles').select('full_name').eq('id', user.id).maybeSingle();
  const name = (clean(input.name, 80) || profile?.full_name || email.split('@')[0]).slice(0, 80);
  if (name.length < 2) return reply({ error: 'name_too_short' }, 400);

  // 3) spam guard: at most 5 messages per hour per user
  const since = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  const { count } = await admin
    .from('complaints')
    .select('id', { count: 'exact', head: true })
    .eq('user_id', user.id)
    .gte('created_at', since);
  if ((count ?? 0) >= MAX_PER_HOUR) return reply({ error: 'too_many' }, 429);

  // 4) an optional ticket code must belong to this user
  if (ticketId) {
    const [t, s] = await Promise.all([
      admin.from('tickets').select('id').eq('id', ticketId).eq('user_id', user.id).maybeSingle(),
      admin.from('subscriptions').select('id').eq('id', ticketId).eq('user_id', user.id).maybeSingle(),
    ]);
    if (!t.data && !s.data) return reply({ error: 'ticket_not_found' }, 400);
  }

  // 5) save
  const { data: saved, error: insertError } = await admin
    .from('complaints')
    .insert({ user_id: user.id, name, email, category, ticket_id: ticketId, subject, message })
    .select('ref')
    .single();
  if (insertError || !saved) {
    console.error('complaint insert failed', insertError?.message);
    return reply({ error: 'save_failed' }, 500);
  }

  // 6) tell the owner. A failed email must not lose the complaint, it is already saved.
  let emailed = false;
  try {
    emailed = await notifyAdmin({
      ref: saved.ref,
      category,
      name,
      email,
      userId: user.id,
      ticketId,
      subject,
      message,
    });
  } catch (e) {
    console.error('notify failed', e);
  }

  return reply({ ok: true, ref: saved.ref, emailed });
});