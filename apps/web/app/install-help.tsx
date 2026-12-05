'use client';
import { useEffect, useState } from 'react';

interface InstallPrompt extends Event { prompt: () => Promise<void>; readonly userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }> }

/**
 * FX-12 / UX-10: how to put the app on a phone's home screen, for the browsers that support it, and what it does and
 * does not do offline. Where the browser offers its own install prompt (Chrome on Android), a button opens it.
 */
export function InstallHelp() {
  const [prompt, setPrompt] = useState<InstallPrompt | null>(null), [installed, setInstalled] = useState(false);
  useEffect(() => {
    const offer = (event: Event) => { event.preventDefault(); setPrompt(event as InstallPrompt); };
    const done = () => { setInstalled(true); setPrompt(null); };
    window.addEventListener('beforeinstallprompt', offer);
    window.addEventListener('appinstalled', done);
    if (window.matchMedia?.('(display-mode: standalone)').matches) queueMicrotask(done);
    return () => { window.removeEventListener('beforeinstallprompt', offer); window.removeEventListener('appinstalled', done); };
  }, []);
  return <section className="module-card install-help" aria-labelledby="install-help-heading">
    <h2 id="install-help-heading">Use it like an app on your phone</h2>
    {installed ? <p role="status">This app is on your home screen.</p> : <>
      {prompt && <button type="button" className="module-button" onClick={() => { void prompt.prompt(); void prompt.userChoice.then(choice => { if (choice.outcome === 'accepted') setInstalled(true); setPrompt(null); }); }}>Install the app</button>}
      <dl className="install-help__steps">
        <div><dt>iPhone or iPad (Safari)</dt><dd>Tap the Share button, then <strong>Add to Home Screen</strong>, then Add.</dd></div>
        <div><dt>Android (Chrome)</dt><dd>Tap the ⋮ menu, then <strong>Install app</strong> or <strong>Add to Home screen</strong>.</dd></div>
      </dl></>}
    <p className="field-note">The app needs an internet connection to save. An entry is saved only when you see it confirmed; if the connection drops, the app tells you and lets you check and finish that save, never saving it twice. Typing you have not saved can be lost if the phone closes the app.</p>
  </section>;
}
