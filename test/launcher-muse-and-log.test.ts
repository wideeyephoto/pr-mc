import { describe, expect, it } from 'vitest';
import path from 'node:path';
import { museExecArgs, readableLogLine, roleLogPath } from '../src/launchers/index.js';

describe('muse launch arguments', () => {
  it('always passes the full runbook file and never asks the user', () => {
    const args = museExecArgs('C:/p/pr_mc-muse-1.md', 'C:/wt', 'muse-wonder-1.0');
    expect(args).toEqual([
      'exec',
      '--prompt-file',
      'C:/p/pr_mc-muse-1.md',
      '--workspace',
      'C:/wt',
      '--json',
      '--yolo',
      '--disable-request-user-input',
      '--model',
      'muse-wonder-1.0',
    ]);
  });

  it('leaves the model out when none is set', () => {
    expect(museExecArgs('a.md', 'w')).not.toContain('--model');
  });
});

describe('role log', () => {
  it('lives under logs/<owner>-<repo>/<role>.log', () => {
    expect(roleLogPath('/data', 'wideeyephoto/lets-get-quoted', 'pr_mc')).toBe(
      path.join('/data', 'logs', 'wideeyephoto-lets-get-quoted', 'pr_mc.log'),
    );
  });

  const base = {
    id: '1',
    repoId: 'o/r',
    role: 'pr_mc' as const,
    client: 'muse' as const,
    leaseId: 'l',
    at: '2026-12-22T15:50:07.000Z',
  };

  it('shortens JSON events to their type and text', () => {
    const line = readableLogLine({ ...base, stream: 'stdout', text: '{"type":"message","text":"Merged #5521"}' });
    expect(line).toBe('15:50:07 stdout message: Merged #5521');
  });

  it('reads nested items', () => {
    const line = readableLogLine({
      ...base,
      stream: 'stdout',
      text: '{"type":"item.completed","item":{"type":"command_execution","command":"gh api repos/x"}}',
    });
    expect(line).toBe('15:50:07 stdout item.completed: gh api repos/x');
  });

  it('keeps plain lines and folds whitespace', () => {
    const line = readableLogLine({ ...base, stream: 'system', text: 'Spawned muse\n  headless runner' });
    expect(line).toBe('15:50:07 system Spawned muse headless runner');
  });
});
