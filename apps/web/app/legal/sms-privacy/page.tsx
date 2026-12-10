import Link from 'next/link';
import '../legal.css';
export const dynamic = 'force-dynamic';
export const metadata = { title: 'Fuel Hub SMS privacy' };
export default function SmsPrivacy() {
  const support = process.env.SMS_SUPPORT_EMAIL ?? 'syn2velis@gmail.com';
  return <main className="legal"><h1>Fuel Hub SMS privacy</h1>
    <p>This notice covers the optional Fuel Hub license reminder SMS program. {process.env.LICENSE_SMS_ENABLED === 'true' ? `The program operator is ${process.env.SMS_BUSINESS_LEGAL_NAME}.` : 'The planned operator is AMI Tech Solutions; business formation and messaging registration are in progress. SMS enrollment is unavailable.'}</p>
    <h2>Information we use</h2><p>We use the phone number you enter, ownership verification, your consent and opt-out records, the licenses you are selected to receive reminders for, and message delivery identifiers and outcomes. Verification codes expire and their plaintext is not stored. Phone numbers are not included in the per-license recipient list.</p>
    <h2>Why and with whom</h2><p>We use this information to verify your phone, deliver reminders you choose, honor opt-outs and diagnose delivery problems. Telnyx and mobile carriers process the destination phone number, sender, message text and delivery information to provide these services. Reminder texts contain a sign-in link; license details remain behind app authentication.</p>
    <p>Mobile information, SMS opt-in data and consent will not be sold or shared with third parties or affiliates for marketing or promotional purposes. Service providers may process the information only as needed to operate this messaging service.</p>
    <h2>Your choices and records</h2><p>SMS is optional. Reply STOP to opt out of this sender or turn off SMS for the selected business in the app. Consent and delivery history are retained as business records for support, accountability and applicable obligations. Contact us about access, correction or deletion requests at <a href={`mailto:${support}`}>{support}</a>.</p>
    <p><a href="/legal/sms-terms">SMS terms</a> · <a href="/legal/privacy">Existing app privacy policy</a> · <Link href="/">Back to the app</Link></p>
  </main>;
}
