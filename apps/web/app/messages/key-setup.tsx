'use client';
import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { addPasskeyUnlock, MessageKeysError, passkeyUnlockSupported, replaceRecoveryCode, serverKeyState, setUpPrivateChat, startAgain, unlockWithCode, unlockWithPasskey, forgetDevice, type PrivateChatSetup } from '../../lib/message-keys';
import { MessageCryptoError, normalizeRecoveryCode, recoveryCodeGroups, recoveryGroupMatches } from '../../lib/message-crypto';
import { confirmWithPasskey } from '../module-client-utils';
import { ModalDialog } from '../modal-dialog';
import { useToast } from '../toast';
import { useConfirm } from '../confirm-dialog';
import { twoGroups } from './model';

/** Key problems already carry plain words; anything else gets one plain sentence. Never the code or a key. */
const problemText = (error: unknown) => error instanceof MessageKeysError || error instanceof MessageCryptoError ? error.message : 'Something went wrong. Try again.';
/** The server may ask for a fresh passkey sign-in before a key change: ask once, then do the same step again. */
async function withPasskey<T>(work: () => Promise<T>): Promise<T> {
  try { return await work(); } catch (error) {
    if (!(error instanceof MessageKeysError) || error.code !== 'PASSKEY_REQUIRED' || !(await confirmWithPasskey()).ok) throw error;
    return await work();
  }
}
const randomNumber = () => (crypto.getRandomValues(new Uint32Array(1))[0] ?? 0) / 2 ** 32;

function Step({ number, of, title, children }: { readonly number: number; readonly of: number; readonly title: string; readonly children: ReactNode }) {
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => { heading.current?.focus({ preventScroll: true }); heading.current?.scrollIntoView?.({ block: 'nearest' }); }, []);
  return <section className="msg-card msg-setup"><p className="msg-note">Step {number} of {of}</p><h2 ref={heading} tabIndex={-1}>{title}</h2>{children}</section>;
}
function Problem({ text }: { readonly text: string }) { return text === '' ? null : <p role="alert" className="msg-problem">{text}</p>; }
/** What private chat cannot do, one press away wherever it says who can read. */
export function Limits() {
  return <details><summary>What this does not hide</summary><ul>
    <li>The system still knows who you chat with, and when.</li><li>The other person can show your messages to someone else.</li>
    <li>Anyone holding your unlocked phone can read them.</li><li>A deleted message can stay locked inside backups for a while.</li>
    <li>This app comes from our server. Someone who secretly changed the app, or swapped a security key before your first message, could get around this. Comparing the security number in person rules out a swapped key.</li></ul></details>;
}
function PhoneChoice({ shared, onChange }: { readonly shared: boolean | null; readonly onChange: (shared: boolean) => void }) {
  const name = useId();
  return <fieldset className="msg-choices"><legend className="visually-hidden">Whose phone is this?</legend>
    <label><input type="radio" name={name} checked={shared === false} onChange={() => onChange(false)} /><span><strong>This is my own phone</strong><small>Private chats open here without a code.</small></span></label>
    <label><input type="radio" name={name} checked={shared === true} onChange={() => onChange(true)} /><span><strong>This is a shared phone</strong><small>Nothing is kept on it. You need your code or passkey each time you open private chat.</small></span></label></fieldset>;
}
function CodeBox({ code }: { readonly code: string }) {
  const [copied, setCopied] = useState('');
  return <><ol className="msg-code" aria-label="Your recovery code">{recoveryCodeGroups(code).map((group, at) => <li key={at}><small>{at + 1}</small><code>{group}</code></li>)}</ol>
    <button type="button" className="module-button module-button--secondary" onClick={() => void navigator.clipboard.writeText(code).then(() => setCopied('Copied. Paste it somewhere only you can open.'), () => setCopied('It could not be copied. Write it down.'))}>Copy code</button>
    <p role="status" className="msg-note">{copied}</p></>;
}
/** Type back two groups before anything is finished. */
function TypeBack({ code, busy, problem, button, onDone, onBack }: { readonly code: string; readonly busy: boolean; readonly problem: string; readonly button: string; readonly onDone: () => void; readonly onBack: () => void }) {
  const [asked] = useState(() => twoGroups(randomNumber)), [typed, setTyped] = useState(['', '']), [wrong, setWrong] = useState('');
  function check(event: FormEvent) {
    event.preventDefault();
    const bad = asked.filter((group, at) => !recoveryGroupMatches(code, group, typed[at] ?? ''));
    if (bad.length > 0) { setWrong(`Group ${bad.map(group => group + 1).join(' and group ')} ${bad.length === 1 ? 'does' : 'do'} not match. Look at the code you saved.`); return; }
    setWrong(''); onDone();
  }
  return <form className="msg-form" onSubmit={check}>
    <p>Type these two groups from the code you saved.</p>
    <div className="msg-two">{asked.map((group, at) => <label key={group} className="form-field">Group {group + 1}<input value={typed[at]} maxLength={6} autoComplete="off" autoCapitalize="characters" spellCheck={false} inputMode="text"
      onChange={event => { const value = event.target.value; setTyped(now => now.map((old, index) => index === at ? value : old)); }} /></label>)}</div>
    <Problem text={wrong || problem} />
    <div className="msg-actions"><button type="submit" className="module-button" disabled={busy}>{busy ? 'Finishing…' : button}</button>
      <button type="button" className="module-button module-button--secondary" disabled={busy} onClick={onBack}>See the code again</button></div></form>;
}
const Warning = ({ shared }: { readonly shared: boolean }) => <p className="module-message module-message--warning">Write this code down or keep it somewhere only you can open. Without the code{shared ? ' or your passkey' : ', your passkey or this phone'}, nobody can bring your old messages back. Not your manager, not the owner, not support.</p>;

