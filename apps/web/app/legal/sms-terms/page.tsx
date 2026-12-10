import Link from 'next/link';
import '../legal.css';
export const dynamic = 'force-dynamic';
export const metadata = { title: 'Fuel Hub SMS terms' };
export default function SmsTerms() {
  const available = process.env.LICENSE_SMS_ENABLED === 'true';
  const support = process.env.SMS_SUPPORT_EMAIL ?? 'syn2velis@gmail.com';
  return <main className="legal"><h1>Fuel Hub SMS terms</h1>
    {!available && <p>SMS enrollment is currently unavailable. This program is being prepared for registration.</p>}
    <p>Fuel Hub license reminders {available ? `are operated by ${process.env.SMS_BUSINESS_LEGAL_NAME}.` : 'will be operated by AMI Tech Solutions after business formation and messaging registration are complete.'}</p>
    <h2>Messages you choose</h2><p>By selecting the separate SMS consent checkbox, requesting a code and verifying your own phone, you agree to receive Fuel Hub verification codes and license renewal reminders. SMS consent is optional and is not a condition of purchasing or using the service. Email and app reminders remain available.</p>
    <p>Message frequency varies: up to three reminder occasions per license renewal, plus verification codes you request. Authorized users choose the reminder dates and recipients for each license. No marketing messages are included. Message and data rates may apply.</p>
    <h2>Stop or get help</h2><p>Reply STOP to stop texts from this sender. You can also turn off your SMS reminders in the app. Turning off SMS in the app applies to the currently selected business; STOP applies to this sender across businesses. Reply HELP for help or email <a href={`mailto:${support}`}>{support}</a>.</p>
    <p>After STOP, rejoining requires fresh consent and phone verification in the app. You may also need to reply START to remove the carrier/provider block; START alone does not restore app consent.</p>
    <h2>Delivery</h2><p>Delivery depends on your mobile provider and is not guaranteed. Carriers are not liable for delayed or undelivered messages. Keep track of license deadlines independently.</p>
    <p>See our <a href="/legal/sms-privacy">SMS privacy notice</a>. <Link href="/">Back to the app</Link></p>
  </main>;
}
