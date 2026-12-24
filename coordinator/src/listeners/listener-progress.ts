import {
  listenerCheckpointPosition,
  listenerLag,
  listenerLastCheckpointTime,
  listenerObservedHead
} from "../metrics.js";

type ListenerChain = "ethereum" | "soroban";

/** Reports only positions actually observed or persisted by this listener. */
export class ListenerProgress {
  private head: number | undefined;
  private position: number | undefined;

  constructor(private readonly chain: ListenerChain) {
    // No sample means unavailable. A zero sample means caught up.
    listenerObservedHead.remove(chain);
    listenerCheckpointPosition.remove(chain);
    listenerLag.remove(chain);
    listenerLastCheckpointTime.remove(chain);
  }

  observeHead(head: number): void {
    this.head = Math.max(this.head ?? head, head);
    listenerObservedHead.set({ chain: this.chain }, this.head);
    this.updateLag();
  }

  /** A saved cursor is known, but its checkpoint time is unavailable. */
  resume(position: number): void {
    this.setPosition(position);
  }

  /** Call only after the cursor write has succeeded. */
  checkpoint(position: number): void {
    this.setPosition(position);
    listenerLastCheckpointTime.set({ chain: this.chain }, Date.now() / 1000);
  }

  private setPosition(position: number): void {
    this.position = Math.max(this.position ?? position, position);
    listenerCheckpointPosition.set({ chain: this.chain }, this.position);
    this.updateLag();
  }

  private updateLag(): void {
    if (this.head === undefined || this.position === undefined) return;
    listenerLag.set({ chain: this.chain }, Math.max(0, this.head - this.position));
  }
}
