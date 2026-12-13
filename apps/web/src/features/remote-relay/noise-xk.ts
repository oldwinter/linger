import { hmac } from "@noble/hashes/hmac.js";
import { sha256 } from "@noble/hashes/sha2.js";

export const NOISE_PROTOCOL_NAME = "Noise_XK_25519_ChaChaPoly_SHA256";
export const PROTOCOL_PROLOGUE = "linger-mobile/1";
export const RELAY_PROOF_LABEL = "linger-relay-host/1";
export const KEY_LENGTH = 32;
export const AEAD_TAG_LENGTH = 16;
export const MAX_NOISE_MESSAGE_BYTES = 65_535;
export const MAX_NONCE = 0xffff_ffff_ffff_ffffn;

const EMPTY_BYTES = new Uint8Array(0);
const REKEY_ZERO_PLAINTEXT = new Uint8Array(KEY_LENGTH);
const HKDF_BYTE_1 = new Uint8Array([0x01]);
const HKDF_BYTE_2 = new Uint8Array([0x02]);

const CURVE25519_P = (1n << 255n) - 19n;
const CURVE25519_A24 = 121_665n;
const POLY1305_P = (1n << 130n) - 5n;
const MASK_128 = (1n << 128n) - 1n;
const BIT_128 = 1n << 128n;

const X25519_BASEPOINT = new Uint8Array(KEY_LENGTH);
X25519_BASEPOINT[0] = 9;

const CHACHA_CONSTANTS = [
  0x6170_7865, 0x3320_646e, 0x7962_2d32, 0x6b20_6574,
] as const;

const textEncoder = new TextEncoder();

export interface X25519KeyPair {
  privateKey: Uint8Array;
  publicKey: Uint8Array;
}

export interface NoiseInitiatorOptions {
  staticKeyPair: X25519KeyPair;
  remoteStaticPublicKey: Uint8Array;
  prologue?: Uint8Array;
  ephemeralPrivateKey?: Uint8Array;
}

export interface NoiseResponderOptions {
  staticKeyPair: X25519KeyPair;
  prologue?: Uint8Array;
  ephemeralPrivateKey?: Uint8Array;
}

export interface NoiseTransportPair {
  send: NoiseCipherState;
  recv: NoiseCipherState;
}

export interface InitiatorThirdResult extends NoiseTransportPair {
  message: Uint8Array;
}

export interface ResponderThirdResult extends NoiseTransportPair {
  payload: Uint8Array;
  remoteStaticPublicKey: Uint8Array;
}

export class NoiseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NoiseError";
  }
}

export function zeroBytes(bytes: Uint8Array | null | undefined): void {
  if (!bytes) return;
  bytes.fill(0);
}

export function zeroKeyPair(pair: X25519KeyPair | null | undefined): void {
  if (!pair) return;
  zeroBytes(pair.privateKey);
}

export function concatBytes(...chunks: readonly Uint8Array[]): Uint8Array {
  let total = 0;
  for (const chunk of chunks) {
    total += chunk.length;
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

export function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 1) {
    out += bytes[i]!.toString(16).padStart(2, "0");
  }
  return out;
}

export function hexToBytes(hex: string): Uint8Array {
  const clean = hex.trim();
  if (clean.length % 2 !== 0 || !/^[0-9a-fA-F]*$/u.test(clean)) {
    throw new NoiseError("Invalid hex string");
  }
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i += 1) {
    out[i] = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export function encodeBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary)
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/u, "");
}

