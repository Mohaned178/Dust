import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { windowsPlace } from '../system/known-folders';
import type { WindowsPlace } from '../system/known-folders';

export interface RuleEnv {
  temp: string;
  localAppData: string;
  appData: string;
  userProfile: string;
  windowsDir: string;
  programData: string;
}

/**
 * The environment variables come first, so a copy of Dust started with its own ones stays inside them. Windows is only
 * asked for a place whose variable is missing or empty.
 */
export function defaultRuleEnv(ask: (place: WindowsPlace) => string | null = windowsPlace): RuleEnv {
  const place = (name: WindowsPlace): string => ask(name) ?? '';
  const localAppData = process.env.LOCALAPPDATA || place('localAppData');
  return {
    temp: process.env.TEMP || process.env.TMP || tempUnder(localAppData),
    localAppData,
    appData: process.env.APPDATA || place('appData'),
    userProfile: process.env.USERPROFILE || place('userProfile'),
    windowsDir: process.env.SystemRoot || process.env.windir || place('windowsDir'),
    programData: process.env.ProgramData || place('programData'),
  };
}

/** Windows finds the temporary folder through the same variables, so only its usual place is left to try. */
function tempUnder(localAppData: string): string {
  if (localAppData === '') return '';
  const temp = join(localAppData, 'Temp');
  return existsSync(temp) ? temp : '';
}
