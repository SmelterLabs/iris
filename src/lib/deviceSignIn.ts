/**
 * How a page of a paired browser signs in to Iris (`web_auth/sign_in.rs`).
 *
 * The device cookie only says which device this is: a browser sends it to every port of the
 * computer. The page proves the rest with a key that it keeps in the storage of its own
 * address, by signing a question that is good once, and with a second cookie on a path that
 * Iris tells it after the signature. It gets a session, which stays in the memory of this page
 * and goes along in a header.
 */

const SESSION_HEADER = 'X-Iris-Session';
/** The health answer of a server whose pages sign in carries this header. */
export const SIGN_IN_HEADER = 'X-Iris-Sign-In';

/** After this long the page shows the second cookie for the first time (see `signInOnce`). */
export const CONFIRM_AFTER_MS = 60_000;

interface Session {
  session: string;
  /** Opens the event stream only, which can carry no header. */
  stream: string;
}

let current: Session | null = null;
/** Told each time this page has a new session. */
let signedIn = (): void => {};
export function whenSignedIn(tell: () => void): void {
  signedIn = tell;
}
let signingIn: Promise<void> | null = null;

interface DeviceKey {
  /** An uncompressed P-256 point. */
  publicKey: Uint8Array;
  /** Over plain http a browser offers no key that a page cannot read: then these are its bytes. */
  privateKey: CryptoKey | Uint8Array;
}

const P256 = { name: 'ECDSA', namedCurve: 'P-256' } as const;

