import { act, renderHook } from '@testing-library/react';
import { getPublicKey, nip19, verifyEvent } from 'nostr-tools';
import { describe, expect, it, vi } from 'vitest';
import useNostr from '../src/hooks/useNostr.js';
import { createLocalSigner } from '../src/utils/localSigner.js';

const key = Uint8Array.from({ length: 32 }, (_, index) => index === 31 ? 7 : 0);
const nsec = nip19.nsecEncode(key);
const event = { kind: 10002, created_at: 1, content: '', tags: [['r', 'wss://relay.example/']] };

describe('local signer', () => {
  it('accepts a valid nsec and signs under its derived public key until closed', async () => {
    const signer = createLocalSigner(` ${nsec} `);
    const { signal } = new AbortController();
    const pubkey = getPublicKey(key);
    if (!signer) throw new Error('Fixture key could not be imported.');

    await expect(signer.getPublicKey(signal)).resolves.toBe(pubkey);
    const signed = await signer.signEvent(structuredClone(event), signal);
    expect(signed).toMatchObject({ ...event, pubkey });
    expect(verifyEvent({ ...structuredClone(signed), tags: signed.tags.map((tag) => [...tag]) })).toBe(true);

    signer.close?.();
    signer.close?.();
    await expect(signer.signEvent(structuredClone(event), signal)).rejects.toThrow('The local signer is closed.');
    await expect(signer.getPublicKey(signal)).rejects.toThrow('The local signer is closed.');
  });

  it('rejects invalid input and a valid nsec encoding of an invalid curve scalar', () => {
    expect(createLocalSigner('')).toBeNull();
    expect(createLocalSigner(Buffer.from(key).toString('hex'))).toBeNull();
    expect(createLocalSigner(nip19.npubEncode(getPublicKey(key)))).toBeNull();
    expect(createLocalSigner(nip19.nsecEncode(new Uint8Array(32)))).toBeNull();
  });

  it('closes the local signer and revokes a retained retry on pagehide', async () => {
    let sent = 0;
    class RejectingSocket {
      /** @type {(() => void) | null} */
      onopen = null;
      /** @type {((event: { data: string }) => void) | null} */
      onmessage = null;
      constructor() { queueMicrotask(() => this.onopen?.()); }
      /** @param {string} payload */
      send(payload) {
        sent += 1;
        const [, signed] = JSON.parse(payload);
        queueMicrotask(() => this.onmessage?.({ data: JSON.stringify(['OK', signed.id, false, 'fixture rejection']) }));
      }
      close() {}
    }
    const signer = createLocalSigner(nsec);
    if (!signer) throw new Error('Fixture key could not be imported.');
    const { result } = renderHook(() => useNostr());
    vi.stubGlobal('WebSocket', RejectingSocket);
    try {
      await act(() => result.current.connect(signer));
      const outcome = await result.current.applyTemplate({
        name: 'Local retry fixture', description: '',
        relays: [{ url: 'wss://local.example', read: true, write: true }],
        blossomServers: [], dmRelays: [],
      });
      expect(outcome.status).toBe('failed');
      expect(sent).toBeGreaterThan(0);
      const sentBeforePageHide = sent;
      const retry = outcome.retry;
      if (!retry) throw new Error('Fixture publication did not provide a retry.');

      act(() => { window.dispatchEvent(new Event('pagehide')); });

      expect(result.current.pubkey).toBeNull();
      await expect(retry()).rejects.toThrow('Retry is no longer valid.');
      await expect(signer.signEvent(structuredClone(event), new AbortController().signal)).rejects.toThrow('The local signer is closed.');
      expect(sent).toBe(sentBeforePageHide);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
