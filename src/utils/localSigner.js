// @ts-check
import { finalizeEvent, getPublicKey } from 'nostr-tools';
import { decode } from 'nostr-tools/nip19';

/** @param {Uint8Array | null} key @param {string} pubkey @returns {import('../types/operation-result').SignerAdapter} */
function localSigner(key, pubkey) {
  return {
    async getPublicKey(signal) {
      signal.throwIfAborted();
      if (!key) throw new Error('The local signer is closed.');
      return pubkey;
    },
    async signEvent(event, signal) {
      signal.throwIfAborted();
      if (!key) throw new Error('The local signer is closed.');
      return finalizeEvent(event, key);
    },
    close() {
      key?.fill(0);
      key = null;
    },
  };
}

/** @param {string} input @returns {import('../types/operation-result').SignerAdapter | null} */
export function createLocalSigner(input) {
  const encoded = input.trim();
  if (encoded.length !== 63 || !encoded.toLowerCase().startsWith('nsec1')) return null;

  /** @type {Uint8Array | undefined} */
  let key;
  try {
    const decoded = decode(encoded);
    if (decoded.type !== 'nsec') return null;
    key = decoded.data;
    return localSigner(key, getPublicKey(key));
  } catch {
    key?.fill(0);
    return null;
  }
}