function toBase64Url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(text: string): Uint8Array {
  return Uint8Array.from(atob(text.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
}

/** The browser's own cryptography, which it offers on https pages and on the computer itself. */
const ownCrypto = (): SubtleCrypto | undefined => globalThis.crypto?.subtle;
/** The same signatures for a page over plain http. Loaded only there. */
const plainCrypto = async () => (await import('@noble/curves/nist.js')).p256;

const KEY_DB = 'iris-device';
const KEY_STORE = 'keys';

/**
 * The key kept for this address, or `made`, which is then kept. One transaction, so two tabs
 * that open at the same time end up with the same key.
 */
function keepInDatabase(made: DeviceKey | null): Promise<DeviceKey | null> {
  return new Promise((resolve, reject) => {
    const opening = indexedDB.open(KEY_DB, 1);
    opening.onupgradeneeded = () => opening.result.createObjectStore(KEY_STORE);
    opening.onerror = () => reject(opening.error);
    opening.onsuccess = () => {
      const db = opening.result;
      const change = db.transaction(KEY_STORE, made ? 'readwrite' : 'readonly');
      const store = change.objectStore(KEY_STORE);
      const asked = store.get('key');
      let key: DeviceKey | null = null;
      asked.onsuccess = () => {
        key = (asked.result as DeviceKey | undefined) ?? made;
        if (!asked.result && made) store.put(made, 'key');
      };
      change.oncomplete = () => {
        db.close();
        resolve(key);
      };
      change.onabort = () => {
        db.close();
        reject(change.error);
      };
    };
  });
}

const PLAIN_KEY = 'iris.deviceKey';

async function plainKey(): Promise<DeviceKey> {
  const p256 = await plainCrypto();
  // Nothing between looking and keeping waits, so two tabs end up with the same key.
  let kept = localStorage.getItem(PLAIN_KEY);
  if (!kept) {
    kept = toBase64Url(p256.utils.randomSecretKey());
    localStorage.setItem(PLAIN_KEY, kept);
  }
  const privateKey = fromBase64Url(kept);
  return { privateKey, publicKey: p256.getPublicKey(privateKey, false) };
}

async function deviceKey(): Promise<DeviceKey> {
  const crypto = ownCrypto();
  if (!crypto) return plainKey();
  const kept = await keepInDatabase(null);
  if (kept) return kept;
  // The private half cannot be read, not even by this page.
  const pair = await crypto.generateKey(P256, false, ['sign', 'verify']);
  const publicKey = new Uint8Array(await crypto.exportKey('raw', pair.publicKey));
  return (await keepInDatabase({ publicKey, privateKey: pair.privateKey })) as DeviceKey;
}

async function sign(key: DeviceKey, message: string): Promise<Uint8Array> {
  const bytes = new TextEncoder().encode(message);
  if (key.privateKey instanceof Uint8Array) return (await plainCrypto()).sign(bytes, key.privateKey);
  const crypto = ownCrypto() as SubtleCrypto;
  return new Uint8Array(await crypto.sign({ name: 'ECDSA', hash: 'SHA-256' }, key.privateKey, bytes));
}

const TOUCHED_KEY = 'iris.touched';
const TOUCHED_EVERY_MS = 60_000;
let touchedAt = 0;

/**
 * Remember when a person last touched the page. A browser that clears the storage of a page
 * after a week counts from there, and Iris has to know that the key may be gone for that
 * reason.
 */
function noteTouch(): void {
  const now = Date.now();
  if (now - touchedAt < TOUCHED_EVERY_MS) return;
  touchedAt = now;
  try {
    localStorage.setItem(TOUCHED_KEY, String(now));
  } catch {
    // Without storage there is nothing that could be cleared either.
  }
}

let watchingTouch = false;
function watchTouch(): void {
  if (watchingTouch || typeof window === 'undefined') return;
  watchingTouch = true;
  for (const kind of ['pointerdown', 'keydown']) {
    window.addEventListener(kind, noteTouch, { capture: true, passive: true });
  }
}

function idleSecs(): number {
  const last = Number(localStorage.getItem(TOUCHED_KEY)) || Date.now();
  return Math.max(0, Math.floor((Date.now() - last) / 1000));
}

/** The server does not let this browser in with what it has: it has to pair. */
class PairingNeeded extends Error {}

async function step<T>(path: string, body: unknown): Promise<T> {
  const resp = await fetch(`/api/device/${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (resp.status === 401) throw new PairingNeeded();
  if (!resp.ok) throw new Error(`Iris did not sign this page in (${resp.status}).`);
  return (await resp.json()) as T;
}

async function signInOnce(): Promise<void> {
  watchTouch();
  const [key, { challenge }] = await Promise.all([
    deviceKey(),
    step<{ challenge: string }>('challenge', {}),
  ]);
  const signature = await sign(key, `iris sign-in\n${window.location.origin}\n${challenge}`);
  const { returnPath, ticket } = await step<{ returnPath: string; ticket: string }>('sign-in', {
    challenge,
    publicKey: toBase64Url(key.publicKey),
    signature: toBase64Url(signature),
    idleSecs: idleSecs(),
  });
  // Only ever to the path just given: a program in Iris's place does not know it.
  const { session, stream, confirm } = await step<Session & { confirm: boolean }>(`return/${returnPath}`, { ticket });
  current = { session, stream };
  signedIn();
  // The second cookie is new, and Iris relies on it only once this browser has shown it. A
  // browser may take half a minute to write a cookie down, so not at once.
  if (confirm) setTimeout(() => void signIn().catch(() => {}), CONFIRM_AFTER_MS);
}

/** Sign this page in, once however many ask at the same time. */
export function signIn(): Promise<void> {
  signingIn ??= signInOnce()
    .catch((error: unknown) => {
      if (error instanceof PairingNeeded) {
        current = null;
        openPairingPage();
      }
      throw error;
    })
    .finally(() => {
      signingIn = null;
    });
  return signingIn;
}

/** The pairing page, with a scanned code taken along. */
let openPairingPage = (): void => window.location.replace(`/pair${window.location.hash}`);

/** Test-only helper: a test page cannot be left, so a test watches for the attempt. */
export function _setOpenPairingPageForTest(open: () => void): void {
  openPairingPage = open;
}

/** Whether an answer says that the device is paired and only this page has to sign in. */
export function needsSignIn(status: number, answer: unknown): boolean {
  return status === 401 && (answer as { session?: unknown } | null)?.session === 'required';
}

export function sessionHeaders(): Record<string, string> {
  return current ? { [SESSION_HEADER]: current.session } : {};
}

/**
 * `fetch` for a page that may have to sign in. A request refused for want of a session was not
 * carried out, so it is sent once more after signing in.
 */
export async function signedFetch(url: string, init: RequestInit = {}): Promise<Response> {
  const send = () => fetch(url, current ? { ...init, headers: { ...init.headers, ...sessionHeaders() } } : init);
  // A failure there is not this request's: it finds out for itself.
  if (signingIn) await signingIn.catch(() => {});
  const sentWith = current;
  const resp = await send();
  if (resp.status !== 401 || !needsSignIn(401, await resp.clone().json().catch(() => null))) return resp;
  // Another request may have signed in since this one was sent.
  if (current === sentWith) await signIn();
  return send();
}

/** The address of the event stream, for the session this page has. */
export function eventStreamUrl(): string {
  return current ? `/api/events?session=${current.stream}` : '/api/events';
}

/** Test-only helper: forget the session. */
export function _resetSignInForTest(): void {
  current = null;
  signingIn = null;
  touchedAt = 0;
}
