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

describe('saved runbook scripts', () => {
  it('ignores a saved script that is not plain text', async () => {
    const { createDefaultRepoConfig } = await import('../src/core/config.js');
    const { getEffectiveTemplate, DEFAULT_PR_MC_SCRIPT } = await import('../src/core/templates.js');
    const repo = createDefaultRepoConfig('acme', 'shop');
    // What Windows PowerShell 5.1 sends for Get-Content output passed through ConvertTo-Json
    (repo as { customScripts: unknown }).customScripts = {
      pr_mc: { default: { value: 'rules', PSPath: 'C:\\x.md' } },
    };
    expect(getEffectiveTemplate(repo, 'pr_mc', 'muse')).toBe(DEFAULT_PR_MC_SCRIPT);
  });

  it('uses a plain-text script', async () => {
    const { createDefaultRepoConfig } = await import('../src/core/config.js');
    const { getEffectiveTemplate } = await import('../src/core/templates.js');
    const repo = createDefaultRepoConfig('acme', 'shop');
    repo.customScripts = { pr_mc: { default: '# LGQ runbook {{lease_id}}' } };
    expect(getEffectiveTemplate(repo, 'pr_mc', 'muse')).toBe('# LGQ runbook {{lease_id}}');
  });
});

describe('Muse event stream in the role log', () => {
  const at = '2026-12-22T15:55:47.000Z';
  const line = (payload_type: string, payload: unknown, extra: Record<string, unknown> = {}) =>
    readableLogLine({
      id: '1',
      repoId: 'o/r',
      role: 'pr_mc',
      client: 'muse',
      leaseId: 'l',
      at,
      stream: 'stdout',
      text: JSON.stringify({ schema_version: 1, record_type: 'event', payload_type, payload, ...extra }),
    });

  it('drops bookkeeping events', () => {
    expect(line('task.lifecycle.accepted', { event: { kind: 'accepted' } })).toBeNull();
    expect(line('task.stream.linked', {})).toBeNull();
    expect(line('runtime.command.accepted', {}, { record_type: 'reconciliation' })).toBeNull();
    expect(line('task.lifecycle.proposed', { event: { task_kind: 'model.meta.response' } })).toBeNull();
    expect(line('tool.result', { correlation_facts: { outcome: 'success', tool_name: 'powershell' } })).toBeNull();
  });

  it('names tool calls and commands', () => {
    expect(line('task.lifecycle.proposed', { event: { task_kind: 'tool.mcp__pr_mc__heartbeat' } })).toBe(
      '15:55:47 stdout tool pr-mc heartbeat',
    );
    const chunk = JSON.stringify({ chunk_id: 'exec-1-1', command: 'git fetch origin main --quiet', output: 'x' });
    expect(line('task.lifecycle.output', { event: { chunk } })).toBe('15:55:47 stdout ran git fetch origin main --quiet');
  });

  it('flags failed tools and shows what Muse says', () => {
    expect(line('tool.result', { correlation_facts: { outcome: 'error', tool_name: 'powershell' } })).toBe(
      '15:55:47 stdout FAIL powershell error',
    );
    expect(line('turn.output.text', { text: 'Merged #5521 on its train run.' })).toBe(
      '15:55:47 stdout says Merged #5521 on its train run.',
    );
  });
});
