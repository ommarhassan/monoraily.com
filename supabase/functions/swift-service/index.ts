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

// ---------- Ticket signing ----------
const enc = new TextEncoder();

const toB64Url = (buf: ArrayBuffer) =>
  btoa(String.fromCharCode(...new Uint8Array(buf)))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');

async function getKey() {
  const secret = Deno.env.get('TICKET_SIGNING_SECRET');
  if (!secret || secret.length < 32) throw new Error('TICKET_SIGNING_SECRET missing or too short');
  return crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
}

/** QR token: `<ticketId>.<signature>`. Carries no personal data. */
async function signTicket(ticketId: string) {
  const sig = await crypto.subtle.sign('HMAC', await getKey(), enc.encode(ticketId));
  return `${ticketId}.${toB64Url(sig)}`;
}

// ---------- Handler ----------
Deno.serve(async (req) => {
  const reply = jsonReply(req);

  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders(req) });
  if (req.method !== 'POST') return reply({ error: 'Method not allowed' }, 405);

  const admin = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);

  const token = (req.headers.get('Authorization') ?? '').replace('Bearer ', '');
  const { data: userData, error: userError } = await admin.auth.getUser(token);
  if (userError || !userData.user) return reply({ error: 'Not signed in' }, 401);

  const body = await req.json().catch(() => ({}));
  const ticketId = typeof body?.ticket_id === 'string' ? body.ticket_id.slice(0, 64) : '';
  if (!ticketId) return reply({ error: 'Invalid ticket' }, 400);

  // التذكرة (أو الاشتراك لو الرقم بيبدأ بـ SUB-) لازم تكون بتاعت اليوزر ده بالذات
  const table = ticketId.startsWith('SUB-') ? 'subscriptions' : 'tickets';
  const { data: ticket } = await admin
    .from(table)
    .select('id')
    .eq('id', ticketId)
    .eq('user_id', userData.user.id)
    .maybeSingle();
  if (!ticket) return reply({ error: 'Ticket not found' }, 404);

  return reply({ token: await signTicket(ticket.id) });
});