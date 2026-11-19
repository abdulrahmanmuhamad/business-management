import { captureAllowed, sendResendEmail } from "./otp-transport";

/**
 * Owner, 18 Nov 2026: the private invitation link is emailed to the invited person when the invitation is created,
 * so nobody has to copy and forward it (a manager once forgot to). The link is built from the same origin that
 * serves the sign-in, and the send never fails the invitation: when it cannot be delivered the caller reports it and
 * the creator copies the link as before.
 */
interface CapturedInvitation { readonly link: string; readonly capturedAt: number }
const captured = new Map<string, CapturedInvitation>();

const roleLabel: Readonly<Record<string, string>> = { employee: "an employee", manager: "a manager", partner: "a partner", accountant: "their accountant (view and download only)" };

export function invitationLink(redeemPath: string): string | undefined {
  try {
    const origin = new URL(process.env.BETTER_AUTH_URL ?? "").origin;
    return new URL(redeemPath, origin).toString();
  } catch { return undefined; }
}

export function invitationEmailText(input: { readonly inviterName: string; readonly role: string; readonly link: string; readonly expiresInHours: number }): string {
  const inviter = input.inviterName.replace(/[\u0000-\u001f\u007f]/gu, " ").trim().slice(0, 80) || "Your manager";
  return `${inviter} invited you to join Business Management as ${roleLabel[input.role] ?? "a team member"}.\n\n` +
    `Open this private link to accept the invitation and finish setting up your account:\n${input.link}\n\n` +
    `The link expires in ${input.expiresInHours} hours. It is meant for you only, so please don't forward it. ` +
    `If you weren't expecting this, ignore this email: nothing happens unless the link is opened.`;
}

/** Returns true only when the message was handed to the mail provider (or captured in a test environment). */
export async function sendInvitationEmail(input: {
  readonly email: string; readonly role: string; readonly redeemPath: string; readonly expiresInHours: number; readonly inviterName: string;
}): Promise<boolean> {
  const link = invitationLink(input.redeemPath);
  if (link === undefined) return false;
  const mode = process.env.AUTH_MAIL_MODE ?? "";
  if (mode === "capture" && captureAllowed()) { captured.set(input.email.trim().toLowerCase(), { link, capturedAt: Date.now() }); return true; }
  if (mode !== "external") return false;
  try {
    await sendResendEmail({
      to: input.email.trim().toLowerCase(),
      subject: "You're invited to Business Management",
      text: invitationEmailText({ inviterName: input.inviterName, role: input.role, link, expiresInHours: input.expiresInHours }),
      from: process.env.AUTH_MAIL_FROM ?? "",
      apiKey: process.env.RESEND_API_KEY ?? ""
    });
    return true;
  } catch { return false; }
}

export function readCapturedInvitation(email: string): CapturedInvitation | undefined {
  if (!captureAllowed() || (process.env.AUTH_MAIL_MODE ?? "") !== "capture") return undefined;
  return captured.get(email.trim().toLowerCase());
}
