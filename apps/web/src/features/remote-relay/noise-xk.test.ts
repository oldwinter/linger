import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import {
  buildPrologue,
  bytesToHex,
  chacha20Poly1305Decrypt,
  chacha20Poly1305Encrypt,
  encodeKey,
  generateKeyPair,
  hexToBytes,
  hostIdOf,
  keyPairFromPrivate,
  MAX_NOISE_MESSAGE_BYTES,
  NOISE_PROTOCOL_NAME,
  NoiseCipherState,
  NoiseError,
  NoiseXKInitiator,
  NoiseXKResponder,
  parseKey,
  RELAY_PROOF_LABEL,
  relayHostProof,
  x25519,
  x25519Basepoint,
  zeroKeyPair,
} from "./noise-xk";

interface TransportVector {
  plaintext_hex: string;
  ciphertext_hex: string;
}

interface MobileSessionVectors {
  protocol: string;
  prologue_hex: string;
  computer_static_private_hex: string;
  computer_static_public_hex: string;
  computer_ephemeral_private_hex: string;
  phone_static_private_hex: string;
  phone_ephemeral_private_hex: string;
  host_id: string;
  first_message_hex: string;
  second_message_hex: string;
  hello_payload_hex: string;
  third_message_hex: string;
  welcome_payload_hex: string;
  welcome_message_hex: string;
  phone_to_computer: TransportVector[];
  computer_to_phone: TransportVector[];
  relay_proof: {
    relay_private_hex: string;
    relay_public_hex: string;
    nonce_hex: string;
    proof_hex: string;
  };
  protocol_constants: {
    max_noise_message_bytes: number;
    relay_proof_label: string;
  };
}

const vectorsPath = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../../../contracts/mobile-session/vectors.json",
);
const vectors = JSON.parse(
  readFileSync(vectorsPath, "utf8"),
) as MobileSessionVectors;

