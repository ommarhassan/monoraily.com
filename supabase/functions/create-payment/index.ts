import { createClient } from 'npm:@supabase/supabase-js@2';

// ---------- CORS ----------
const ALLOWED_ORIGINS = ['https://ommarhassan.github.io', 'http://localhost:5173'];
const RETURN_URL = 'https://ommarhassan.github.io/monoraily.com/';
const WEBHOOK_URL = `${Deno.env.get('SUPABASE_URL')}/functions/v1/paymob-webhook`;
const MAX_PASSENGERS = 7;

const corsHeaders = (req: Request) => {
  const origin = req.headers.get('origin') ?? '';
  return {
    'Access-Control-Allow-Origin': ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0],
    'Access-Control-Allow-Headers': 'authorization, apikey, content-type, x-client-info',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    Vary: 'Origin',
  };
};

// ---------- الأسعار (نفس src/data/fares.ts) ----------
type TicketKind = 'full' | 'half';
const fareZones = [
  { maxStops: 5, full: 20, half: 10 },
  { maxStops: 10, full: 40, half: 20 },
  { maxStops: 15, full: 55, half: 30 },
  { maxStops: Infinity, full: 80, half: 40 },
];
const fareForStops = (stops: number, kind: TicketKind) =>
  (fareZones.find((z) => stops <= z.maxStops) ?? fareZones[fareZones.length - 1])[kind];

// ---------- الاشتراكات (نفس subscriptions في src/data/fares.ts) ----------
const subscriptionPlans: Record<string, { trips: number; days: number; prices: number[] }> = {
  weekly: { trips: 14, days: 14, prices: [140, 280, 385, 560] },
  monthly: { trips: 60, days: 60, prices: [600, 1200, 1650, 2400] },
  quarterly: { trips: 180, days: 180, prices: [1800, 3600, 4950, 7200] },
};

// ---------- المحطات (نفس src/data/network.ts) ----------
const lines: { id: string; stations: string[] }[] = [
  {
    id: 'east-nile',
    stations: [
      'الاستاد', 'هشام بركات', 'جامعة الأزهر', 'الحي السابع', 'المشير أحمد إسماعيل',
      'جيهان السادات', 'المشير طنطاوي', 'وان ناينتي', 'المستشفى الجوي', 'النرجس',
      'المستثمرين', 'اللوتس', 'جولدن سكوير', 'بيت الوطن', 'مسجد الفتاح العليم',
      'الحي R1', 'الحي R2', 'حي المال والأعمال', 'مدينة الفنون والثقافة',
      'الحي الحكومي', 'مسجد مصر', 'مدينة العدالة',
    ],
  },
];

function routeBetween(from: string, to: string): { line: string; stops: number } | null {
  if (from === to) return null;
  for (const line of lines) {
    const a = line.stations.indexOf(from);
    const b = line.stations.indexOf(to);
    if (a !== -1 && b !== -1) return { line: line.id, stops: Math.abs(a - b) };
  }
  return null;
}

const randomHex = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(10)), (x) => x.toString(16).padStart(2, '0'))
    .join('')
    .toUpperCase();
const newTicketId = () => 'MN-' + randomHex();
const newSubscriptionId = () => 'SUB-' + randomHex();

// ---------- الحجز المسبق (التواريخ بتوقيت القاهرة) ----------
const MAX_ADVANCE_DAYS = 15;
const cairoDateFmt = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Africa/Cairo', year: 'numeric', month: '2-digit', day: '2-digit',
});
const cairoDateOf = (d: Date) => cairoDateFmt.format(d); // YYYY-MM-DD

const addDays = (dateStr: string, days: number) => {
  const [y, m, d] = dateStr.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
};

/** أول لحظة في اليوم ده بتوقيت القاهرة (بيراعي التوقيت الصيفي). */
const cairoDayStart = (dateStr: string): Date => {
  const [y, m, d] = dateStr.split('-').map(Number);
  const candidates = [3, 2]
    .map((offset) => new Date(Date.UTC(y, m - 1, d, -offset)))
    .filter((c) => cairoDateOf(c) === dateStr)
    .sort((a, b) => a.getTime() - b.getTime());
  return candidates[0] ?? new Date(Date.UTC(y, m - 1, d, -2));
};

