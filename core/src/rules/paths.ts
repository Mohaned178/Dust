export interface RuleEnv {
  temp: string;
  localAppData: string;
  appData: string;
  userProfile: string;
  windowsDir: string;
  programData: string;
}

export function defaultRuleEnv(): RuleEnv {
  return {
    temp: process.env.TEMP ?? process.env.TMP ?? '',
    localAppData: process.env.LOCALAPPDATA ?? '',
    appData: process.env.APPDATA ?? '',
    userProfile: process.env.USERPROFILE ?? '',
    windowsDir: process.env.SystemRoot ?? process.env.windir ?? '',
    programData: process.env.ProgramData ?? '',
  };
}