describe("Noise_XK_25519_ChaChaPoly_SHA256 cross-language vectors", () => {
  it("matches contracts/mobile-session/vectors.json byte for byte", () => {
    expect(vectors.protocol).toBe(NOISE_PROTOCOL_NAME);
    expect(vectors.protocol_constants.max_noise_message_bytes).toBe(
      MAX_NOISE_MESSAGE_BYTES,
    );
    expect(vectors.protocol_constants.relay_proof_label).toBe(
      RELAY_PROOF_LABEL,
    );

    const computerStatic = keyPairFromPrivate(
      hexToBytes(vectors.computer_static_private_hex),
    );
    expect(bytesToHex(computerStatic.publicKey)).toBe(
      vectors.computer_static_public_hex,
    );
    expect(bytesToHex(buildPrologue(computerStatic.publicKey))).toBe(
      vectors.prologue_hex,
    );
    expect(hostIdOf(computerStatic.publicKey)).toBe(vectors.host_id);

    const phoneStatic = keyPairFromPrivate(
      hexToBytes(vectors.phone_static_private_hex),
    );

    const initiator = new NoiseXKInitiator({
      staticKeyPair: phoneStatic,
      remoteStaticPublicKey: computerStatic.publicKey,
      ephemeralPrivateKey: hexToBytes(vectors.phone_ephemeral_private_hex),
    });
    const responder = new NoiseXKResponder({
      staticKeyPair: computerStatic,
      ephemeralPrivateKey: hexToBytes(vectors.computer_ephemeral_private_hex),
    });

    const first = initiator.writeFirst();
    expect(bytesToHex(first)).toBe(vectors.first_message_hex);
    expect(responder.readFirst(first)).toHaveLength(0);

    const second = responder.writeSecond();
    expect(bytesToHex(second)).toBe(vectors.second_message_hex);
    expect(initiator.readSecond(second)).toHaveLength(0);

    const helloPayload = hexToBytes(vectors.hello_payload_hex);
    const initiatorThird = initiator.writeThird(helloPayload);
    expect(bytesToHex(initiatorThird.message)).toBe(vectors.third_message_hex);

    const responderThird = responder.readThird(initiatorThird.message);
    expect(bytesToHex(responderThird.payload)).toBe(vectors.hello_payload_hex);
    expect(bytesToHex(responderThird.remoteStaticPublicKey)).toBe(
      bytesToHex(phoneStatic.publicKey),
    );

    const welcomePlain = hexToBytes(vectors.welcome_payload_hex);
    const welcomeCipher = responderThird.send.encryptWithAd(
      new Uint8Array(0),
      welcomePlain,
    );
    expect(bytesToHex(welcomeCipher)).toBe(vectors.welcome_message_hex);

    const welcomeDecrypted = initiatorThird.recv.decryptWithAd(
      new Uint8Array(0),
      welcomeCipher,
    );
    expect(bytesToHex(welcomeDecrypted)).toBe(vectors.welcome_payload_hex);

    for (const vec of vectors.phone_to_computer) {
      const plaintext = hexToBytes(vec.plaintext_hex);
      const encrypted = initiatorThird.send.encryptWithAd(
        new Uint8Array(0),
        plaintext,
      );
      expect(bytesToHex(encrypted)).toBe(vec.ciphertext_hex);
      const decrypted = responderThird.recv.decryptWithAd(
        new Uint8Array(0),
        encrypted,
      );
      expect(bytesToHex(decrypted)).toBe(vec.plaintext_hex);
    }

    for (const vec of vectors.computer_to_phone) {
      const plaintext = hexToBytes(vec.plaintext_hex);
      const encrypted = responderThird.send.encryptWithAd(
        new Uint8Array(0),
        plaintext,
      );
      expect(bytesToHex(encrypted)).toBe(vec.ciphertext_hex);
      const decrypted = initiatorThird.recv.decryptWithAd(
        new Uint8Array(0),
        encrypted,
      );
      expect(bytesToHex(decrypted)).toBe(vec.plaintext_hex);
    }

    const relayPublic = x25519Basepoint(
      hexToBytes(vectors.relay_proof.relay_private_hex),
    );
    expect(bytesToHex(relayPublic)).toBe(vectors.relay_proof.relay_public_hex);
    const proof = relayHostProof(
      computerStatic.privateKey,
      relayPublic,
      hexToBytes(vectors.relay_proof.nonce_hex),
      computerStatic.publicKey,
    );
    expect(bytesToHex(proof)).toBe(vectors.relay_proof.proof_hex);
  });
});