/** The first use of private chat, and "Start again" with a new key. `onSaved` fires once the key is saved, `onDone` at the end. */
export function KeySetup({ userId, again = false, onSaved, onDone, onConflict, onCancel }: { readonly userId: string; readonly again?: boolean; readonly onCancel?: (() => void) | undefined; readonly onSaved: () => void; readonly onDone: () => void; readonly onConflict: () => void }) {
  const [step, setStep] = useState<'what' | 'phone' | 'code' | 'check' | 'passkey'>('what'), [shared, setShared] = useState<boolean | null>(null), [code, setCode] = useState('');
  const [busy, setBusy] = useState(false), [problem, setProblem] = useState(''), [passkeys, setPasskeys] = useState(false), [notKept, setNotKept] = useState(false);
  const setup = useRef<PrivateChatSetup | null>(null);
  useEffect(() => { let live = true; void passkeyUnlockSupported().then(value => { if (live) setPasskeys(value); }); return () => { live = false; }; }, []);
  const of = passkeys ? 5 : 4;
  async function run(work: () => Promise<void>) {
    if (busy) return;
    setBusy(true); setProblem('');
    try { await withPasskey(work); } catch (error) { setProblem(problemText(error)); if (error instanceof MessageKeysError && error.code === 'CONFLICT') onConflict(); } finally { setBusy(false); }
  }
  if (step === 'what') return <Step key="what" number={1} of={of} title={again ? 'Start private chat again' : 'Set up private chat'}>
    <p>Only you and the other person can read a private chat. Managers can&rsquo;t. The owner can&rsquo;t. Support can&rsquo;t.</p>
    {again && <p className="module-message module-message--warning">Your old private messages will not open on any new phone. The other person keeps theirs.</p>}
    <Limits />
    <button type="button" className="module-button" onClick={() => setStep('phone')}>Continue</button>
    {onCancel !== undefined && <button type="button" className="module-button module-button--secondary" onClick={onCancel}>Cancel</button>}</Step>;
  if (step === 'phone') return <Step key="phone" number={2} of={of} title="Whose phone is this?">
    <PhoneChoice shared={shared} onChange={setShared} /><Problem text={problem} />
    <button type="button" className="module-button" disabled={shared === null || busy} onClick={() => void run(async () => {
      setup.current = (again ? startAgain : setUpPrivateChat)({ userId, sharedPhone: shared === true, usePasskey: false });
      setCode((await setup.current.prepare()).code); setStep('code');
    })}>{busy ? 'Making your code…' : 'Continue'}</button></Step>;
  if (step === 'code') return <Step key="code" number={3} of={of} title="Save your recovery code">
    <p>This code opens your old messages on a new phone.</p><CodeBox code={code} /><Warning shared={shared === true} />
    <button type="button" className="module-button" onClick={() => { setProblem(''); setStep('check'); }}>I saved it</button></Step>;
  if (step === 'check') return <Step key="check" number={4} of={of} title="Check your code">
    <TypeBack code={code} busy={busy} problem={problem} button="Finish" onBack={() => setStep('code')} onDone={() => void run(async () => {
      const kept = await setup.current?.confirm();
      if (kept === undefined) return;
      onSaved(); setNotKept(!kept.stored && shared === false);
      if (passkeys || (!kept.stored && shared === false)) setStep('passkey'); else { setCode(''); onDone(); }
    })} /></Step>;
  return <Step key="passkey" number={5} of={5} title={passkeys ? 'Also open with your passkey' : 'Private chat is ready'}>
    {notKept && <p className="module-message module-message--warning">This browser would not keep your key. You will need your code each time you open private chat here.</p>}
    {passkeys && <p><strong>We recommend this.</strong> If you ever lose the code, your fingerprint or face can still open your old messages, on any phone that has your passkey. Keep the code anyway.</p>}
    <Problem text={problem} /><div className="msg-actions">
      {passkeys && <button type="button" className="module-button" disabled={busy} onClick={() => void run(async () => { await addPasskeyUnlock({ userId, code }); setCode(''); onDone(); })}>{busy ? 'Waiting for your passkey…' : 'Also open with my passkey'}</button>}
      <button type="button" className={`module-button${passkeys ? ' module-button--secondary' : ''}`} disabled={busy} onClick={() => { setCode(''); onDone(); }}>{passkeys ? 'Not now' : 'Continue'}</button></div></Step>;
}

