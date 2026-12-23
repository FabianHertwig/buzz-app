const utf8 = new TextEncoder();

/** Splits streamed text into lines. A line that spans many chunks, such as a
 * large tool result, is kept as pieces and joined once its newline arrives,
 * so each chunk is scanned once; appending to one string and searching it
 * from the start would copy and rescan the partial line for every chunk. */
export class LineBuffer {
  private pieces: string[] = [];
  private pending = 0;
  private bytes = 0;
  private unread = "";

  constructor(private readonly limit?: { bytes: number; error: () => Error }) {}

  /** The host delivers complete UTF-8 characters. Check each fragment before
   * retaining or joining it, excluding the newline. */
  private count(fragment: string) {
    if (!this.limit) return;
    // Avoid allocating a second copy of inline base64.
    this.bytes += /\P{ASCII}/u.test(fragment)
      ? utf8.encode(fragment).length
      : fragment.length;
    if (this.bytes > this.limit.bytes) throw this.limit.error();
  }

  /** Characters received that are not yet part of a returned line. */
  get length() {
    return this.pending + this.unread.length;
  }

  /** Adds `data` and yields each line it completes, without its `\n`. A line
   * not yet read when a consumer throws is yielded by the next call. */
  *lines(data: string): Generator<string> {
    this.unread += data;
    for (
      let newline = this.unread.indexOf("\n");
      newline >= 0;
      newline = this.unread.indexOf("\n")
    ) {
      const end = this.unread.slice(0, newline);
      this.unread = this.unread.slice(newline + 1);
      this.count(end);
      const line = this.pieces.length ? this.pieces.join("") + end : end;
      this.pieces = [];
      this.pending = 0;
      this.bytes = 0;
      yield line;
    }
    if (this.unread) {
      this.count(this.unread);
      this.pieces.push(this.unread);
      this.pending += this.unread.length;
      this.unread = "";
    }
  }
}
