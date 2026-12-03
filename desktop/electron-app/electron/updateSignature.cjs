"use strict";

const { createPublicKey, verify } = require("node:crypto");

function releasePublicKey(pem) {
  if (typeof pem !== "string" || !pem.trim().startsWith("-----BEGIN PUBLIC KEY-----")) {
    throw new Error("Expected a public Ed25519 key in SPKI PEM format");
  }
  const key = createPublicKey(pem);
  if (key.asymmetricKeyType !== "ed25519") throw new Error("Expected an Ed25519 update signing key");
  return key;
}

function signingPayload(repository, release) {
  return Buffer.from(JSON.stringify([
    "Subwake Windows x64 installer signature v1", repository.toLowerCase(),
    release.version.name, release.prerelease, release.bytes, release.digest,
  ]));
}

function isAuthentic(installation, release) {
  if (typeof release.signature !== "string" || !/^[A-Za-z0-9+/]{86}==$/.test(release.signature)) return false;
  return verify(null, signingPayload(installation.repository, release), installation.publicKey, Buffer.from(release.signature, "base64"));
}

module.exports = { releasePublicKey, signingPayload, isAuthentic };
