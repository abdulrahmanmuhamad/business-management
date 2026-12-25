"use client";

import { passkeyClient } from "@better-auth/passkey/client";
import { createAuthClient } from "better-auth/react";
import { emailOTPClient } from "better-auth/client/plugins";

export const authClient = createAuthClient({
  plugins: [emailOTPClient(), passkeyClient()]
});

/**
 * For every new passkey: asks for the "prf" ability, so it can also open the person's private chat on a new phone. It gives
 * no secret at registration, and the passkey client drops the browser's extension results before it writes to the server.
 */
export const PASSKEY_EXTENSIONS: object = { prf: {} };
