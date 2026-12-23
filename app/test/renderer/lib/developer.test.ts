import { describe, expect, it } from 'vitest';
import { plainReason, projectSubline, recommendedProjects } from '../../../renderer/src/lib/developer';
import { makeDevProject } from '../../renderer/fakes';

describe('developer helpers', () => {
  it('says why a project is not offered in plain words, never in engine terms', () => {
    const reasons = [
      'part of an installed app — not offered',
      'global install root — not offered (Phase 2)',
      'pnpm is not supported — Phase 2',
      'yarn 3 (Berry) is not supported — Phase 2',
      "Yarn Plug'n'Play project — no node_modules to clean",
      'no manifest or lockfile found — node_modules cannot be recreated',
      'something new — Phase 3',
    ];
    const plain = reasons.map(plainReason);
    expect(plain).toEqual([
      'Part of an installed app. Deleting it could break that app.',
      'Part of a global install. Deleting it could break those tools.',
      'Dust cannot rebuild pnpm projects yet.',
      'Dust cannot rebuild yarn 3 (Berry) projects yet.',
      'Uses Yarn Plug’n’Play, so there is no node_modules to clean.',
      'Nothing here to rebuild it from.',
      'Something new.',
    ]);
    for (const line of plain) expect(line).not.toMatch(/phase/i);
  });

  it('warns about a tool’s own packages and never selects them as safe', () => {
    const reason = "Part of a tool's own files. The tool may stop working until its packages are installed again.";
    const tool = makeDevProject({ offered: true, pinned: false, grade: 'yellow', reasons: [reason] });
    const own = makeDevProject({ offered: true, pinned: false, grade: 'green', reasons: [] });
    expect(projectSubline(tool)).toBe(reason);
    expect(recommendedProjects([{ id: 'dead', label: '', projects: [tool, own] }])).toEqual([own]);
  });

  it('says that a project in Temp is cleaned with the temporary files', () => {
    const reasons = ['in the Temp folder — cleaned with the temporary files once it is a day old'];
    expect(projectSubline(makeDevProject({ offered: false, reasons }))).toBe(
      'In the Temp folder. Dust cleans it with the temporary files.',
    );
  });

  it('makes one sentence of a reason about a Rust or .NET project', () => {
    expect(plainReason('no Cargo.lock: dependency versions may change')).toBe(
      'No Cargo.lock: dependency versions may change.',
    );
    expect(plainReason('programs started from the bin folder may have saved files in it')).toBe(
      'Programs started from the bin folder may have saved files in it.',
    );
    expect(plainReason('The tool may stop working.')).toBe('The tool may stop working.');
  });

  it('joins several reasons once each', () => {
    const project = makeDevProject({
      offered: false,
      reasons: ['part of an installed app — not offered', 'no manifest or lockfile found — cannot be recreated'],
    });
    expect(projectSubline(project)).toBe(
      'Part of an installed app. Deleting it could break that app. Nothing here to rebuild it from.',
    );
  });
});
