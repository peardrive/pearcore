import sodium from 'libsodium-wrappers-sumo';

/**
 * libsodium instance shared by every helper in this directory.
 *
 * `sodium.ready` is awaited before `sodium` is exported, so this module finishes
 * evaluating with the WebAssembly backend initialized. Importers can therefore
 * call the synchronous libsodium functions (`crypto_generichash`,
 * `randombytes_buf`, `to_hex`, ...) at module scope.
 */
await sodium.ready;

export { sodium };