/** Said wherever this phone holds only an older key. */
export function StartedAgain() {
  return <p className="module-message module-message--warning"><strong>Private chat was started again on another device.</strong> If that was not you, someone may be using your email account: check it now, and tell the owner.</p>;
}
/** A new phone: the passkey or the code brings every old message back. */
export function KeyUnlock({ userId, older = false, onDone, onStartAgain }: {
  /** This phone still holds an older key. */ readonly older?: boolean; readonly userId: string; readonly onDone: () => void; readonly onStartAgain: () => void }) {
  const [shared, setShared] = useState<boolean | null>(null), [code, setCode] = useState(''), [busy, setBusy] = useState<'code' | 'passkey' | null>(null), [problem, setProblem] = useState(''), [passkey, setPasskey] = useState(false);
  const toast = useToast();
  useEffect(() => {
    let live = true;
    void Promise.all([passkeyUnlockSupported(), serverKeyState(userId)]).then(([supported, state]) => { if (live) setPasskey(supported && state.wraps.some(wrap => wrap.kind === 'passkey')); }, () => undefined);
    return () => { live = false; };
  }, [userId]);
  async function open(kind: 'code' | 'passkey') {
    if (busy !== null) return;
    if (shared === null) { setProblem('First say whose phone this is.'); return; }
    if (kind === 'code' && normalizeRecoveryCode(code) === null) { setProblem('The code has 7 groups of 4 letters and numbers. Check that nothing is missing.'); return; }
    setBusy(kind); setProblem('');
    try {
      const result = kind === 'code' ? await unlockWithCode(code, { userId, sharedPhone: shared }) : await unlockWithPasskey({ userId, sharedPhone: shared });
      if (!result.stored && !shared) toast.info('This browser would not keep your key. You will need your code each time you open private chat here.');
      // An older code opens the older messages only. The chat says so; here it keeps asking for the newer one.
      if (!result.active && older) { setProblem('That is an older code. It opens your older messages only. Use the newer code.'); return; }
      setCode(''); onDone();
    }
    catch (error) { setProblem(problemText(error)); } finally { setBusy(null); }
  }
  return <section className="msg-card msg-setup"><h2>{older ? 'Open private chat here' : 'Open my old messages'}</h2>{older ? <><StartedAgain /><p>Use the newer code from that device{passkey ? ', or your passkey' : ''}. Older messages stay open on this phone.</p></> : <p>Your private chats are locked on this phone. Your code{passkey ? ' or your passkey' : ''} opens all of them.</p>}
    <PhoneChoice shared={shared} onChange={value => { setShared(value); setProblem(''); }} />
    {passkey && <button type="button" className="module-button" disabled={busy !== null} onClick={() => void open('passkey')}>{busy === 'passkey' ? 'Waiting for your passkey…' : 'Open with my passkey'}</button>}
    <form className="msg-form" onSubmit={event => { event.preventDefault(); void open('code'); }}>
      <label className="form-field">Recovery code<input value={code} onChange={event => setCode(event.target.value)} autoComplete="off" autoCapitalize="characters" spellCheck={false} placeholder="XXXX-XXXX-XXXX-…" /></label>
      <Problem text={problem} />
      <button type="submit" className={`module-button${passkey ? ' module-button--secondary' : ''}`} disabled={busy !== null || code.trim() === ''}>{busy === 'code' ? 'Opening…' : 'Open with my code'}</button></form>
    <details><summary>I lost my code</summary><p>{passkey ? 'Try your passkey, or open' : 'Open'} private chat on a phone where it still works. If you have no such phone and no passkey, nobody can bring the old messages back.</p>
      <StartAgainButton onStart={onStartAgain} /></details></section>;
}
function StartAgainButton({ onStart }: { readonly onStart: () => void }) {
  const [asking, setAsking] = useState(false), [word, setWord] = useState('');
  return <><button type="button" className="module-button module-button--secondary msg-danger" onClick={() => { setWord(''); setAsking(true); }}>Start again</button>
    {asking && <ModalDialog panel title="Start again?" onClose={() => setAsking(false)}><form className="msg-sheet" onSubmit={event => { event.preventDefault(); if (word.trim().toUpperCase() === 'START AGAIN') { setAsking(false); onStart(); } }}>
      <p><strong>You will never be able to open your old private messages on a new phone again.</strong> Only a phone where they open now can still show them. This cannot be undone. People you chat with will see that your security key changed.</p>
      <label className="form-field">Type START AGAIN<input value={word} onChange={event => setWord(event.target.value)} autoComplete="off" /></label>
      <button type="submit" className="module-button module-button--danger" disabled={word.trim().toUpperCase() !== 'START AGAIN'}>Lose my old messages and start again</button>
      <button type="button" className="module-button module-button--secondary" onClick={() => setAsking(false)}>Keep my messages</button></form></ModalDialog>}</>;
}

