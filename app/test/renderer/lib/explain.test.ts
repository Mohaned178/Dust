import { ABOUT_KINDS } from '@dust/core';
import { describe, expect, it } from 'vitest';
import { canUndo, checkText, crashCause, explain, itemTitle } from '../../../renderer/src/lib/explain';

const path = 'C:\\Users\\x\\AppData\\Local\\Vendor\\Cache';
const owner = { key: 'app:v', name: 'Vendor App', kind: 'app' as const, within: 'Cache' };

describe('explain', () => {
  it.each(ABOUT_KINDS)('says what %s is and what follows, with and without a known program', (kind) => {
    for (const known of [owner, undefined]) {
      const text = explain({ path, about: { kind }, grade: 'review', owner: known });
      for (const part of [text.title, text.what, text.after]) expect(part.trim().length).toBeGreaterThan(3);
      expect(text.what).toMatch(/^[A-Z“].*[.]$/);
      expect(text.after).toMatch(/^[A-Z“].*[.]$/);
      // A review item is never called safe.
      expect(Object.values(text).join(' ')).not.toMatch(/\bsafe\b/i);
    }
  });

  it('names the program when it is known, and does not invent one', () => {
    expect(explain({ path, about: { kind: 'web-data' }, grade: 'safe', owner }).what).toContain('Vendor App');
    const folder = { ...owner, kind: 'folder' as const, name: 'Cache' };
    expect(explain({ path, about: { kind: 'web-data' }, grade: 'safe', owner: folder }).what).toContain('its program');
  });

  it('says that packages without a list do not come back', () => {
    const about = { kind: 'node-modules' as const };
    expect(explain({ path, about, grade: 'review', recovery: { kind: 'junk', text: 'x' } }).comesBack).toBe('No');
    expect(explain({ path, about, grade: 'safe', recovery: { kind: 'regenerate', text: 'npm ci' } }).comesBack).toBe(
      'Yes',
    );
  });

  it('asks for a new scan when the saved one does not say what was found', () => {
    expect(explain({ path, grade: 'safe' }).what).toMatch(/scan again/i);
    // Saved by a newer Dust.
    expect(explain({ path, about: { kind: 'something-new' as never }, grade: 'safe' }).what).toMatch(/scan again/i);
  });

  it('lists what is known only by its name under that name', () => {
    expect(itemTitle(path, { kind: 'web-data' })).toBe('Web cache');
    expect(itemTitle(path, { kind: 'named-cache' })).toBe('Cache');
    expect(itemTitle(path, undefined)).toBe('Cache');
  });

  it('promises undo only for what goes to the holding area', () => {
    expect(canUndo({ about: { kind: 'named-cache' }, grade: 'review' })).toBe(true);
    expect(canUndo({ about: { kind: 'web-data' }, grade: 'safe' })).toBe(false);
    expect(canUndo({ about: { kind: 'recycle-bin' }, grade: 'review' })).toBe(false);
    expect(canUndo({ about: { kind: 'system-crash' }, grade: 'review' })).toBe(false);
  });

  it('puts the measured values into the checks', () => {
    expect(checkText({ id: 'dump-headers', ok: true, total: 1 })).toBe(
      '1 file checked, it starts with a valid crash dump header',
    );
    expect(checkText({ id: 'age-limit', ok: true, old: 1200, recent: 3 })).toBe(
      '1,200 of 1,203 entries are older than 24 hours. The 3 newer ones stay',
    );
    expect(checkText({ id: 'no-links', ok: false, links: 1 })).toContain('1 link to other places');
  });

  it('puts common crash codes into words and shows others as they are', () => {
    expect(crashCause('0xC0000005')).toBe('Access violation (0xC0000005)');
    expect(crashCause('0x12345678')).toBe('Code 0x12345678');
    expect(crashCause(null)).toBeNull();
  });
});
