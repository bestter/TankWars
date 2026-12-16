import { describe, expect, it } from 'vitest';
import { isParticipation, parseCreatedParticipation, reconcileSlotNames, type OnlineParticipation } from '../onlineParticipation';

const host: OnlineParticipation = {
  version: 1, room: 'synthetic-room', slot: 0, token: 'synthetic-host', name: 'Host',
  engaged: true, mode: 'host', slots: [
    { slot: 0, type: 'human', url: 'https://example.test/?room=synthetic-room&slot=0&token=synthetic-host' },
    { slot: 1, type: 'human', url: 'https://example.test/?room=synthetic-room&slot=1&token=synthetic-guest' },
  ],
};

describe('isParticipation', () => {
  it('accepts a guest before or after joining and an engaged host with invitations', () => {
    const guest = { ...host, slot: 1, mode: 'guest', slots: [], name: '', engaged: false };
    expect(isParticipation(guest)).toBe(true);
    expect(isParticipation({ ...guest, name: 'Guest', engaged: true })).toBe(true);
    expect(isParticipation(host)).toBe(true);
  });
  it('accepts the name boundary and host rosters of two to four players', () => {
    expect(isParticipation({ ...host, name: 'X'.repeat(16) })).toBe(true);
    for (const length of [2, 3, 4]) {
      const slots = [...host.slots, ...Array.from({ length: length - 2 }, (_, index) => (
        { slot: index + 2, type: 'ai', aiProfile: 'v1-random', url: null }
      ))];
      expect(isParticipation({ ...host, slots })).toBe(true);
    }
  });
  it.each([
    null, [], {}, { ...host, version: 2 }, { ...host, room: ' ' },
    { ...host, room: '../admin' }, { ...host, room: 'a/b' },
    { ...host, slot: -1 }, { ...host, slot: 4 }, { ...host, slot: 0.5 }, { ...host, slot: '0' },
    { ...host, token: '' }, { ...host, name: 1 }, { ...host, name: 'X'.repeat(17) },
    { ...host, name: ' ' }, { ...host, engaged: 'true' }, { ...host, mode: 'unknown' },
    { ...host, slots: null }, { ...host, slots: [] }, { ...host, slots: [host.slots[0]] },
    { ...host, slots: [...host.slots, ...host.slots, host.slots[0]] },
    { ...host, mode: 'guest' }, { ...host, slot: 1 },
  ])('rejects malformed or incompatible participation %#', value => {
    expect(isParticipation(value)).toBe(false);
  });
  it.each([
    { slot: 1, type: 'human', url: host.slots[0].url },
    { slot: 0, type: 'unknown', url: host.slots[0].url },
    { slot: 0, type: 'human', url: null },
    { slot: 0, type: 'human', url: 'not-a-url' },
    { slot: 0, type: 'human', url: 'javascript:alert(1)' },
    { slot: 0, type: 'human', url: 'https://example.test/?room=other&slot=0&token=synthetic-host' },
    { slot: 0, type: 'human', url: 'https://example.test/?room=synthetic-room&slot=1&token=synthetic-host' },
    { slot: 0, type: 'human', url: 'https://example.test/?room=synthetic-room&slot=0&token=other' },
    { slot: 0, type: 'human', url: 'https://example.test/?room=synthetic-room&slot=0' },
    { slot: 0, type: 'ai', url: host.slots[0].url, aiProfile: 'v1-random' },
    { slot: 0, type: 'ai', url: null },
  ])('rejects malformed host invitation entries %#', entry => {
    expect(isParticipation({ ...host, slots: [entry, host.slots[1]] })).toBe(false);
  });
});

describe('host seat (#491)', () => {
  const aiFirst = [
    { slot: 0, type: 'ai', aiProfile: 'v1-random', url: null, name: 'Simple' },
    { slot: 1, type: 'human', name: 'Host', url: 'https://example.test/?room=synthetic-room&slot=1&token=synthetic-host' },
    { slot: 2, type: 'human', url: 'https://example.test/?room=synthetic-room&slot=2&token=synthetic-guest' },
  ];
  it('accepts a host on the first human seat when an AI plays first', () => {
    expect(isParticipation({ ...host, slot: 1, slots: aiFirst })).toBe(true);
    expect(isParticipation({ ...host, slot: 0, slots: aiFirst })).toBe(false);
    expect(isParticipation({ ...host, slot: 2, slots: aiFirst })).toBe(false);
  });
  it('keeps the invitations of a refused v8 host and rejects inconsistent reservations', () => {
    expect(isParticipation({ ...host, engaged: false })).toBe(true);
    const named = { ...host, slot: 1, slots: aiFirst };
    expect(isParticipation({ ...named, name: 'Other' })).toBe(false);
    expect(isParticipation({ ...named, slotNames: ['Simple', 'Host', 'Bob'] })).toBe(true);
    for (const slotNames of [['Simple', 'Host'], ['Simple', 'Host', 'host'], ['Simple', 'Host', '\ud83d'],
      ['Other', 'Host', null], ['Simple', null, null], ['Simple', 'Other', null]]) {
      expect(isParticipation({ ...named, slotNames })).toBe(false);
    }
    const guest = { ...host, mode: 'guest', slots: [] };
    expect(isParticipation({ ...guest, slotNames: ['Other', null] })).toBe(false);
    expect(isParticipation({ ...guest, slotNames: ['Host', null] })).toBe(true);
  });
  it('rejects names on guest seats, invalid names and duplicates', () => {
    const withGuestName = aiFirst.map((entry) => entry.slot === 2 ? { ...entry, name: 'Guest' } : entry);
    expect(isParticipation({ ...host, slot: 1, slots: withGuestName })).toBe(false);
    for (const name of ['', ' Host', 'X'.repeat(17), 42, 'simple']) {
      const slots = aiFirst.map((entry) => entry.slot === 1 ? { ...entry, name } : entry);
      expect(isParticipation({ ...host, slot: 1, slots })).toBe(false);
    }
  });
});