describe("RFC primitives and cipher state safety", () => {
  it("matches RFC 7748 Section 6.1 X25519 test vector and rejects low-order points", () => {
    const alicePriv = hexToBytes(
      "77076d0a7318a57d3c16c17251b26645df4c2f87ebc0992ab177fba51db92c2a",
    );
    const alicePub = x25519Basepoint(alicePriv);
    expect(bytesToHex(alicePub)).toBe(
      "8520f0098930a754748b7ddcb43ef75a0dbf3a0d26381af4eba4a98eaa9b4e6a",
    );

    const bobPriv = hexToBytes(
      "5dab087e624a8a4b79e17f8b83800ee66f3bb1292618b6fd1c2f8b27ff88e0eb",
    );
    const bobPub = x25519Basepoint(bobPriv);
    expect(bytesToHex(bobPub)).toBe(
      "de9edb7d7b7dc1b4d35b61c2ece435373f8343c85b78674dadfc7e146f882b4f",
    );

    const shared = x25519(alicePriv, bobPub);
    expect(bytesToHex(shared)).toBe(
      "4a5d9d5ba4ce2de1728e3bf480350f25e07e21c947d19e3376f09b3c1e161742",
    );

    expect(() => x25519(alicePriv, new Uint8Array(32))).toThrow(NoiseError);
  });

  it("matches RFC 8439 Section 2.8.2 ChaCha20-Poly1305 AEAD vector", () => {
    const key = hexToBytes(
      "808182838485868788898a8b8c8d8e8f909192939495969798999a9b9c9d9e9f",
    );
    const nonce = hexToBytes("070000004041424344454647");
    const aad = hexToBytes("50515253c0c1c2c3c4c5c6c7");
    const plaintext = new TextEncoder().encode(
      "Ladies and Gentlemen of the class of '99: If I could offer you only one tip for the future, sunscreen would be it.",
    );

    const encrypted = chacha20Poly1305Encrypt(key, nonce, aad, plaintext);
    const expectedCiphertextHex =
      "d31a8d34648e60db7b86afbc53ef7ec2a4aded51296e08fea9e2b5a736ee62d6" +
      "3dbea45e8ca9671282fafb69da92728b1a71de0a9e060b2905d6a5b67ecd3b36" +
      "92ddbd7f2d778b8c9803aee328091b58fab324e4fad675945585808b4831d7bc" +
      "3ff4def08e4b7a9de576d26586cec64b6116";
    const expectedTagHex = "1ae10b594f09e26a7e902ecbd0600691";

    expect(bytesToHex(encrypted)).toBe(expectedCiphertextHex + expectedTagHex);
    expect(chacha20Poly1305Decrypt(key, nonce, aad, encrypted)).toEqual(
      plaintext,
    );

    const tampered = encrypted.slice();
    tampered[tampered.length - 1] = tampered[tampered.length - 1]! ^ 0x01;
    expect(() => chacha20Poly1305Decrypt(key, nonce, aad, tampered)).toThrow(
      NoiseError,
    );
  });

  it("supports rekey, preserves nonce on failed decrypt, and wipes destroyed keys", () => {
    const key = hexToBytes(
      "0102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f20",
    );
    const sender = new NoiseCipherState(key);
    const receiver = new NoiseCipherState(key);

    const ad = new TextEncoder().encode("ad");
    const msg1 = new TextEncoder().encode("before rekey");
    const ct1 = sender.encryptWithAd(ad, msg1);

    const bad = ct1.slice();
    bad[0] = bad[0]! ^ 0xff;
    expect(() => receiver.decryptWithAd(ad, bad)).toThrow(NoiseError);
    expect(receiver.currentNonce()).toBe(0n);

    expect(receiver.decryptWithAd(ad, ct1)).toEqual(msg1);
    expect(receiver.currentNonce()).toBe(1n);

    sender.rekey();
    receiver.rekey();
    const msg2 = new TextEncoder().encode("after rekey");
    const ct2 = sender.encryptWithAd(ad, msg2);
    expect(receiver.decryptWithAd(ad, ct2)).toEqual(msg2);
    expect(sender.currentNonce()).toBe(2n);

    sender.destroy();
    expect(sender.hasKey()).toBe(false);
    expect(() => sender.encryptWithAd(ad, msg2)).toThrow(NoiseError);
  });

  it("completes a live random handshake, parses keys, and zeroes key pairs", () => {
    const host = generateKeyPair();
    const browser = generateKeyPair();

    const encoded = encodeKey(host.publicKey);
    expect(parseKey(encoded)).toEqual(host.publicKey);
    expect(parseKey(bytesToHex(host.publicKey))).toEqual(host.publicKey);

    const initiator = new NoiseXKInitiator({
      staticKeyPair: browser,
      remoteStaticPublicKey: host.publicKey,
    });
    const responder = new NoiseXKResponder({ staticKeyPair: host });

    const m1 = initiator.writeFirst();
    responder.readFirst(m1);
    const m2 = responder.writeSecond();
    initiator.readSecond(m2);

    const hello = new TextEncoder().encode('{"type":"resume"}');
    const iDone = initiator.writeThird(hello);
    const rDone = responder.readThird(iDone.message);

    expect(rDone.payload).toEqual(hello);
    expect(rDone.remoteStaticPublicKey).toEqual(browser.publicKey);

    const ping = new TextEncoder().encode("hello over noise");
    const ct = iDone.send.encryptWithAd(new Uint8Array(0), ping);
    expect(rDone.recv.decryptWithAd(new Uint8Array(0), ct)).toEqual(ping);

    zeroKeyPair(browser);
    expect(browser.privateKey.every((b) => b === 0)).toBe(true);
  });
});
