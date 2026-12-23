import { describe, expect, it } from 'vitest';
import { defaultRuleEnv } from '../src/rules/paths';

describe('defaultRuleEnv', () => {
  it('reads Windows environment variables with sensible fallbacks', () => {
    const env = defaultRuleEnv();
    expect(env.temp).toBe(process.env.TEMP ?? process.env.TMP ?? '');
    expect(typeof env.localAppData).toBe('string');
    expect(typeof env.appData).toBe('string');
    expect(typeof env.userProfile).toBe('string');
    expect(typeof env.windowsDir).toBe('string');
    expect(typeof env.programData).toBe('string');
  });
});