describe('reconcileSlotNames', () => {
  const guest: OnlineParticipation = { ...host, slot: 1, mode: 'guest', slots: [], name: 'Pilot', engaged: true };

  it.each([0, 1, 2.5, 5, NaN, Infinity])('rejects invalid seat count %s', count => {
    expect(reconcileSlotNames(guest, count, undefined, [])).toBeNull();
  });

  it.each([
    { names: ['Host'], count: 2 },
    { names: ['Host', 'Pilot', 'AI'], count: 2 },
    { names: ['Host', 'host'], count: 2 },
    { names: ['Host', ' Pilot'], count: 2 },
    { names: ['Host', '\ud83d'], count: 2 },
    { names: new Array<string | null>(2), count: 2 },
  ])('rejects incomplete or invalid reservations %#', ({ names, count }) => {
    expect(reconcileSlotNames(guest, count, names, [])).toBeNull();
  });

  it.each([
    { slot: -1, name: 'Pilot' }, { slot: 0.5, name: 'Pilot' }, { slot: 2, name: 'Pilot' },
    { slot: 1, name: '' }, { slot: 1, name: ' Pilot' }, { slot: 1, name: 'X'.repeat(17) },
    { slot: 1, name: '\ude00' },
  ])('rejects an invalid presence entry %#', entry => {
    expect(reconcileSlotNames(guest, 2, undefined, [entry])).toBeNull();
    expect(reconcileSlotNames(guest, 2, ['Host', 'Pilot'], [entry])).toBeNull();
  });

  it('rejects duplicate presence slots and disagreement with a full reservation list', () => {
    const presence = { slot: 1, name: 'Pilot' };
    expect(reconcileSlotNames(guest, 2, undefined, [presence, presence])).toBeNull();
    expect(reconcileSlotNames(guest, 2, ['Host', 'Other'], [presence])).toBeNull();
  });

  it('keeps the names of absent seats and accepts matching presence', () => {
    const restored = { ...guest, slotNames: ['Host', null, null] };
    const presence = [{ slot: 1, name: 'Pilot😀' }];
    const updated = ['Host', 'Pilot😀', null];
    const fromPresence = reconcileSlotNames(restored, 3, undefined, presence);
    const fromReservations = reconcileSlotNames(restored, 3, updated, presence);
    expect(fromPresence).toEqual(updated);
    expect(fromReservations).toEqual(updated);
    expect(fromReservations).not.toBe(updated);
    updated[2] = 'Late';
    expect(fromReservations).toEqual(['Host', 'Pilot😀', null]);
    expect(restored.slotNames).toEqual(['Host', null, null]);
  });
});

describe('parseCreatedParticipation', () => {
  it('extracts the host credentials and preserves every invitation without mutating the response', () => {
    const slots = [{ ...host.slots[0], name: 'Host' }, host.slots[1]];
    const response = { roomId: host.room, slots: structuredClone(slots) };
    const before = structuredClone(response);
    expect(parseCreatedParticipation(response)).toEqual({ ...host, slots });
    expect(response).toEqual(before);
  });
  it('takes the first human seat and its reserved name when an AI plays first', () => {
    const slots = [
      { slot: 0, type: 'ai', aiProfile: 'v4-smart', url: null, name: 'Expert' },
      { slot: 1, type: 'human', name: 'Alice', url: 'https://example.test/?room=synthetic-room&slot=1&token=synthetic-host' },
    ];
    expect(parseCreatedParticipation({ roomId: host.room, slots })).toMatchObject({ slot: 1, name: 'Alice', token: 'synthetic-host' });
  });
  it.each([
    null, [], {}, { roomId: host.room, slots: null }, { roomId: host.room, slots: [] },
    { roomId: host.room, slots: [null] }, { roomId: host.room, slots: [{ url: 42 }] },
    { roomId: host.room, slots: [{ url: 'not-a-url' }, host.slots[1]] },
    { roomId: 'other', slots: host.slots },
    { roomId: host.room, slots: [{ slot: 0, type: 'human', url: 'https://example.test/?room=synthetic-room&slot=0' }, host.slots[1]] },
    { roomId: host.room, slots: [host.slots[0], { ...host.slots[1], slot: 3 }] },
  ])('rejects invalid external room responses without throwing %#', response => {
    expect(parseCreatedParticipation(response)).toBeNull();
  });
  it.each([undefined, '', ' ', ' Host', 'X'.repeat(17)])('rejects a host name that cannot be restored %#', name => {
    const slots = [{ ...host.slots[0], name }, host.slots[1]];
    expect(parseCreatedParticipation({ roomId: host.room, slots })).toBeNull();
  });
});
