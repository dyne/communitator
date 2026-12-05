import { useId, useLayoutEffect, useRef, useState } from 'react';
import QRCode from 'qrcode';
import { createExtensionSigner } from '../utils/extensionSigner.js';
import { createLocalSigner } from '../utils/localSigner.js';
import { createRemoteSigner } from '../utils/remoteSigner.js';

const PairingQRCode = ({ uri }) => {
  const ref = useRef(/** @type {HTMLCanvasElement | null} */ (null));

  useLayoutEffect(() => {
    const canvas = ref.current;
    const context = canvas?.getContext('2d');
    if (!canvas || !context) return;

    const { modules } = QRCode.create(uri, { errorCorrectionLevel: 'M' });
    const margin = 4;
    const pixelsPerModule = 4;
    const width = (modules.size + 2 * margin) * pixelsPerModule;
    canvas.width = width;
    canvas.height = width;
    context.fillStyle = '#fff';
    context.fillRect(0, 0, width, width);
    context.fillStyle = '#000';
    for (let row = 0; row < modules.size; row += 1) {
      for (let column = 0; column < modules.size; column += 1) {
        if (modules.get(row, column)) {
          context.fillRect((column + margin) * pixelsPerModule, (row + margin) * pixelsPerModule, pixelsPerModule, pixelsPerModule);
        }
      }
    }
    const clear = () => { canvas.width = 0; };
    window.addEventListener('pagehide', clear);
    return () => {
      window.removeEventListener('pagehide', clear);
      clear();
    };
  }, [uri]);

  return <canvas ref={ref} className="pairing-qr" role="img" aria-label="Remote signer pairing QR code" />;
};

