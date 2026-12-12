/**
 * Transport-level socket contracts.
 *
 * A peer socket is a duplex byte stream with lifecycle callbacks. The socket
 * registry, the multiplexer and the message manager all operate on this shape,
 * so it lives outside any single manager.
 */

/**
 * Minimal duplex socket shared by the peer network, socket registry and
 * multiplexer.
 */
export interface SocketLike {
  /** True once the stream is closed. */
  destroyed: boolean;
  /** Writes a frame to the stream; returns `false` when the buffer is full. */
  write(data: Buffer): boolean;
  /** Registers a one-shot event listener. */
  once(event: string, listener: (...args: unknown[]) => void): unknown;
  /** Removes an event listener. */
  off(event: string, listener: (...args: unknown[]) => void): unknown;
  /** Tears the stream down. */
  destroy(): unknown;
}