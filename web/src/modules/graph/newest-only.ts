/**
 * One request at a time, and only the newest of those that came meanwhile.
 *
 * A decode of a long range takes the server seconds. Sending one per pan had
 * the newest wait behind all the ones nobody would look at, past its timeout.
 */
export class NewestOnly {
  private busy = false;
  private waiting: ((go: boolean) => void) | null = null;

  /** Whether one is waiting for its turn. */
  get hasWaiting(): boolean {
    return this.waiting !== null;
  }

  /** `true` when it is this one's turn, and it must call `leave` afterwards; `false` when a newer one took its place. */
  enter(): Promise<boolean> {
    if (!this.busy) {
      this.busy = true;
      return Promise.resolve(true);
    }
    this.waiting?.(false);
    return new Promise((resolve) => {
      this.waiting = resolve;
    });
  }

  leave(): void {
    const next = this.waiting;
    this.waiting = null;
    if (next) next(true);
    else this.busy = false;
  }
}
