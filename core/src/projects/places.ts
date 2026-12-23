import { realpathSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { canonicalizePath, gradeTempLocation } from '../cleaner/guard';
import type { RuleEnv } from '../rules/paths';
import type { ProjectPlaces, ProjectRecord } from './types';

/** Shown to the user as it is. */
export const TOOL_FILES_REASON =
  "Part of a tool's own files. The tool may stop working until its packages are installed again.";
export const TEMP_FOLDER_REASON = 'in the Temp folder — cleaned with the temporary files once it is a day old';

function key(path: string): string {
  return canonicalizePath(path).toLowerCase();
}

/**
 * Below a dot-folder directly in a user profile (.config, .claude, .cache): that is where tools keep their own
 * packages. A dot-folder anywhere else is an ordinary folder.
 */
export function isToolFolderPath(path: string, userProfile = process.env.USERPROFILE ?? ''): boolean {
  if (userProfile.length === 0) return false;
  const profile = key(userProfile);
  const target = key(path);
  if (target.startsWith(`${profile}\\`)) return isDotName(target.slice(profile.length + 1).split('\\')[0]);
  // A scan as administrator also sees the profiles of the other accounts on this PC.
  const users = dirname(profile);
  if (basename(users) !== 'users' || !target.startsWith(`${users}\\`)) return false;
  return isDotName(target.slice(users.length + 1).split('\\')[1]);
}

function isDotName(name: string | undefined): boolean {
  return name !== undefined && name.length > 1 && name.startsWith('.');
}

export function isInsideAny(path: string, folders: readonly string[]): boolean {
  const target = key(path);
  return folders.some((folder) => target === key(folder) || target.startsWith(`${key(folder)}\\`));
}

/** Where project folders are judged differently. Temp folders are listed only when the Temp rule cleans them. */
export function projectPlaces(env: RuleEnv): ProjectPlaces {
  const guard = {
    systemRoot: env.windowsDir || undefined,
    programData: env.programData || undefined,
    userProfile: env.userProfile || undefined,
    localAppData: env.localAppData || undefined,
  };
  const temps = [env.temp, env.windowsDir ? join(env.windowsDir, 'Temp') : ''].filter((path) => path.trim() !== '');
  return {
    userProfile: env.userProfile || undefined,
    tempFolders: temps.flatMap((path) => {
      const real = realFolder(path);
      return real !== null && gradeTempLocation(real, guard) !== null ? [real] : [];
    }),
  };
}

/** The long path, as the scan names it. Null when missing or reached through a link: the Temp rule skips those too. */
function realFolder(path: string): string | null {
  try {
    const real = canonicalizePath(realpathSync.native(path));
    return key(real) === key(path) || /~\d/.test(path) ? real : null;
  } catch {
    return null;
  }
}

/** A scan saved by an older Dust can still call a tool's own packages safe. */
export function regradeToolProjects(projects: ProjectRecord[], userProfile?: string): ProjectRecord[] {
  return projects.map((project) => {
    const { restorability } = project;
    if (restorability.grade !== 'green' || !holdsToolFiles(project.path, project.nodeModules.paths, userProfile)) {
      return project;
    }
    return {
      ...project,
      restorability: { ...restorability, grade: 'yellow', reasons: [TOOL_FILES_REASON, ...restorability.reasons] },
      evidence: [...project.evidence, TOOL_FILES_REASON],
    };
  });
}

export function holdsToolFiles(root: string, modules: ReadonlyArray<{ path: string }>, userProfile?: string): boolean {
  return [root, ...modules.map((entry) => entry.path)].some((path) => isToolFolderPath(path, userProfile));
}
