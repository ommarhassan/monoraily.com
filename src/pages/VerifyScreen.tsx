import { useEffect, useState } from 'react';
import { brand } from '../config/brand';
import { scanAtGate, verdictDetail, type Verdict } from '../lib/ticketing';

/** Opened when staff scan a QR with a phone camera. Nothing is consumed until the staff member confirms. */
export default function VerifyScreen({ token }: { token: string }) {
  const [verdict, setVerdict] = useState<Verdict | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    void scanAtGate(token, 'check').then(setVerdict);
  }, [token]);

  const confirm = async () => {
    setBusy(true);
    setVerdict(await scanAtGate(token, 'consume'));
    setConfirmed(true);
    setBusy(false);
  };

  const state = verdict ? (verdict.ok ? 'ok' : 'no') : 'idle';
  const title = !verdict
    ? 'جاري التحقق…'
    : !verdict.ok
      ? `مرفوض: ${verdict.message}`
      : confirmed
        ? 'تم التحقق ✓ اتفضل'
        : 'صالحة، أكّد الدخول';

  let detail = '';
  if (verdict?.ok) {
    // In "check" mode nothing was consumed yet, so show the entry that is about to be used.
    detail = verdictDetail(
      verdict.type === 'ticket' && !confirmed ? { ...verdict, entriesUsed: verdict.entriesUsed + 1 } : verdict,
    );
  } else if (verdict) {
    detail = 'البوابة فضلت مقفولة.';
  }

  return (
    <div className="verify-screen" dir="rtl">
      <div className={`gate-card ${state}`} aria-live="polite">
        <div className="gate-doors">
          <i />
          <i />
        </div>
        <h2>{title}</h2>
        <p>{detail}</p>
        <div className="gate-actions">
          {verdict?.ok && !confirmed && (
            <button className="dark-button" disabled={busy} onClick={confirm}>
              تأكيد الدخول
            </button>
          )}
          <a className="outline-button" href={window.location.pathname}>
            الرجوع لـ {brand.name}
          </a>
        </div>
      </div>
    </div>
  );
}
