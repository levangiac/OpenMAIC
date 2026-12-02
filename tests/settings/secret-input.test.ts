import { describe, expect, it } from 'vitest';

import { normalizeSecretInput } from '@/lib/model-settings/secret-input';

describe('normalizeSecretInput', () => {
  it('leaves a clean key alone', () => {
    expect(normalizeSecretInput('sk-proj-AbC123_-xyz')).toBe('sk-proj-AbC123_-xyz');
  });

  it('removes surrounding whitespace and line breaks', () => {
    expect(normalizeSecretInput('  sk-abc  ')).toBe('sk-abc');
    expect(normalizeSecretInput('sk-abc\n')).toBe('sk-abc');
    expect(normalizeSecretInput('sk-\r\nabc')).toBe('sk-abc');
  });

  it('removes an Authorization scheme copied with the key', () => {
    expect(normalizeSecretInput('Bearer sk-abc')).toBe('sk-abc');
    expect(normalizeSecretInput('bearer   sk-abc')).toBe('sk-abc');
  });

  it('removes quotes copied from an .env line or a JSON value', () => {
    expect(normalizeSecretInput('"sk-abc"')).toBe('sk-abc');
    expect(normalizeSecretInput("'sk-abc'")).toBe('sk-abc');
    expect(normalizeSecretInput('"Bearer sk-abc"')).toBe('sk-abc');
  });

  it('keeps quotes that are not a matching pair', () => {
    expect(normalizeSecretInput('"sk-abc')).toBe('"sk-abc');
    expect(normalizeSecretInput("sk-abc'")).toBe("sk-abc'");
  });

  it('does not treat a key that merely starts with the word as a scheme', () => {
    expect(normalizeSecretInput('Bearerabc')).toBe('Bearerabc');
    expect(normalizeSecretInput('Bearer')).toBe('Bearer');
  });

  it('returns an empty string for blank input', () => {
    expect(normalizeSecretInput('')).toBe('');
    expect(normalizeSecretInput(' \n ')).toBe('');
  });
});
