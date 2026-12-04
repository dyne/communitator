import { useId, useLayoutEffect, useRef, useState } from 'react';
import { createExtensionSigner } from '../utils/extensionSigner.js';
import { createLocalSigner } from '../utils/localSigner.js';

const NostrConnect = ({ connect, disconnect, pubkey, error, isConnecting }) => {
  const [copyStatus, setCopyStatus] = useState('');
  const [invalidKey, setInvalidKey] = useState(false);
  const keyId = useId();
  const keyInput = useRef(/** @type {HTMLInputElement | null} */ (null));
  const extensionButton = useRef(/** @type {HTMLButtonElement | null} */ (null));
  const fingerprint = useRef(/** @type {HTMLSpanElement | null} */ (null));
  const localMethod = useRef(false);
  const moveFocus = useRef(false);

  useLayoutEffect(() => {
    if (!moveFocus.current || isConnecting) return;
    moveFocus.current = false;
    const target = pubkey ? fingerprint : localMethod.current ? keyInput : extensionButton;
    target.current?.focus();
  }, [pubkey, isConnecting]);

  useLayoutEffect(() => {
    const clearInput = () => { if (keyInput.current) keyInput.current.value = ''; };
    window.addEventListener('pagehide', clearInput);
    return () => window.removeEventListener('pagehide', clearInput);
  }, []);

  /** @param {import('../types/operation-result').SignerAdapter | null} signer @param {boolean} isLocal */
  const connectSigner = async (signer, isLocal) => {
    setInvalidKey(false);
    localMethod.current = isLocal;
    moveFocus.current = true;
    try { await connect(signer); } catch { /* The session exposes an inline safe error. */ }
  };
  const connectExtension = () => {
    if (keyInput.current) keyInput.current.value = '';
    return connectSigner(createExtensionSigner(), false);
  };
  /** @param {import('react').FormEvent<HTMLFormElement>} event */
  const connectLocal = (event) => {
    event.preventDefault();
    const field = keyInput.current;
    if (!field) return;
    const input = field.value;
    field.value = '';
    const signer = createLocalSigner(input);
    if (!signer) {
      setInvalidKey(true);
      field.focus();
      return;
    }
    void connectSigner(signer, true);
  };
  const disconnectSigner = () => {
    setCopyStatus('');
    moveFocus.current = true;
    disconnect();
  };
  const copyFingerprint = async () => {
    try { if (typeof navigator.clipboard?.writeText !== 'function') throw new Error('Clipboard unavailable'); await navigator.clipboard.writeText(pubkey); setCopyStatus('Signer fingerprint copied.'); }
    catch { setCopyStatus('Unable to copy signer fingerprint.'); }
  };
  if (pubkey) return <div className="nostr-connected">
    <span ref={fingerprint} tabIndex={-1}>Connected signer: <code>{pubkey}</code></span>
    <button type="button" onClick={copyFingerprint} className="btn-secondary">Copy signer fingerprint</button>
    <button type="button" onClick={disconnectSigner} className="btn-secondary">Disconnect</button>
    <p className="sr-only" role="status" aria-live="polite">{copyStatus}</p>
  </div>;
  return <div className="signer-options">
    <button type="button" ref={extensionButton} onClick={connectExtension} disabled={isConnecting} className="btn-nostr">Connect with extension</button>
    <form className="local-signer-form" onSubmit={connectLocal} autoComplete="off">
      <label htmlFor={keyId}>Local private key (nsec)</label>
      <p id={`${keyId}-help`}>The key stays in this tab for this session.</p>
      <input id={keyId} ref={keyInput} type="password" autoComplete="off" autoCapitalize="none" spellCheck={false} maxLength={128}
        disabled={isConnecting} aria-invalid={invalidKey || undefined} aria-describedby={`${keyId}-help${invalidKey ? ` ${keyId}-error` : ''}`}
        onInput={() => setInvalidKey(false)} />
      {invalidKey && <p id={`${keyId}-error`} className="field-error" role="alert">Enter a valid nsec private key.</p>}
      <button type="submit" className="btn-nostr" disabled={isConnecting}>Connect with local key</button>
    </form>
    {isConnecting && <button type="button" onClick={disconnectSigner} className="btn-secondary">Cancel connection</button>}
    {error && !invalidKey && <p className="inline-status" role="status">{error}</p>}
  </div>;
};
export default NostrConnect;
