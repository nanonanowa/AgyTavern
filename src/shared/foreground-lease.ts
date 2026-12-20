export interface TurnLeaseEntry {
  turnId: string;
  /** Bound campaign ID, or `""` when this is an unbound `/rp` `#0` session anchor awaiting card selection */
  campaignId: string;
  branchId: string;
  label?: string;
  floor: number;
  conversationId?: string;
  /** True for `#0` inline session anchors mounted via `/rp` / `rp_session_anchor` */
  isAnchor?: boolean;
  /** False if `/rp` was run in an existing coding/non-empty conversation that must not be bound */
  bindable?: boolean;
  updatedAt: string;
  /** Timestamp of mount/reveal/resize focus event (used for cross-tab ordering & stateVersion beacon notifications) */
  atMs: number;
  /** Timestamp of latest zero-I/O foreground heartbeat (refreshed every ~2.0s while laid out in center chat) */
  leaseAtMs: number;
}

export interface TurnBlurEvent {
  campaignId: string;
  branchId?: string;
  updatedAt: string;
  atMs: number;
}

export const FOREGROUND_LEASE_TTL_MS = 4_800;
export const COLD_BOOT_LEASE_TTL_MS = 12_000;
export const TURN_BEACON_BURST_MS = 600;

/**
 * Tracks all currently laid-out (`rect.width > 0 && visibilityState === 'visible'`) inline `turn-bar`
 * iframes in the foreground chat column.
 *
 * Key properties:
 * 1. Multi-floor resilient: Reverting, collapsing, or virtualizing a single `turn-bar` (e.g. `#24`)
 *    deletes ONLY that `turnId`, leaving `#23` / viewport-intersecting floors active with zero flicker.
 * 2. Instant `+ New Conversation` reset: Hiding or tearing down all `turn-bar`s of the foreground RP
 *    conversation empties the lease map immediately (`blur`/`onteardown`/`pagehide`), and even if an
 *    unmount drops every postMessage, all leases expire automatically within `FOREGROUND_LEASE_TTL_MS` (4.8s).
 * 3. Zero steady-state churn: `refreshHeartbeat` updates `leaseAtMs` in memory without bumping `atMs`
 *    or touching disk, so `stateVersion` stays unchanged while an RP chat sits open.
 */
export class ForegroundLeaseTracker {
  private readonly leases = new Map<string, TurnLeaseEntry>();
  private latestBlur: TurnBlurEvent | null = null;

  pruneExpired(nowMs: number, ttlMs = FOREGROUND_LEASE_TTL_MS): void {
    for (const [id, entry] of this.leases.entries()) {
      if (nowMs - entry.leaseAtMs > ttlMs) {
        this.leases.delete(id);
      }
    }
  }

  getHighestFloorForCampaign(campaignId: string): number {
    if (!campaignId) return 0;
    let highest = 0;
    for (const entry of this.leases.values()) {
      if (entry.campaignId === campaignId && entry.floor > highest) {
        highest = entry.floor;
      }
    }
    return highest;
  }

  private getGroupKey(entry: TurnLeaseEntry): string {
    return entry.campaignId || `__unbound__:${entry.conversationId || entry.turnId}`;
  }

  /**
   * Returns the active foreground leader across all non-expired leases (including unbound `/rp` `#0`
   * session anchors with `campaignId === ''`), or `null` when no AgyTavern inline card is alive.
   */
  getActiveLeader(nowMs: number, ttlMs = FOREGROUND_LEASE_TTL_MS): TurnLeaseEntry | null {
    this.pruneExpired(nowMs, ttlMs);
    if (this.leases.size === 0) return null;

    // 1. Pick the conversation/campaign group with the newest mount/reveal/resize `atMs`
    let winningGroup = '';
    let winningGroupNewestAtMs = -1;
    for (const entry of this.leases.values()) {
      if (entry.atMs > winningGroupNewestAtMs) {
        winningGroupNewestAtMs = entry.atMs;
        winningGroup = this.getGroupKey(entry);
      }
    }

    // 2. Within that group, pick the highest floor (tie-break by newest `atMs`)
    let leader: TurnLeaseEntry | null = null;
    for (const entry of this.leases.values()) {
      if (this.getGroupKey(entry) !== winningGroup) continue;
      if (
        !leader ||
        entry.floor > leader.floor ||
        (entry.floor === leader.floor && entry.atMs > leader.atMs)
      ) {
        leader = entry;
      }
    }
    return leader;
  }

