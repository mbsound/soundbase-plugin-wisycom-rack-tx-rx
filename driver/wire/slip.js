// Byte framing used on every Wisycom link: 0xC0 <message> 0xC1, with 0xC0, 0xC1
// and 0x7D inside the message sent as 0x7D followed by the byte XOR 0x20.

export const BOF = 0xc0;
export const EOF = 0xc1;
export const ESC = 0x7d;
const XOR = 0x20;

/** Wraps one message for the wire. */
export function encode(message) {
  const out = [BOF];
  for (const b of message) {
    if (b === BOF || b === EOF || b === ESC) out.push(ESC, b ^ XOR);
    else out.push(b);
  }
  out.push(EOF);
  return Buffer.from(out);
}

/** The most bytes one message can hold: a frame that grows past this is abandoned. */
export const MAX_MESSAGE = 16384;

/**
 * Turns a byte stream back into messages. Bytes outside a frame are dropped;
 * a start byte inside a frame restarts it (the unit resynchronises the same way).
 * A frame with more than `maxSize` bytes in it is dropped, and the bytes up to the next start byte with it.
 */
export class Decoder {
  constructor(onMessage, { maxSize = MAX_MESSAGE } = {}) {
    this.onMessage = onMessage;
    this.maxSize = maxSize;
    this.buf = null;
    this.escaped = false;
  }

  push(chunk) {
    for (const b of chunk) {
      if (b === BOF) {
        this.buf = [];
        this.escaped = false;
      } else if (this.buf === null) {
        continue;
      } else if (b === EOF) {
        const msg = Buffer.from(this.buf);
        this.buf = null;
        if (msg.length) this.onMessage(msg);
      } else if (this.escaped) {
        this.escaped = false;
        this.#store(b ^ XOR);
      } else if (b === ESC) {
        this.escaped = true;
      } else {
        this.#store(b);
      }
    }
  }

  // one more byte of the message, escaped or not; a full frame is abandoned
  #store(b) {
    if (this.buf.length >= this.maxSize) this.buf = null;
    else this.buf.push(b);
  }
}