const NostrConnect = ({ connect, disconnect, pubkey, error, isConnecting, template }) => {
  const [copyStatus, setCopyStatus] = useState('');
  const [invalidKey, setInvalidKey] = useState(false);
  const [remoteOpen, setRemoteOpen] = useState(false);
  const [invalidInvite, setInvalidInvite] = useState(false);
  const [pairingURI, setPairingURI] = useState('');
  const [pairingCopyStatus, setPairingCopyStatus] = useState('');
  const [challenge, setChallenge] = useState(/** @type {{ href: string, host: string } | null} */ (null));
  const keyId = useId();
  const inviteId = useId();
  const pairingId = useId();
  const keyInput = useRef(/** @type {HTMLInputElement | null} */ (null));
  const extensionButton = useRef(/** @type {HTMLButtonElement | null} */ (null));
  const fingerprint = useRef(/** @type {HTMLSpanElement | null} */ (null));
  const remoteButton = useRef(/** @type {HTMLButtonElement | null} */ (null));
  const generateButton = useRef(/** @type {HTMLButtonElement | null} */ (null));
  const inviteInput = useRef(/** @type {HTMLInputElement | null} */ (null));
  const pairingInput = useRef(/** @type {HTMLTextAreaElement | null} */ (null));
  const cancelButton = useRef(/** @type {HTMLButtonElement | null} */ (null));
  const authAction = useRef(/** @type {HTMLAnchorElement | null} */ (null));
  const method = useRef(/** @type {'extension' | 'local' | 'client' | 'bunker'} */ ('extension'));
  const moveFocus = useRef(false);
  const focusRemoteOptions = useRef(false);
  const remoteAttempt = useRef(0);

  useLayoutEffect(() => {
    if (!moveFocus.current) return;
    if (isConnecting) {
      if (method.current === 'client') pairingInput.current?.focus();
      if (method.current === 'bunker') cancelButton.current?.focus();
      return;
    }
    moveFocus.current = false;
    if (pubkey) { fingerprint.current?.focus(); return; }
    if (method.current === 'local') keyInput.current?.focus();
    else if (method.current === 'extension') extensionButton.current?.focus();
    else if (!remoteOpen) remoteButton.current?.focus();
    else if (method.current === 'bunker') inviteInput.current?.focus();
    else generateButton.current?.focus();
  }, [pubkey, isConnecting, remoteOpen, error]);

  useLayoutEffect(() => {
    if (!focusRemoteOptions.current) return;
    focusRemoteOptions.current = false;
    (remoteOpen ? generateButton : remoteButton).current?.focus();
  }, [remoteOpen]);

  useLayoutEffect(() => {
    if (challenge) authAction.current?.focus();
  }, [challenge]);

  useLayoutEffect(() => {
    if (!isConnecting) setPairingURI('');
  }, [pubkey, isConnecting]);

  useLayoutEffect(() => {
    const clearInput = () => {
      if (keyInput.current) keyInput.current.value = '';
      if (inviteInput.current) inviteInput.current.value = '';
      if (pairingInput.current) pairingInput.current.value = '';
      setPairingURI('');
    };
    window.addEventListener('pagehide', clearInput);
    return () => window.removeEventListener('pagehide', clearInput);
  }, []);

  /** @param {import('../types/operation-result').SignerAdapter | null} signer @param {typeof method.current} selectedMethod */
  const connectSigner = async (signer, selectedMethod) => {
    setInvalidKey(false);
    setInvalidInvite(false);
    method.current = selectedMethod;
    moveFocus.current = true;
    try { await connect(signer); } catch { /* The session exposes an inline safe error. */ }
  };
  const connectExtension = () => {
    if (keyInput.current) keyInput.current.value = '';
    return connectSigner(createExtensionSigner(), 'extension');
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
    void connectSigner(signer, 'local');
  };
  const toggleRemote = () => {
    if (keyInput.current) keyInput.current.value = '';
    disconnect();
    setInvalidInvite(false);
    focusRemoteOptions.current = true;
    setRemoteOpen(!remoteOpen);
  };
  /** @param {string} [invite] */
  const connectRemote = (invite) => {
    const attempt = ++remoteAttempt.current;
    const selectedMethod = invite === undefined ? 'client' : 'bunker';
    let remote;
    try {
      remote = createRemoteSigner(template, (next) => {
        if (remoteAttempt.current === attempt) setChallenge(next);
      }, invite);
    } catch { void connectSigner(null, selectedMethod); return; }
    if (!remote) {
      setInvalidInvite(true);
      inviteInput.current?.focus();
      return;
    }
    setPairingURI(remote.uri);
    setPairingCopyStatus('');
    void connectSigner(remote.adapter, selectedMethod);
  };
  /** @param {import('react').FormEvent<HTMLFormElement>} event */
  const connectBunker = (event) => {
    event.preventDefault();
    const field = inviteInput.current;
    if (!field) return;
    const input = field.value;
    field.value = '';
    connectRemote(input);
  };
  const disconnectSigner = () => {
    setCopyStatus('');
    setPairingCopyStatus('');
    setPairingURI('');
    setChallenge(null);
    remoteAttempt.current += 1;
    if (pubkey) setRemoteOpen(false);
    moveFocus.current = true;
    disconnect();
  };
  const copyPairingURI = async () => {
    const attempt = remoteAttempt.current;
    try {
      await navigator.clipboard.writeText(pairingURI);
      if (remoteAttempt.current === attempt) setPairingCopyStatus('Pairing link copied.');
    } catch {
      if (remoteAttempt.current !== attempt || !pairingInput.current) return;
      pairingInput.current.focus();
      pairingInput.current.select();
      setPairingCopyStatus('Unable to copy the pairing link. It is selected for you to copy.');
    }
  };
  const copyFingerprint = async () => {
    try { if (typeof navigator.clipboard?.writeText !== 'function') throw new Error('Clipboard unavailable'); await navigator.clipboard.writeText(pubkey); setCopyStatus('Signer fingerprint copied.'); }
    catch { setCopyStatus('Unable to copy signer fingerprint.'); }
  };
  const approval = challenge && <div className="remote-signer-panel">
    <p className="inline-status" role="status">Your remote signer requests approval at <strong>{challenge.host}</strong>.</p>
    <a ref={authAction} href={challenge.href} target="_blank" rel="noopener noreferrer" className="btn-secondary">Continue authentication (opens a new tab)</a>
  </div>;
  if (pubkey) return <><div className="nostr-connected">
    <span ref={fingerprint} tabIndex={-1}>Connected signer: <code>{pubkey}</code></span>
    <button type="button" onClick={copyFingerprint} className="btn-secondary">Copy signer fingerprint</button>
    <button type="button" onClick={disconnectSigner} className="btn-secondary">Disconnect</button>
    <p className="sr-only" role="status" aria-live="polite">{copyStatus}</p>
  </div>{approval}</>;
  if (remoteOpen) return <div className="signer-options">
    {isConnecting ? <div className="remote-signer-panel">
      {pairingURI ? <>
        <p id={`${pairingId}-help`} role="status">Waiting for your remote signer. Scan the QR code or copy the link into your signer to approve pairing.</p>
        <PairingQRCode uri={pairingURI} />
        <label htmlFor={pairingId}>Remote signer pairing link</label>
        <textarea id={pairingId} ref={pairingInput} className="pairing-link" rows={4} value={pairingURI} readOnly autoComplete="off" spellCheck={false} aria-describedby={`${pairingId}-help`} />
        <button type="button" className="btn-secondary" onClick={copyPairingURI}>Copy pairing link</button>
        <p className="sr-only" role="status">{pairingCopyStatus}</p>
      </> : <p role="status">Waiting for your remote signer to approve the bunker connection.</p>}
      {approval}
      <button type="button" ref={cancelButton} onClick={disconnectSigner} className="btn-secondary">Cancel connection</button>
    </div> : <>
      {error && !invalidInvite && <p className="field-error" role="status">{error}</p>}
      <button type="button" ref={generateButton} onClick={() => connectRemote()} className="btn-nostr">Generate pairing link</button>
      <form className="remote-signer-panel" onSubmit={connectBunker} autoComplete="off">
        <label htmlFor={inviteId}>Bunker invite link</label>
        <p id={`${inviteId}-help`}>Paste the bunker link from your remote signer.</p>
        <input id={inviteId} ref={inviteInput} type="password" autoComplete="off" autoCapitalize="none" spellCheck={false} maxLength={16384}
          aria-invalid={invalidInvite || undefined} aria-describedby={`${inviteId}-help${invalidInvite ? ` ${inviteId}-error` : ''}`}
          onInput={() => setInvalidInvite(false)} />
        {invalidInvite && <p id={`${inviteId}-error`} className="field-error" role="alert">Enter a bunker link with at least one secure relay address.</p>}
        <button type="submit" className="btn-nostr">Connect with bunker invite</button>
      </form>
      <button type="button" onClick={toggleRemote} className="btn-secondary">Other signing methods</button>
    </>}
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
    <button type="button" ref={remoteButton} onClick={toggleRemote} disabled={isConnecting} className="btn-nostr">Connect with remote signer</button>
    {isConnecting && <><p className="inline-status" role="status">Connecting signer…</p><button type="button" onClick={disconnectSigner} className="btn-secondary">Cancel connection</button></>}
    {error && !invalidKey && <p className="inline-status" role="status">{error}</p>}
  </div>;
};
export default NostrConnect;
