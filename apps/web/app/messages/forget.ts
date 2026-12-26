'use client';
import { discardAllUnsaved } from '../form-session';
import { forgetSharedPhoneKeys } from '../../lib/message-keys';
import { forgetPrivateDrafts } from './private-draft';
import { forgetReplies } from './reply-target';
import { forgetSeen } from './seen';
import { forgetUnread } from './unread';

/**
 * Sign-out: nothing of one person's Messages stays in this tab for the next one. Keys kept in memory (a shared phone),
 * unsent words, what was read, and the unread count. Opened messages live only in the chat on screen, which goes away with
 * the full page load that must follow this.
 */
export function forgetMessages(): void { forgetSharedPhoneKeys(); forgetPrivateDrafts(); forgetReplies(); forgetSeen(); forgetUnread(); discardAllUnsaved(); }
