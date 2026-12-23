/**
 * Shared file-record data shapes.
 *
 * File records form a three-level map:
 *
 * ```
 * topic -> file path -> root hash -> { peers: { publicKey -> record } }
 * ```
 *
 * These types are shared by the file records, the protocol handlers that
 * merge remote records and the delivery components that read providers from it.
 */

/** A peer's signed claim that it holds a variant of a file record. */
export interface FileRecordPeer {
  timestamp: number;
  signature: string;
}

/** All peers advertising one root hash variant of a file record. */
export interface FileRecordVariant {
  peers: Record<string, FileRecordPeer>;
}

/** Root hash -> variant map for a single file path. */
export type FileRecordVariants = Record<string, FileRecordVariant>;

/** File path -> variants map. */
export type FileRecordList = Record<string, FileRecordVariants>;

/** Topic -> file record list map. */
export type FileRecordMap = Record<string, FileRecordList>;

/** Flattened file registry entry. */
export type FileRecordTuple = [
  path: string,
  publicKey: string,
  timestamp: number,
  rootHash: string,
  signature: string,
];

/** Record accepted when adding a file entry. */
export interface FileRecordAddInput {
  topic: string;
  path: string;
  rootHash: string;
  publicKey: string;
  timestamp: number;
  signature: string;
}

/** Record emitted to file-record query predicates. */
export interface FileRecordQuery extends FileRecordAddInput {}

/** Input accepted when removing a peer from a file entry. */
export interface FileRecordRemoveInput {
  topic: string;
  path: string;
  publicKey: string;
}

/** Input accepted when merging or diffing external file records. */
export interface FileRecordListInput {
  topic: string;
  fileList: FileRecordList;
}

/** Input accepted when diffing against external file records. */
export interface FileRecordDiffInput extends FileRecordListInput {
  /** Diff mode; `add` keeps newer remote entries, `remove` keeps removed ones. */
  mode?: string;
}