// ---------- Handler ----------
Deno.serve(async (req) => {
  const headers = { ...corsHeaders(req), 'Content-Type': 'application/json' };
  const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers });

  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders(req) });
  if (req.method !== 'POST') return reply({ error: 'Method not allowed' }, 405);

  const admin = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);

  // 1) مين اليوزر؟
  const token = (req.headers.get('Authorization') ?? '').replace('Bearer ', '');
  const { data: userData, error: userError } = await admin.auth.getUser(token);
  if (userError || !userData.user) return reply({ error: 'Not signed in' }, 401);
  const user = userData.user;

  // 2) المدخلات (السعر والـ stops بيتحسبوا على السيرفر مش من العميل)
  let input: {
    product?: string; name?: string; from?: string; to?: string; kind?: string;
    passengers?: number; plan?: string; zone?: number; date?: string;
  };
  try {
    input = await req.json();
  } catch {
    return reply({ error: 'Invalid JSON' }, 400);
  }
  const product = input.product === 'subscription' ? 'subscription' : 'ticket';
  const name = String(input.name ?? '').trim().slice(0, 80);
  if (!name) return reply({ error: 'Invalid ticket data' }, 400);

  // 3) جهّز الطلب حسب النوع
  let orderId: string;
  let fare: number;
  let row: Record<string, unknown>;
  let itemName: string;
  let itemDescription: string;
  let extra: Record<string, unknown>;

  if (product === 'subscription') {
    const plan = String(input.plan ?? '');
    const zone = Number(input.zone);
    const cfg = subscriptionPlans[plan];
    if (!cfg || !Number.isInteger(zone) || zone < 0 || zone > 3) {
      return reply({ error: 'Invalid subscription data' }, 400);
    }
    orderId = newSubscriptionId();
    fare = cfg.prices[zone];
    // أعمدة التذاكر بنملاها بقيم محايدة عشان لو فيها NOT NULL
    row = {
      plan, zone,
      from_station: '-', to_station: '-', stops: 0,
      kind: 'full', passengers: 1, line: 'east-nile',
    };
    itemName = `MonoGo ${plan} subscription`;
    itemDescription = `${cfg.trips} trips, zone ${zone + 1}`;
    extra = { plan, zone, trips: cfg.trips };
  } else {
    const from = String(input.from ?? '').trim().slice(0, 80);
    const to = String(input.to ?? '').trim().slice(0, 80);
    const kind: TicketKind | null = input.kind === 'half' ? 'half' : input.kind === 'full' ? 'full' : null;
    const passengers = input.passengers === undefined ? 1 : Number(input.passengers);
    if (!kind || !Number.isInteger(passengers) || passengers < 1 || passengers > MAX_PASSENGERS) {
      return reply({ error: 'Invalid ticket data' }, 400);
    }

    // المحطات لازم تكون موجودة وعلى نفس الخط
    const route = routeBetween(from, to);
    if (!route) return reply({ error: 'Unknown or unconnected stations' }, 400);

    // حجز مسبق: تاريخ اختياري (YYYY-MM-DD بتوقيت القاهرة)، من النهارده لحد ١٥ يوم
    const todayCairo = cairoDateOf(new Date());
    let travelDay = todayCairo;
    let advance: { valid_from: string; valid_until: string } | null = null;
    if (input.date) {
      const date = String(input.date);
      if (
        !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
        addDays(date, 0) !== date ||
        date < todayCairo ||
        date > addDays(todayCairo, MAX_ADVANCE_DAYS)
      ) {
        return reply({ error: 'invalid_date' }, 400);
      }
      travelDay = date;
      if (date > todayCairo) {
        advance = {
          valid_from: cairoDayStart(date).toISOString(),
          valid_until: cairoDayStart(addDays(date, 1)).toISOString(),
        };
      }
    }

    // نصف التذكرة: لازم توثيق ساري، وراكب واحد بس
    if (kind === 'half') {
      if (passengers !== 1) return reply({ error: 'half_single_passenger' }, 400);
      const { data: profile } = await admin
        .from('profiles')
        .select('verified_category, verified_until')
        .eq('id', user.id)
        .maybeSingle();
      const today = travelDay; // التوثيق لازم يكون ساري في يوم السفر
      if (!profile?.verified_category || !profile.verified_until || profile.verified_until < today) {
        return reply({ error: 'half_requires_verification' }, 403);
      }
    }

    orderId = newTicketId();
    fare = fareForStops(route.stops, kind) * passengers;
    row = {
      from_station: from, to_station: to, stops: route.stops,
      kind, passengers, line: route.line,
      ...(advance ?? {}),
    };
    itemName = `${from} → ${to}`;
    itemDescription = `MonoGo ticket x${passengers}`;
    extra = { stops: route.stops };
  }

  // حد أقصى ١٠ طلبات دفع في الساعة لكل مستخدم
  const since = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  const { count } = await admin
    .from('pending_payments')
    .select('id', { count: 'exact', head: true })
    .eq('user_id', user.id)
    .gte('created_at', since);
  if ((count ?? 0) >= 10) return reply({ error: 'too_many' }, 429);

  // 4) سجّل الطلب كـ pending
  const { error: insertError } = await admin.from('pending_payments').insert({
    user_id: user.id,
    ticket_id: orderId,
    rider_name: name,
    fare,
    pay: 'Paymob (Test)',
    product,
    ...row,
  });
  if (insertError) {
    console.error('order insert failed', insertError.message);
    return reply({ error: 'Could not create order' }, 500);
  }

  // 5) كلّم Paymob
  const [firstName, ...rest] = name.split(' ');
  const billing = {
    first_name: firstName || 'NA',
    last_name: rest.join(' ') || 'NA',
    email: user.email ?? 'test@example.com',
    phone_number: '+201000000000',
    apartment: 'NA', floor: 'NA', street: 'NA', building: 'NA',
    city: 'Cairo', country: 'EG', state: 'Cairo',
  };

  const paymobRes = await fetch('https://accept.paymob.com/v1/intention/', {
    method: 'POST',
    headers: {
      Authorization: `Token ${Deno.env.get('PAYMOB_SECRET_KEY')}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      amount: fare * 100, // بالقروش
      currency: 'EGP',
      payment_methods: [Number(Deno.env.get('PAYMOB_INTEGRATION_ID'))],
      items: [{ name: itemName, amount: fare * 100, description: itemDescription, quantity: 1 }],
      billing_data: billing,
      special_reference: orderId,
      notification_url: WEBHOOK_URL,
      redirection_url: `${RETURN_URL}?paid=${orderId}`,
    }),
  });

  const paymob = await paymobRes.json().catch(() => ({}));
  if (!paymobRes.ok || !paymob.client_secret) {
    await admin.from('pending_payments').update({ status: 'failed' }).eq('ticket_id', orderId);
    console.error('Paymob error', paymobRes.status, JSON.stringify(paymob));
    return reply({ error: 'Payment provider error' }, 502);
  }

  // الـ webhook بيلاقي الطلب بالرقم ده، فلازم يتخزن
  const { error: linkError } = await admin
    .from('pending_payments')
    .update({ paymob_order_id: String(paymob.intention_order_id ?? '') })
    .eq('ticket_id', orderId);
  if (!paymob.intention_order_id || linkError) {
    console.error('could not link Paymob order', linkError?.message);
    return reply({ error: 'Payment provider error' }, 502);
  }

  const checkoutUrl =
    `https://accept.paymob.com/unifiedcheckout/?publicKey=${Deno.env.get('PAYMOB_PUBLIC_KEY')}` +
    `&clientSecret=${paymob.client_secret}`;

  return reply({ checkout_url: checkoutUrl, ticket_id: orderId, fare, product, ...extra });
});