  upsertBeacon(input: {
    turnId: string;
    campaignId: string;
    branchId: string;
    label?: string;
    floor: number;
    conversationId?: string;
    isAnchor?: boolean;
    bindable?: boolean;
    nowMs?: number;
    ttlMs?: number;
  }): { leader: TurnLeaseEntry; highestFloor: number } {
    const nowMs = input.nowMs ?? Date.now();
    const ttlMs = input.ttlMs ?? FOREGROUND_LEASE_TTL_MS;
    this.pruneExpired(nowMs, ttlMs);

    // Within a 600ms mount burst of the SAME campaign (e.g. opening a 24-floor thread where #1..#24 mount together),
    // still register lower floors in the lease map so they serve as live backups, while keeping the highest floor's
    // timestamp/event stable rather than letting a late-mounting #3 overwrite #24's beacon timestamp.
    let effectiveAtMs = nowMs;
    if (input.campaignId) {
      for (const existing of this.leases.values()) {
        if (
          existing.campaignId === input.campaignId &&
          nowMs - existing.atMs < TURN_BEACON_BURST_MS &&
          existing.floor > input.floor
        ) {
          effectiveAtMs = Math.min(effectiveAtMs, existing.atMs);
        }
      }
    }

    const entry: TurnLeaseEntry = {
      turnId: input.turnId,
      campaignId: input.campaignId,
      branchId: input.branchId,
      label: input.label,
      floor: input.floor,
      conversationId: input.conversationId,
      isAnchor: input.isAnchor,
      bindable: input.bindable,
      updatedAt: new Date(effectiveAtMs).toISOString(),
      atMs: effectiveAtMs,
      leaseAtMs: nowMs,
    };
    this.leases.set(input.turnId, entry);
    this.latestBlur = null;

    const leader = this.getActiveLeader(nowMs, ttlMs) || entry;
    const highestFloor = this.getHighestFloorForCampaign(input.campaignId);
    return { leader, highestFloor };
  }

  /**
   * Update any live `#0` anchor lease for `conversationId` in-place when silently bound (or re-bound)
   * from the right sidebar, without waiting for the next iframe heartbeat!
   */
  rebindConversationLeases(input: {
    conversationId: string;
    campaignId: string;
    branchId: string;
    label?: string;
    nowMs?: number;
  }): boolean {
    const nowMs = input.nowMs ?? Date.now();
    let updated = false;
    for (const entry of this.leases.values()) {
      if (entry.conversationId === input.conversationId) {
        entry.campaignId = input.campaignId;
        entry.branchId = input.branchId;
        if (input.label !== undefined) entry.label = input.label;
        entry.leaseAtMs = nowMs;
        updated = true;
      }
    }
    if (updated) {
      this.latestBlur = null;
    }
    return updated;
  }

  /**
   * Zero-disk-I/O heartbeat refresh. Returns `{ hit: false }` if the `turnId` is not currently in
   * the lease map (e.g. right after an MCP server restart), allowing the caller to fall through
   * and re-register via `upsertBeacon`.
   */
  refreshHeartbeat(input: {
    turnId: string;
    floor?: number;
    nowMs?: number;
    ttlMs?: number;
  }): { hit: boolean; highestFloor: number; entry?: TurnLeaseEntry } {
    const nowMs = input.nowMs ?? Date.now();
    const ttlMs = input.ttlMs ?? FOREGROUND_LEASE_TTL_MS;
    this.pruneExpired(nowMs, ttlMs);

    const existing = this.leases.get(input.turnId);
    if (!existing) {
      return { hit: false, highestFloor: 0 };
    }
    if (typeof input.floor === 'number' && Number.isFinite(input.floor) && input.floor > existing.floor) {
      existing.floor = input.floor;
    }
    existing.leaseAtMs = nowMs;
    return {
      hit: true,
      highestFloor: this.getHighestFloorForCampaign(existing.campaignId),
      entry: existing,
    };
  }

  blurTurn(input: {
    turnId: string;
    campaignId?: string;
    branchId?: string;
    nowMs?: number;
    ttlMs?: number;
  }): { remainingLeader: TurnLeaseEntry | null; blurEvent: TurnBlurEvent | null } {
    const nowMs = input.nowMs ?? Date.now();
    const ttlMs = input.ttlMs ?? FOREGROUND_LEASE_TTL_MS;
    const removed = this.leases.get(input.turnId);
    this.leases.delete(input.turnId);

    const remainingLeader = this.getActiveLeader(nowMs, ttlMs);
    if (!remainingLeader) {
      const campId = input.campaignId || removed?.campaignId || '';
      const branchId = input.branchId || removed?.branchId;
      if (campId) {
        this.latestBlur = {
          campaignId: campId,
          branchId,
          updatedAt: new Date(nowMs).toISOString(),
          atMs: nowMs,
        };
      }
    }
    return { remainingLeader, blurEvent: this.latestBlur };
  }

  clearCampaignLeases(campaignId?: string): void {
    if (!campaignId) {
      this.leases.clear();
      return;
    }
    for (const [id, entry] of this.leases.entries()) {
      if (entry.campaignId === campaignId) {
        this.leases.delete(id);
      }
    }
  }

  getLatestBlur(): TurnBlurEvent | null {
    return this.latestBlur;
  }

  get size(): number {
    return this.leases.size;
  }
}