/** Private chat settings: a new code, the passkey, this phone, and starting again. */
export function KeySettings({ userId, onChanged, onStartAgain }: { readonly userId: string; readonly onChanged: () => void; readonly onStartAgain: () => void }) {
  const [panel, setPanel] = useState<'code' | 'passkey' | null>(null), [wraps, setWraps] = useState<{ readonly supported: boolean; readonly passkey: boolean } | null>(null), [note, setNote] = useState(''), [turn, setTurn] = useState(0);
  const confirm = useConfirm();
  useEffect(() => { let live = true; void Promise.all([passkeyUnlockSupported(), serverKeyState(userId)]).then(([supported, state]) => { if (live) setWraps({ supported, passkey: state.wraps.some(wrap => wrap.kind === 'passkey' && wrap.key_id === state.key?.key_id && wrap.retired_at === null) }); }, () => undefined); return () => { live = false; }; }, [userId, turn]);
  async function forget() {
    if (!(await confirm({ title: 'Close private chat on this phone?', message: 'You will need your recovery code or passkey to open it here again. Your messages are not deleted.', confirmLabel: 'Close it here', cancelLabel: 'Keep it open' })).confirmed) return;
    await forgetDevice(userId); onChanged();
  }
  return <section className="msg-card msg-setup"><h2>Private chat settings</h2>
    <p>Private chat is open on this phone. Only you and the other person can read your private chats.</p><Limits />{note !== '' && <p role="status" className="module-message module-message--success">{note}</p>}
    <p className="msg-note">Got a notice that your private chat security changed? It comes after a new code, a new passkey or a new start. If that was not you, someone may be using your email account: check it now, and tell the owner.</p>
    <div className="msg-setting"><div><strong>Recovery code</strong><small>{wraps?.supported === true && wraps.passkey ? 'Make a new one if you lost it or someone saw it. You need your passkey or your current code.' : 'Make a new one if someone may have seen it. You need your current code: if you lost it and have no passkey here, nobody can make a new one.'}</small></div><button type="button" className="module-button module-button--secondary" onClick={() => { setNote(''); setPanel('code'); }}>New recovery code</button></div>
    {wraps?.supported === true && <div className="msg-setting"><div><strong>Passkey</strong><small>{wraps.passkey ? 'Your passkey can open your old messages.' : 'We recommend this: if you lose the code, your passkey can still open your old messages.'}</small></div>
      <button type="button" className="module-button module-button--secondary" onClick={() => { setNote(''); setPanel('passkey'); }}>{wraps.passkey ? 'Add another passkey' : 'Also open with my passkey'}</button></div>}
    <div className="msg-setting"><div><strong>This phone</strong><small>Close private chat here, for example before you give the phone away.</small></div><button type="button" className="module-button module-button--secondary" onClick={() => void forget()}>Close it on this phone</button></div>
    <div className="msg-setting"><div><strong>Start again</strong><small>Only if you lost your code and your passkey.</small></div><StartAgainButton onStart={onStartAgain} /></div>
    {panel === 'code' && <NewCode userId={userId} passkey={wraps?.supported === true && wraps.passkey} onClose={() => setPanel(null)} onDone={() => { setPanel(null); setNote('Your new recovery code works now. For up to a year, the old one can still open your messages, but only for someone who can also sign in as you. If someone saw it, check that your email account is safe.'); setTurn(value => value + 1); }} />}
    {panel === 'passkey' && <AddPasskey userId={userId} onClose={() => setPanel(null)} onDone={() => { setPanel(null); setNote('Your passkey can open your old messages now.'); setTurn(value => value + 1); }} />}</section>;
}
function NewCode({ userId, passkey, onClose, onDone }: { readonly userId: string; readonly passkey: boolean; readonly onClose: () => void; readonly onDone: () => void }) {
  const [old, setOld] = useState(''), [code, setCode] = useState(''), [checking, setChecking] = useState(false), [busy, setBusy] = useState(false), [problem, setProblem] = useState('');
  const change = useRef<ReturnType<typeof replaceRecoveryCode> | null>(null);
  async function start(current: { code: string } | { passkey: true }) {
    setBusy(true); setProblem('');
    try { change.current = replaceRecoveryCode({ userId, current }); setCode((await change.current.prepare()).code); setOld(''); } catch (error) { setProblem(problemText(error)); } finally { setBusy(false); }
  }
  async function finish() { setBusy(true); setProblem(''); try { await withPasskey(async () => { await change.current?.confirm(); }); onDone(); } catch (error) { setProblem(problemText(error)); } finally { setBusy(false); } }
  return <ModalDialog panel title="New recovery code" onClose={() => { if (!busy) onClose(); }}><div className="msg-sheet">
    {code === '' ? <><p>First show it is you, with {passkey ? 'your passkey or ' : ''}your current code.</p>
      {passkey && <button type="button" className="module-button" disabled={busy} onClick={() => void start({ passkey: true })}>Use my passkey</button>}
      <form className="msg-form" onSubmit={event => { event.preventDefault(); void start({ code: old }); }}><label className="form-field">Current code<input value={old} onChange={event => setOld(event.target.value)} autoComplete="off" autoCapitalize="characters" spellCheck={false} /></label><Problem text={problem} />
        <button type="submit" className={`module-button${passkey ? ' module-button--secondary' : ''}`} disabled={busy || old.trim() === ''}>{busy ? 'Checking…' : 'Use my code'}</button></form></>
      : checking ? <TypeBack code={code} busy={busy} problem={problem} button="Use the new code" onBack={() => setChecking(false)} onDone={() => void finish()} />
        : <><CodeBox code={code} /><Warning shared={false} /><button type="button" className="module-button" onClick={() => setChecking(true)}>I saved it</button></>}</div></ModalDialog>;
}
function AddPasskey({ userId, onClose, onDone }: { readonly userId: string; readonly onClose: () => void; readonly onDone: () => void }) {
  const [code, setCode] = useState(''), [busy, setBusy] = useState(false), [problem, setProblem] = useState('');
  async function add() { setBusy(true); setProblem(''); try { await withPasskey(() => addPasskeyUnlock({ userId, code })); setCode(''); onDone(); } catch (error) { setProblem(problemText(error)); } finally { setBusy(false); } }
  return <ModalDialog panel title="Also open with my passkey" onClose={() => { if (!busy) onClose(); }}><form className="msg-sheet" onSubmit={event => { event.preventDefault(); void add(); }}>
    <p>Type your recovery code, then use your fingerprint or face.</p><label className="form-field">Recovery code<input value={code} onChange={event => setCode(event.target.value)} autoComplete="off" autoCapitalize="characters" spellCheck={false} /></label>
    <Problem text={problem} /><button type="submit" className="module-button" disabled={busy || code.trim() === ''}>{busy ? 'Waiting for your passkey…' : 'Continue'}</button></form></ModalDialog>;
}
