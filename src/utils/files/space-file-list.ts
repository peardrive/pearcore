/**
 * Shared space file-list data shapes.
 *
 * The file list is a three-level map:
 *
 * ```
 * topic -> file path -> root hash -> { peers: { publicKey -> record } }
 * ```
 *
 * These types are shared by the file list manager, the protocol handlers that
 * merge remote lists and the delivery components that read providers from it.
 */

/** A peer's signed claim that it holds a variant of a space file. */
export interface SpaceFilePeerRecord {
  timestamp: number;
  signature: string;
}

/** All peers advertising one root hash variant of a space file. */
export interface SpaceFileVariant {
  peers: Record<string, SpaceFilePeerRecord>;
}

/** Root hash -> variant map for a single file path. */
export type SpaceFileVariants = Record<string, SpaceFileVariant>;

/** File path -> variants map. */
export type SpaceFileList = Record<string, SpaceFileVariants>;

/** Topic -> file list map. */
export type SpaceFileMap = Record<string, SpaceFileList>;

/** Flattened file registry entry. */
export type SpaceFileRecordTuple = [
  path: string,
  publicKey: string,
  timestamp: number,
  rootHash: string,
  signature: string,
];

/** Record accepted when adding a file entry. */
export interface SpaceFileAddInput {
  topic: string;
  path: string;
  rootHash: string;
  publicKey: string;
  timestamp: number;
  signature: string;
}

/** Record emitted to file-list query predicates. */
export interface SpaceFileQueryRecord extends SpaceFileAddInput {}

/** Input accepted when removing a peer from a file entry. */
export interface SpaceFileRemoveInput {
  topic: string;
  path: string;
  publicKey: string;
}

/** Input accepted when merging or diffing an external file list. */
export interface SpaceFileListInput {
  topic: string;
  fileList: SpaceFileList;
}

/** Input accepted when diffing against an external file list. */
export interface SpaceFileDiffInput extends SpaceFileListInput {
  /** Diff mode; `add` keeps newer remote entries, `remove` keeps removed ones. */
  mode?: string;
}
