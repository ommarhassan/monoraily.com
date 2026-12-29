import { createClient } from 'npm:@supabase/supabase-js@2';

// الحقول اللي Paymob بيحسب منها الـ HMAC، بالترتيب الأبجدي
const HMAC_FIELDS = [
  'amount_cents', 'created_at', 'currency', 'error_occured', 'has_parent_transaction', 'id',
  'integration_id', 'is_3d_secure', 'is_auth', 'is_capture', 'is_refunded',
  'is_standalone_payment', 'is_voided', 'order.id', 'owner', 'pending',
  'source_data.pan', 'source_data.sub_type', 'source_data.type', 'success',
];

// نفس subscriptions في src/data/fares.ts
const subscriptionPlans: Record<string, { trips: number; days: number }> = {
  weekly: { trips: 14, days: 14 },
  monthly: { trips: 60, days: 60 },
  quarterly: { trips: 180, days: 180 },
};

// deno-lint-ignore no-explicit-any
const pick = (obj: any, path: string) =>
  // deno-lint-ignore no-explicit-any
  path.split('.').reduce((o: any, k) => (o == null ? undefined : o[k]), obj);

async function hmacSha512Hex(secret: string, message: string) {
  const key = await crypto.subtle.importKey(
    'raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-512' }, false, ['sign'],
  );
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(message));
  return Array.from(new Uint8Array(sig), (b) => b.toString(16).padStart(2, '0')).join('');
}

const safeEqual = (a: string, b: string) => {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
};

Deno.serve(async (req) => {
  if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });

  const received = (new URL(req.url).searchParams.get('hmac') ?? '').toLowerCase();
  // deno-lint-ignore no-explicit-any
  let body: any;
  try {
    body = await req.json();
  } catch {
    return new Response('Bad JSON', { status: 400 });
  }

  const obj = body?.obj;
  if (!obj || (body.type && body.type !== 'TRANSACTION')) return new Response('ignored', { status: 200 });

  // 1) اتأكد إن الطلب جاي من Paymob فعلاً
  const message = HMAC_FIELDS.map((f) => String(pick(obj, f) ?? '')).join('');
  const expected = await hmacSha512Hex(Deno.env.get('PAYMOB_HMAC')!, message);
  if (!received || !safeEqual(received, expected)) {
    console.error('HMAC mismatch');
    return new Response('Invalid HMAC', { status: 401 });
  }

  const admin = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);

  // 2) الطلب بيتحدد بـ order.id لأنه داخل في التوقيع (merchant_order_id مش داخل)
  const paymobOrderId = String(obj.order?.id ?? '');
  if (!paymobOrderId) return new Response('no order id', { status: 400 });
  const { data: pending, error: findError } = await admin
    .from('pending_payments').select('*').eq('paymob_order_id', paymobOrderId).maybeSingle();
  if (findError) {
    console.error('order lookup failed', findError.message);
    return new Response('lookup failed', { status: 500 });
  }
  if (!pending) {
    console.error('No pending payment found for order', paymobOrderId);
    return new Response('order not found', { status: 200 });
  }

  // 3) استرجاع أو إلغاء: وقّف التذكرة
  if (obj.is_refunded === true || obj.is_voided === true) {
    const isSub = pending.product === 'subscription';
    const now = new Date().toISOString();
    const { error: cancelError } = await admin
      .from(isSub ? 'subscriptions' : 'tickets')
      .update(isSub ? { expires_at: now } : { exp: now })
      .eq('id', pending.ticket_id);
    if (cancelError) return new Response('cancel failed', { status: 500 });
    const { error: markError } = await admin
      .from('pending_payments').update({ status: 'failed' }).eq('ticket_id', pending.ticket_id);
    if (markError) return new Response('cancel failed', { status: 500 });
    return new Response('cancelled', { status: 200 });
  }

  // مهتمين بالدفع الناجح بس
  if (obj.success !== true || obj.pending === true) {
    return new Response('not a successful payment', { status: 200 });
  }

  // 4) اتأكد إن المبلغ المدفوع هو السعر المطلوب
  if (Number(obj.amount_cents) !== pending.fare * 100) {
    console.error('Amount mismatch', obj.amount_cents, pending.fare);
    return new Response('amount mismatch', { status: 400 });
  }

  // 5) علّم الطلب "paid" مرة واحدة بس (لو الـ webhook اتبعت مرتين)
  const { data: claimed } = await admin
    .from('pending_payments')
    .update({ status: 'paid' })
    .eq('ticket_id', pending.ticket_id)
    .eq('status', 'pending')
    .select('ticket_id');
  if (!claimed?.length) return new Response('already processed', { status: 200 });

  // 6) اشتراك؟ افتحه برصيد رحلات وتاريخ انتهاء
  if (pending.product === 'subscription') {
    const cfg = subscriptionPlans[String(pending.plan)];
    if (!cfg || pending.zone === null || pending.zone === undefined) {
      console.error('bad subscription order', pending.ticket_id, pending.plan, pending.zone);
      await admin.from('pending_payments').update({ status: 'pending' }).eq('ticket_id', pending.ticket_id);
      return new Response('bad subscription order', { status: 500 });
    }

    const { error: subError } = await admin.from('subscriptions').insert({
      id: pending.ticket_id,
      user_id: pending.user_id,
      plan: pending.plan,
      zone: pending.zone,
      holder_name: pending.rider_name,
      trips_total: cfg.trips,
      fare: pending.fare,
      pay: pending.pay,
      expires_at: new Date(Date.now() + cfg.days * 24 * 60 * 60 * 1000).toISOString(),
    });
    // 23505 = الاشتراك اتسجّل قبل كده، يبقى مفيش مشكلة
    if (subError && subError.code !== '23505') {
      console.error('subscription insert failed', subError.message);
      await admin.from('pending_payments').update({ status: 'pending' }).eq('ticket_id', pending.ticket_id);
      return new Response('insert failed', { status: 500 });
    }
    return new Response('ok', { status: 200 });
  }

  // 7) تذكرة عادية: احفظها
  // حجز مسبق: valid_from / valid_until جايين من الطلب. لو مفيش، التذكرة صالحة ساعتين من الدفع زي الأول.
  const { error } = await admin.from('tickets').insert({
    id: pending.ticket_id,
    user_id: pending.user_id,
    rider_name: pending.rider_name,
    from_station: pending.from_station,
    to_station: pending.to_station,
    fare: pending.fare,
    stops: pending.stops,
    pay: pending.pay,
    kind: pending.kind,
    passengers: pending.passengers,
    line: pending.line,
    valid_from: pending.valid_from ?? null,
    exp: pending.valid_until ?? new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString(),
  });
  if (error) {
    console.error('ticket insert failed', error.message);
    await admin.from('pending_payments').update({ status: 'pending' }).eq('ticket_id', pending.ticket_id);
    return new Response('insert failed', { status: 500 });
  }

  return new Response('ok', { status: 200 });
});