export function decodeBase64Url(encoded: string): Uint8Array {
  const trimmed = encoded.trim();
  if (!trimmed) {
    throw new NoiseError("Base64url input is empty");
  }
  const standard = trimmed.replaceAll("-", "+").replaceAll("_", "/");
  if (!/^[A-Za-z0-9+/]+={0,2}$/u.test(standard)) {
    throw new NoiseError("Invalid base64url encoding");
  }
  const remainder = standard.length % 4;
  if (remainder === 1) {
    throw new NoiseError("Invalid base64url length");
  }
  const padded =
    remainder === 0 ? standard : standard + "=".repeat(4 - remainder);
  const binary = atob(padded);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

export function encodeKey(key: Uint8Array): string {
  assertLength(key, KEY_LENGTH, "key");
  return encodeBase64Url(key);
}

export function parseKey(encoded: string): Uint8Array {
  const trimmed = encoded.trim();
  if (!trimmed) {
    throw new NoiseError("Key is empty");
  }
  if (trimmed.length === 64 && /^[0-9a-fA-F]{64}$/u.test(trimmed)) {
    return hexToBytes(trimmed);
  }
  const decoded = decodeBase64Url(trimmed);
  if (decoded.length !== KEY_LENGTH) {
    throw new NoiseError("Key must decode to 32 bytes");
  }
  return decoded;
}

export function hostIdOf(computerPublicKey: Uint8Array): string {
  assertLength(computerPublicKey, KEY_LENGTH, "computer public key");
  const digest = sha256(computerPublicKey);
  return bytesToHex(digest.subarray(0, 16));
}

export function buildPrologue(computerPublicKey: Uint8Array): Uint8Array {
  assertLength(computerPublicKey, KEY_LENGTH, "computer public key");
  return concatBytes(textEncoder.encode(PROTOCOL_PROLOGUE), computerPublicKey);
}

export function relayHostProof(
  hostPrivateKey: Uint8Array,
  relayPublicKey: Uint8Array,
  nonce: Uint8Array,
  hostPublicKey: Uint8Array,
): Uint8Array {
  assertLength(hostPrivateKey, KEY_LENGTH, "host private key");
  assertLength(relayPublicKey, KEY_LENGTH, "relay public key");
  assertLength(hostPublicKey, KEY_LENGTH, "host public key");
  const shared = x25519(hostPrivateKey, relayPublicKey);
  try {
    const message = concatBytes(
      textEncoder.encode(RELAY_PROOF_LABEL),
      nonce,
      hostPublicKey,
    );
    return hmac(sha256, shared, message);
  } finally {
    zeroBytes(shared);
  }
}

export function generateKeyPair(privateSeed?: Uint8Array): X25519KeyPair {
  let privateKey: Uint8Array;
  if (privateSeed) {
    assertLength(privateSeed, KEY_LENGTH, "private key");
    privateKey = privateSeed.slice();
  } else {
    const randomBytes = new Uint8Array(new ArrayBuffer(KEY_LENGTH));
    globalThis.crypto.getRandomValues(randomBytes);
    privateKey = randomBytes;
  }
  const publicKey = x25519Basepoint(privateKey);
  return { privateKey, publicKey };
}

export function keyPairFromPrivate(privateKey: Uint8Array): X25519KeyPair {
  return generateKeyPair(privateKey);
}

export function x25519Basepoint(privateKey: Uint8Array): Uint8Array {
  return x25519(privateKey, X25519_BASEPOINT);
}

export function x25519(
  scalarBytes: Uint8Array,
  pointBytes: Uint8Array,
): Uint8Array {
  assertLength(scalarBytes, KEY_LENGTH, "X25519 scalar");
  assertLength(pointBytes, KEY_LENGTH, "X25519 point");

  const scalar = scalarBytes.slice();
  scalar[0] = scalar[0]! & 248;
  scalar[31] = (scalar[31]! & 127) | 64;

  const uBytes = pointBytes.slice();
  uBytes[31] = uBytes[31]! & 127;

  try {
    const x1 = modP(bytesToBigIntLE(uBytes));
    let x2 = 1n;
    let z2 = 0n;
    let x3 = x1;
    let z3 = 1n;
    let swap = 0n;

    for (let t = 254; t >= 0; t -= 1) {
      const kt = BigInt((scalar[t >> 3]! >> (t & 7)) & 1);
      swap ^= kt;
      if (swap === 1n) {
        const tx = x2;
        x2 = x3;
        x3 = tx;
        const tz = z2;
        z2 = z3;
        z3 = tz;
      }
      swap = kt;

      const a = modP(x2 + z2);
      const aa = modP(a * a);
      const b = modP(x2 - z2);
      const bb = modP(b * b);
      const e = modP(aa - bb);
      const c = modP(x3 + z3);
      const d = modP(x3 - z3);
      const da = modP(d * a);
      const cb = modP(c * b);
      const daPlusCb = modP(da + cb);
      const daMinusCb = modP(da - cb);

      x3 = modP(daPlusCb * daPlusCb);
      z3 = modP(x1 * modP(daMinusCb * daMinusCb));
      x2 = modP(aa * bb);
      z2 = modP(e * modP(aa + CURVE25519_A24 * e));
    }

    if (swap === 1n) {
      const tx = x2;
      x2 = x3;
      x3 = tx;
      const tz = z2;
      z2 = z3;
      z3 = tz;
    }

    const result = modP(x2 * modPowP(z2, CURVE25519_P - 2n));
    const encoded = bigIntToBytesLE(result, KEY_LENGTH);

    let nonZero = 0;
    for (let i = 0; i < encoded.length; i += 1) {
      nonZero |= encoded[i]!;
    }
    if (nonZero === 0) {
      throw new NoiseError("X25519 shared secret is all zeros");
    }
    return encoded;
  } finally {
    zeroBytes(scalar);
    zeroBytes(uBytes);
  }
}

export function chacha20Poly1305Encrypt(
  key: Uint8Array,
  nonce: Uint8Array,
  associatedData: Uint8Array,
  plaintext: Uint8Array,
): Uint8Array {
  assertLength(key, KEY_LENGTH, "ChaCha20-Poly1305 key");
  assertLength(nonce, 12, "ChaCha20-Poly1305 nonce");

  const otkBlock = chacha20Block(key, 0, nonce);
  const otk = otkBlock.subarray(0, 32);
  try {
    const ciphertext = chacha20Xor(key, 1, nonce, plaintext);
    const tag = computePoly1305AeadTag(otk, associatedData, ciphertext);
    const out = new Uint8Array(ciphertext.length + AEAD_TAG_LENGTH);
    out.set(ciphertext, 0);
    out.set(tag, ciphertext.length);
    return out;
  } finally {
    zeroBytes(otkBlock);
  }
}

export function chacha20Poly1305Decrypt(
  key: Uint8Array,
  nonce: Uint8Array,
  associatedData: Uint8Array,
  ciphertextWithTag: Uint8Array,
): Uint8Array {
  assertLength(key, KEY_LENGTH, "ChaCha20-Poly1305 key");
  assertLength(nonce, 12, "ChaCha20-Poly1305 nonce");
  if (ciphertextWithTag.length < AEAD_TAG_LENGTH) {
    throw new NoiseError("Ciphertext shorter than authentication tag");
  }

  const ciphertext = ciphertextWithTag.subarray(
    0,
    ciphertextWithTag.length - AEAD_TAG_LENGTH,
  );
  const receivedTag = ciphertextWithTag.subarray(
    ciphertextWithTag.length - AEAD_TAG_LENGTH,
  );

  const otkBlock = chacha20Block(key, 0, nonce);
  const otk = otkBlock.subarray(0, 32);
  try {
    const expectedTag = computePoly1305AeadTag(otk, associatedData, ciphertext);
    if (!constantTimeEqual(expectedTag, receivedTag)) {
      throw new NoiseError("ChaCha20-Poly1305 authentication failed");
    }
    return chacha20Xor(key, 1, nonce, ciphertext);
  } finally {
    zeroBytes(otkBlock);
  }
}

export class NoiseCipherState {
  private key: Uint8Array | null;
  private nonce = 0n;
  private destroyed = false;

  constructor(key: Uint8Array | null = null) {
    if (key !== null) {
      assertLength(key, KEY_LENGTH, "cipher key");
      this.key = key.slice();
    } else {
      this.key = null;
    }
  }

  hasKey(): boolean {
    return !this.destroyed && this.key !== null;
  }

  currentNonce(): bigint {
    return this.nonce;
  }

  initializeKey(key: Uint8Array | null): void {
    this.assertAlive();
    zeroBytes(this.key);
    if (key === null) {
      this.key = null;
    } else {
      assertLength(key, KEY_LENGTH, "cipher key");
      this.key = key.slice();
    }
    this.nonce = 0n;
  }

  encryptWithAd(associatedData: Uint8Array, plaintext: Uint8Array): Uint8Array {
    this.assertAlive();
    if (this.key === null) {
      return plaintext.slice();
    }
    if (this.nonce >= MAX_NONCE) {
      throw new NoiseError("Noise cipher nonce exhausted");
    }
    const wireNonce = encodeNoiseNonce(this.nonce);
    const ciphertext = chacha20Poly1305Encrypt(
      this.key,
      wireNonce,
      associatedData,
      plaintext,
    );
    this.nonce += 1n;
    return ciphertext;
  }

  decryptWithAd(
    associatedData: Uint8Array,
    ciphertext: Uint8Array,
  ): Uint8Array {
    this.assertAlive();
    if (this.key === null) {
      return ciphertext.slice();
    }
    if (this.nonce >= MAX_NONCE) {
      throw new NoiseError("Noise cipher nonce exhausted");
    }
    const wireNonce = encodeNoiseNonce(this.nonce);
    const plaintext = chacha20Poly1305Decrypt(
      this.key,
      wireNonce,
      associatedData,
      ciphertext,
    );
    this.nonce += 1n;
    return plaintext;
  }

  rekey(): void {
    this.assertAlive();
    if (this.key === null) {
      throw new NoiseError("Cannot rekey an uninitialized cipher state");
    }
    const rekeyNonce = encodeNoiseNonce(MAX_NONCE);
    const derived = chacha20Poly1305Encrypt(
      this.key,
      rekeyNonce,
      EMPTY_BYTES,
      REKEY_ZERO_PLAINTEXT,
    );
    const nextKey = derived.subarray(0, KEY_LENGTH).slice();
    zeroBytes(derived);
    zeroBytes(this.key);
    this.key = nextKey;
  }

  destroy(): void {
    zeroBytes(this.key);
    this.key = null;
    this.destroyed = true;
  }

  private assertAlive(): void {
    if (this.destroyed) {
      throw new NoiseError("Noise cipher state has been destroyed");
    }
  }
}

class NoiseSymmetricState {
  private readonly cipher = new NoiseCipherState(null);
  private ck: Uint8Array;
  private h: Uint8Array;

  constructor(protocolName: string) {
    const nameBytes = textEncoder.encode(protocolName);
    if (nameBytes.length <= KEY_LENGTH) {
      const padded = new Uint8Array(KEY_LENGTH);
      padded.set(nameBytes, 0);
      this.h = padded;
    } else {
      this.h = sha256(nameBytes);
    }
    this.ck = this.h.slice();
  }

  mixHash(data: Uint8Array): void {
    const next = sha256(concatBytes(this.h, data));
    zeroBytes(this.h);
    this.h = next;
  }

  mixKey(inputKeyMaterial: Uint8Array): void {
    const [nextCk, tempKey] = hkdf2(this.ck, inputKeyMaterial);
    zeroBytes(this.ck);
    this.ck = nextCk;
    this.cipher.initializeKey(tempKey);
    zeroBytes(tempKey);
  }

  encryptAndHash(plaintext: Uint8Array): Uint8Array {
    const ciphertext = this.cipher.encryptWithAd(this.h, plaintext);
    this.mixHash(ciphertext);
    return ciphertext;
  }

  decryptAndHash(ciphertext: Uint8Array): Uint8Array {
    const plaintext = this.cipher.decryptWithAd(this.h, ciphertext);
    this.mixHash(ciphertext);
    return plaintext;
  }

  split(): [NoiseCipherState, NoiseCipherState] {
    const [k1, k2] = hkdf2(this.ck, EMPTY_BYTES);
    try {
      return [new NoiseCipherState(k1), new NoiseCipherState(k2)];
    } finally {
      zeroBytes(k1);
      zeroBytes(k2);
      this.destroy();
    }
  }

  destroy(): void {
    zeroBytes(this.ck);
    zeroBytes(this.h);
    this.cipher.destroy();
  }
}

export class NoiseXKInitiator {
  private readonly symmetric: NoiseSymmetricState;
  private readonly staticKeyPair: X25519KeyPair;
  private readonly remoteStaticPublicKey: Uint8Array;
  private readonly explicitEphemeral: Uint8Array | null;
  private ephemeralKeyPair: X25519KeyPair | null = null;
  private remoteEphemeralPublicKey: Uint8Array | null = null;
  private step: 0 | 1 | 2 | 3 = 0;

  constructor(options: NoiseInitiatorOptions) {
    assertLength(
      options.staticKeyPair.privateKey,
      KEY_LENGTH,
      "static private key",
    );
    assertLength(
      options.staticKeyPair.publicKey,
      KEY_LENGTH,
      "static public key",
    );
    assertLength(
      options.remoteStaticPublicKey,
      KEY_LENGTH,
      "remote static public key",
    );
    if (options.ephemeralPrivateKey) {
      assertLength(
        options.ephemeralPrivateKey,
        KEY_LENGTH,
        "ephemeral private key",
      );
    }
    this.staticKeyPair = {
      privateKey: options.staticKeyPair.privateKey.slice(),
      publicKey: options.staticKeyPair.publicKey.slice(),
    };
    this.remoteStaticPublicKey = options.remoteStaticPublicKey.slice();
    this.explicitEphemeral = options.ephemeralPrivateKey
      ? options.ephemeralPrivateKey.slice()
      : null;

    this.symmetric = new NoiseSymmetricState(NOISE_PROTOCOL_NAME);
    const prologue =
      options.prologue ?? buildPrologue(this.remoteStaticPublicKey);
    this.symmetric.mixHash(prologue);
    this.symmetric.mixHash(this.remoteStaticPublicKey);
  }

  writeFirst(payload: Uint8Array = EMPTY_BYTES): Uint8Array {
    if (this.step !== 0) {
      throw new NoiseError("Noise_XK initiator already wrote message 1");
    }
    this.ephemeralKeyPair = generateKeyPair(
      this.explicitEphemeral ?? undefined,
    );
    zeroBytes(this.explicitEphemeral);

    this.symmetric.mixHash(this.ephemeralKeyPair.publicKey);
    const dhEs = x25519(
      this.ephemeralKeyPair.privateKey,
      this.remoteStaticPublicKey,
    );
    try {
      this.symmetric.mixKey(dhEs);
    } finally {
      zeroBytes(dhEs);
    }

    const encryptedPayload = this.symmetric.encryptAndHash(payload);
    const message = concatBytes(
      this.ephemeralKeyPair.publicKey,
      encryptedPayload,
    );
    if (message.length > MAX_NOISE_MESSAGE_BYTES) {
      throw new NoiseError("Noise_XK message 1 exceeds max length");
    }
    this.step = 1;
    return message;
  }

  readSecond(message: Uint8Array): Uint8Array {
    if (this.step !== 1 || !this.ephemeralKeyPair) {
      throw new NoiseError("Noise_XK initiator is not expecting message 2");
    }
    if (
      message.length < KEY_LENGTH + AEAD_TAG_LENGTH ||
      message.length > MAX_NOISE_MESSAGE_BYTES
    ) {
      throw new NoiseError("Noise_XK message 2 has invalid length");
    }
    const remoteEphemeral = message.subarray(0, KEY_LENGTH).slice();
    this.symmetric.mixHash(remoteEphemeral);
    const dhEe = x25519(this.ephemeralKeyPair.privateKey, remoteEphemeral);
    try {
      this.symmetric.mixKey(dhEe);
    } finally {
      zeroBytes(dhEe);
    }
    const payload = this.symmetric.decryptAndHash(message.subarray(KEY_LENGTH));
    if (payload.length !== 0) {
      throw new NoiseError("Noise_XK message 2 must carry an empty payload");
    }
    this.remoteEphemeralPublicKey = remoteEphemeral;
    this.step = 2;
    return payload;
  }

  writeThird(helloPayload: Uint8Array): InitiatorThirdResult {
    if (this.step !== 2 || !this.remoteEphemeralPublicKey) {
      throw new NoiseError("Noise_XK initiator is not ready for message 3");
    }
    try {
      const encryptedStatic = this.symmetric.encryptAndHash(
        this.staticKeyPair.publicKey,
      );
      const dhSe = x25519(
        this.staticKeyPair.privateKey,
        this.remoteEphemeralPublicKey,
      );
      try {
        this.symmetric.mixKey(dhSe);
      } finally {
        zeroBytes(dhSe);
      }
      const encryptedPayload = this.symmetric.encryptAndHash(helloPayload);
      const message = concatBytes(encryptedStatic, encryptedPayload);
      if (message.length > MAX_NOISE_MESSAGE_BYTES) {
        throw new NoiseError("Noise_XK message 3 exceeds max length");
      }
      const [send, recv] = this.symmetric.split();
      this.step = 3;
      return { message, send, recv };
    } finally {
      this.wipeSecrets();
    }
  }

  destroy(): void {
    this.step = 3;
    this.symmetric.destroy();
    this.wipeSecrets();
  }

  private wipeSecrets(): void {
    zeroKeyPair(this.staticKeyPair);
    zeroKeyPair(this.ephemeralKeyPair);
    zeroBytes(this.explicitEphemeral);
    this.ephemeralKeyPair = null;
    this.remoteEphemeralPublicKey = null;
  }
}

export class NoiseXKResponder {
  private readonly symmetric: NoiseSymmetricState;
  private readonly staticKeyPair: X25519KeyPair;
  private readonly explicitEphemeral: Uint8Array | null;
  private ephemeralKeyPair: X25519KeyPair | null = null;
  private remoteEphemeralPublicKey: Uint8Array | null = null;
  private step: 0 | 1 | 2 | 3 = 0;

  constructor(options: NoiseResponderOptions) {
    assertLength(
      options.staticKeyPair.privateKey,
      KEY_LENGTH,
      "static private key",
    );
    assertLength(
      options.staticKeyPair.publicKey,
      KEY_LENGTH,
      "static public key",
    );
    if (options.ephemeralPrivateKey) {
      assertLength(
        options.ephemeralPrivateKey,
        KEY_LENGTH,
        "ephemeral private key",
      );
    }
    this.staticKeyPair = {
      privateKey: options.staticKeyPair.privateKey.slice(),
      publicKey: options.staticKeyPair.publicKey.slice(),
    };
    this.explicitEphemeral = options.ephemeralPrivateKey
      ? options.ephemeralPrivateKey.slice()
      : null;

    this.symmetric = new NoiseSymmetricState(NOISE_PROTOCOL_NAME);
    const prologue =
      options.prologue ?? buildPrologue(this.staticKeyPair.publicKey);
    this.symmetric.mixHash(prologue);
    this.symmetric.mixHash(this.staticKeyPair.publicKey);
  }

  readFirst(message: Uint8Array): Uint8Array {
    if (this.step !== 0) {
      throw new NoiseError("Noise_XK responder already read message 1");
    }
    if (
      message.length < KEY_LENGTH + AEAD_TAG_LENGTH ||
      message.length > MAX_NOISE_MESSAGE_BYTES
    ) {
      throw new NoiseError("Noise_XK message 1 has invalid length");
    }
    const remoteEphemeral = message.subarray(0, KEY_LENGTH).slice();
    this.symmetric.mixHash(remoteEphemeral);
    const dhEs = x25519(this.staticKeyPair.privateKey, remoteEphemeral);
    try {
      this.symmetric.mixKey(dhEs);
    } finally {
      zeroBytes(dhEs);
    }
    const payload = this.symmetric.decryptAndHash(message.subarray(KEY_LENGTH));
    if (payload.length !== 0) {
      throw new NoiseError("Noise_XK message 1 must carry an empty payload");
    }
    this.remoteEphemeralPublicKey = remoteEphemeral;
    this.step = 1;
    return payload;
  }

  writeSecond(payload: Uint8Array = EMPTY_BYTES): Uint8Array {
    if (this.step !== 1 || !this.remoteEphemeralPublicKey) {
      throw new NoiseError("Noise_XK responder is not ready for message 2");
    }
    this.ephemeralKeyPair = generateKeyPair(
      this.explicitEphemeral ?? undefined,
    );
    zeroBytes(this.explicitEphemeral);

    this.symmetric.mixHash(this.ephemeralKeyPair.publicKey);
    const dhEe = x25519(
      this.ephemeralKeyPair.privateKey,
      this.remoteEphemeralPublicKey,
    );
    try {
      this.symmetric.mixKey(dhEe);
    } finally {
      zeroBytes(dhEe);
    }
    const encryptedPayload = this.symmetric.encryptAndHash(payload);
    const message = concatBytes(
      this.ephemeralKeyPair.publicKey,
      encryptedPayload,
    );
    if (message.length > MAX_NOISE_MESSAGE_BYTES) {
      throw new NoiseError("Noise_XK message 2 exceeds max length");
    }
    this.step = 2;
    return message;
  }

  readThird(message: Uint8Array): ResponderThirdResult {
    if (this.step !== 2 || !this.ephemeralKeyPair) {
      throw new NoiseError("Noise_XK responder is not expecting message 3");
    }
    const encryptedStaticLength = KEY_LENGTH + AEAD_TAG_LENGTH;
    if (
      message.length < encryptedStaticLength + AEAD_TAG_LENGTH ||
      message.length > MAX_NOISE_MESSAGE_BYTES
    ) {
      throw new NoiseError("Noise_XK message 3 has invalid length");
    }
    try {
      const remoteStaticPublicKey = this.symmetric.decryptAndHash(
        message.subarray(0, encryptedStaticLength),
      );
      const dhSe = x25519(
        this.ephemeralKeyPair.privateKey,
        remoteStaticPublicKey,
      );
      try {
        this.symmetric.mixKey(dhSe);
      } finally {
        zeroBytes(dhSe);
      }
      const payload = this.symmetric.decryptAndHash(
        message.subarray(encryptedStaticLength),
      );
      const [recv, send] = this.symmetric.split();
      this.step = 3;
      return { payload, remoteStaticPublicKey, recv, send };
    } finally {
      this.wipeSecrets();
    }
  }

  destroy(): void {
    this.step = 3;
    this.symmetric.destroy();
    this.wipeSecrets();
  }

  private wipeSecrets(): void {
    zeroKeyPair(this.staticKeyPair);
    zeroKeyPair(this.ephemeralKeyPair);
    zeroBytes(this.explicitEphemeral);
    this.ephemeralKeyPair = null;
    this.remoteEphemeralPublicKey = null;
  }
}

function assertLength(
  bytes: Uint8Array,
  expected: number,
  label: string,
): void {
  if (bytes.length !== expected) {
    throw new NoiseError(
      `Invalid ${label} length: got ${bytes.length}, want ${expected}`,
    );
  }
}

function hkdf2(
  chainingKey: Uint8Array,
  inputKeyMaterial: Uint8Array,
): [Uint8Array, Uint8Array] {
  const tempKey = hmac(sha256, chainingKey, inputKeyMaterial);
  try {
    const out1 = hmac(sha256, tempKey, HKDF_BYTE_1);
    const out2 = hmac(sha256, tempKey, concatBytes(out1, HKDF_BYTE_2));
    return [out1, out2];
  } finally {
    zeroBytes(tempKey);
  }
}

function encodeNoiseNonce(nonce: bigint): Uint8Array {
  const out = new Uint8Array(12);
  let value = nonce;
  for (let i = 4; i < 12; i += 1) {
    out[i] = Number(value & 0xffn);
    value >>= 8n;
  }
  return out;
}

function modP(value: bigint): bigint {
  const rem = value % CURVE25519_P;
  return rem >= 0n ? rem : rem + CURVE25519_P;
}

function modPowP(base: bigint, exponent: bigint): bigint {
  let result = 1n;
  let b = modP(base);
  let e = exponent;
  while (e > 0n) {
    if ((e & 1n) === 1n) {
      result = modP(result * b);
    }
    b = modP(b * b);
    e >>= 1n;
  }
  return result;
}

function bytesToBigIntLE(bytes: Uint8Array): bigint {
  let value = 0n;
  for (let i = bytes.length - 1; i >= 0; i -= 1) {
    value = (value << 8n) | BigInt(bytes[i]!);
  }
  return value;
}

function bigIntToBytesLE(value: bigint, length: number): Uint8Array {
  const out = new Uint8Array(length);
  let current = value;
  for (let i = 0; i < length; i += 1) {
    out[i] = Number(current & 0xffn);
    current >>= 8n;
  }
  return out;
}

function readUint32LE(bytes: Uint8Array, offset: number): number {
  return (
    (bytes[offset]! |
      (bytes[offset + 1]! << 8) |
      (bytes[offset + 2]! << 16) |
      (bytes[offset + 3]! << 24)) >>>
    0
  );
}

function writeUint32LE(bytes: Uint8Array, offset: number, value: number): void {
  bytes[offset] = value & 0xff;
  bytes[offset + 1] = (value >>> 8) & 0xff;
  bytes[offset + 2] = (value >>> 16) & 0xff;
  bytes[offset + 3] = (value >>> 24) & 0xff;
}

function writeUint64LE(bytes: Uint8Array, offset: number, value: number): void {
  let n = BigInt(value);
  for (let i = 0; i < 8; i += 1) {
    bytes[offset + i] = Number(n & 0xffn);
    n >>= 8n;
  }
}

function rotl32(value: number, bits: number): number {
  return ((value << bits) | (value >>> (32 - bits))) >>> 0;
}

function quarterRound(
  state: Uint32Array,
  a: number,
  b: number,
  c: number,
  d: number,
): void {
  let va = state[a]!;
  let vb = state[b]!;
  let vc = state[c]!;
  let vd = state[d]!;

  va = (va + vb) >>> 0;
  vd = rotl32(vd ^ va, 16);
  vc = (vc + vd) >>> 0;
  vb = rotl32(vb ^ vc, 12);
  va = (va + vb) >>> 0;
  vd = rotl32(vd ^ va, 8);
  vc = (vc + vd) >>> 0;
  vb = rotl32(vb ^ vc, 7);

  state[a] = va;
  state[b] = vb;
  state[c] = vc;
  state[d] = vd;
}

function chacha20Block(
  key: Uint8Array,
  counter: number,
  nonce: Uint8Array,
): Uint8Array {
  const initial = new Uint32Array(16);
  initial[0] = CHACHA_CONSTANTS[0];
  initial[1] = CHACHA_CONSTANTS[1];
  initial[2] = CHACHA_CONSTANTS[2];
  initial[3] = CHACHA_CONSTANTS[3];
  for (let i = 0; i < 8; i += 1) {
    initial[4 + i] = readUint32LE(key, i * 4);
  }
  initial[12] = counter >>> 0;
  initial[13] = readUint32LE(nonce, 0);
  initial[14] = readUint32LE(nonce, 4);
  initial[15] = readUint32LE(nonce, 8);

  const working = initial.slice();
  for (let round = 0; round < 10; round += 1) {
    quarterRound(working, 0, 4, 8, 12);
    quarterRound(working, 1, 5, 9, 13);
    quarterRound(working, 2, 6, 10, 14);
    quarterRound(working, 3, 7, 11, 15);
    quarterRound(working, 0, 5, 10, 15);
    quarterRound(working, 1, 6, 11, 12);
    quarterRound(working, 2, 7, 8, 13);
    quarterRound(working, 3, 4, 9, 14);
  }

  const out = new Uint8Array(64);
  for (let i = 0; i < 16; i += 1) {
    writeUint32LE(out, i * 4, (working[i]! + initial[i]!) >>> 0);
  }
  working.fill(0);
  initial.fill(0);
  return out;
}

function chacha20Xor(
  key: Uint8Array,
  initialCounter: number,
  nonce: Uint8Array,
  input: Uint8Array,
): Uint8Array {
  const out = new Uint8Array(input.length);
  let counter = initialCounter >>> 0;
  for (let offset = 0; offset < input.length; offset += 64) {
    const block = chacha20Block(key, counter, nonce);
    const limit = Math.min(64, input.length - offset);
    for (let i = 0; i < limit; i += 1) {
      out[offset + i] = input[offset + i]! ^ block[i]!;
    }
    zeroBytes(block);
    counter = (counter + 1) >>> 0;
  }
  return out;
}

function computePoly1305AeadTag(
  otk: Uint8Array,
  associatedData: Uint8Array,
  ciphertext: Uint8Array,
): Uint8Array {
  const rBytes = otk.subarray(0, 16).slice();
  rBytes[3] = rBytes[3]! & 15;
  rBytes[7] = rBytes[7]! & 15;
  rBytes[11] = rBytes[11]! & 15;
  rBytes[15] = rBytes[15]! & 15;
  rBytes[4] = rBytes[4]! & 252;
  rBytes[8] = rBytes[8]! & 252;
  rBytes[12] = rBytes[12]! & 252;

  const r = bytesToBigIntLE(rBytes);
  const s = bytesToBigIntLE(otk.subarray(16, 32));
  zeroBytes(rBytes);

  let acc = 0n;
  const feedPadded16 = (data: Uint8Array) => {
    const fullLength = data.length - (data.length % 16);
    for (let offset = 0; offset < fullLength; offset += 16) {
      const block =
        bytesToBigIntLE(data.subarray(offset, offset + 16)) | BIT_128;
      acc = ((acc + block) * r) % POLY1305_P;
    }
    const rem = data.length - fullLength;
    if (rem > 0) {
      const padded = new Uint8Array(16);
      padded.set(data.subarray(fullLength), 0);
      const block = bytesToBigIntLE(padded) | BIT_128;
      acc = ((acc + block) * r) % POLY1305_P;
    }
  };

  feedPadded16(associatedData);
  feedPadded16(ciphertext);

  const lengthsBlock = new Uint8Array(16);
  writeUint64LE(lengthsBlock, 0, associatedData.length);
  writeUint64LE(lengthsBlock, 8, ciphertext.length);
  acc = ((acc + (bytesToBigIntLE(lengthsBlock) | BIT_128)) * r) % POLY1305_P;

  return bigIntToBytesLE((acc + s) & MASK_128, AEAD_TAG_LENGTH);
}

function constantTimeEqual(left: Uint8Array, right: Uint8Array): boolean {
  if (left.length !== right.length) return false;
  let diff = 0;
  for (let i = 0; i < left.length; i += 1) {
    diff |= left[i]! ^ right[i]!;
  }
  return diff === 0;
}
