'use client';
import { discardAllUnsaved } from '../form-session';
import { forgetSharedPhoneKeys } from '../../lib/message-keys';
import { forgetReplies } from './reply-target';
import { forgetDrafts } from './saved-draft';
import { forgetSeen } from './seen';
import { forgetUnread } from './unread';

/**
 * Sign-out: nothing of one person's Messages stays in this tab for the next one. Keys kept in memory (a shared phone),
 * unsent words (also the ones kept on the phone), what was read, and the unread count. Opened messages live only in the chat on screen, which goes away with
 * the full page load that must follow this.
 */
export async function forgetMessages(): Promise<void> { forgetSharedPhoneKeys(); forgetReplies(); forgetSeen(); forgetUnread(); discardAllUnsaved(); await forgetDrafts(); }
