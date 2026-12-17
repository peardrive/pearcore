---
'pearcore': minor
---

Replace the `@noble/*` and `b4a` dependencies with
`libsodium-wrappers-sumo`, and split `@/utils/crypto` into `general`, `hashing`,
`encryption` and `signature` modules.

Ed25519 key derivation, signing and verification, ChaCha20-Poly1305 encryption
and scrypt key derivation produce the same bytes as before. `hash()` returns a
BLAKE2b-256 digest from `crypto_generichash`; Merkle roots, topic hashes and
message ids derived from it change accordingly.
