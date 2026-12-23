import { projectPlaces } from '../../projects/places';
import type { ProjectOptions } from '../../projects/types';
import { dropNeverOffered } from '../never-offer';
import type { RuleEnv } from '../paths';
import { scopeRuleToRoot } from '../scope';
import type { Rule } from '../types';
import { largeFilesRule } from './large-files';
import { npmProjectModulesRule } from './npm-project-modules';
import { recycleBinRule } from './recycle-bin';
import type { RecycleBinInfo } from './recycle-bin';
import { systemTempRule } from './system-temp';
import { windowsLeftoverRules } from './windows-leftovers';

/** Places Windows itself defines, and the packages of projects. Everything else is found by `detectRemovable`. */
export function createInventoryRules(
  env: RuleEnv,
  options: {
    recycleBin?: { enumerate?: () => RecycleBinInfo | Promise<RecycleBinInfo> };
    projects?: ProjectOptions;
  } = {},
): Rule[] {
  return [
    systemTempRule(env),
    recycleBinRule(options.recycleBin),
    ...windowsLeftoverRules(env, { now: options.projects?.now }),
    largeFilesRule(env),
    npmProjectModulesRule({ ...projectPlaces(env), ...options.projects }),
  ].map((rule) => scopeRuleToRoot(dropNeverOffered(rule, env)));
}
