import { decodeSheet } from '../folio/sheet.mjs';

const missing = Object.freeze({ state: 'cold', page: null, error: '' });

export class PageStore {
  constructor(volume, notify) {
    this.volume = volume;
    this.notify = notify;
    this.states = new Map();
    this.pending = new Map();
    this.latest = new Map();
  }

  state(id) {
    return this.states.get(id) ?? missing;
  }

  ready(id) {
    return this.state(id).page;
  }

  loaded() {
    return [...this.states.values()]
      .filter((record) => record.state === 'ready')
      .map((record) => record.page)
      .sort((first, second) => first.entry.ordinal - second.entry.ordinal);
  }

  set(id, state, page = null, error = '') {
    this.states.set(id, { state, page, error });
    this.notify();
  }

  clear() {
    for (const record of this.pending.values()) {
      record.controller.abort();
    }
    this.pending.clear();
  }

  open(entry, owner, { retry = false, use = 'manual', pin = null } = {}) {
    const record = this.pending.get(entry.id);
    if (record) {
      record.uses.add(use);
      if (pin !== null) {
        record.pins.add(pin);
      }
      return record.promise;
    }
    const existing = this.state(entry.id);
    if (existing.state === 'ready') {
      return Promise.resolve(existing.page);
    }
    if (existing.state === 'error' && !retry) {
      return Promise.resolve(null);
    }
    const fresh = {
      controller: new AbortController(),
      uses: new Set([use]),
      pins: new Set(pin === null ? [] : [pin]),
      promise: null,
    };
    this.pending.set(entry.id, fresh);
    this.latest.set(entry.id, fresh);
    fresh.promise = this.read(entry, owner, fresh).finally(() => {
      if (this.pending.get(entry.id) === fresh) {
        this.pending.delete(entry.id);
      }
    });
    return fresh.promise;
  }

  async read(entry, owner, record) {
    this.set(entry.id, 'reading');
    try {
      const raw = await this.volume.read(entry, owner, { signal: record.controller.signal });
      if (this.latest.get(entry.id) !== record) {
        return null;
      }
      const page = decodeSheet(raw, entry);
      this.set(entry.id, 'ready', page);
      return page;
    } catch (error) {
      if (this.latest.get(entry.id) !== record) {
        return null;
      }
      const aborted = error?.name === 'AbortError';
      this.set(entry.id, aborted ? 'aborted' : 'error', null, aborted ? '' : (error.message || '读取失败'));
      return null;
    }
  }

  /**
   * Abort reads that exist only to preview pages that are no longer on screen.
   * A read is spared when another purpose still needs it (comparison, manual
   * retry) or when a handoff snapshot has claimed it.
   */
  abortPreview(keep = new Set()) {
    for (const [id, record] of this.pending) {
      if (keep.has(id) || record.pins.size > 0) {
        continue;
      }
      if ([...record.uses].some((use) => use !== 'window')) {
        continue;
      }
      this.pending.delete(id);
      record.controller.abort();
    }
  }

  /**
   * Claim the pages of a handoff snapshot and wait for reads already in flight.
   * Claimed reads survive a window change; pages that were never started keep
   * their current state and remain missing from the packet.
   */
  async settle(entries) {
    const pin = Object.freeze({});
    const claimed = [];
    for (const entry of entries) {
      const record = this.pending.get(entry.id);
      if (record) {
        record.pins.add(pin);
        claimed.push(record);
      }
    }
    try {
      await Promise.all(claimed.map((record) => record.promise));
    } finally {
      for (const record of claimed) {
        record.pins.delete(pin);
      }
    }
  }
}
