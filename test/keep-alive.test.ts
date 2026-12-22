import { describe, expect, it } from 'vitest';
import { createDefaultRepoConfig } from '../src/core/config.js';
import { keepAliveDelaySeconds } from '../src/core/runtime.js';

describe('keep-alive restart delay', () => {
  const live = () => {
    const repo = createDefaultRepoConfig('acme', 'shop');
    repo.writeMode = 'live';
    return repo;
  };

  it('restarts after 60 seconds by default once a real run ends', () => {
    expect(keepAliveDelaySeconds(live(), 900)).toBe(60);
  });

  it('waits 10 minutes after a run shorter than a minute, so it never loops', () => {
    expect(keepAliveDelaySeconds(live(), 5)).toBe(600);
  });

  it('follows keepAliveSeconds and can be turned off', () => {
    const repo = live();
    repo.keepAliveSeconds = 120;
    expect(keepAliveDelaySeconds(repo, 900)).toBe(120);
    repo.keepAliveSeconds = 0;
    expect(keepAliveDelaySeconds(repo, 900)).toBeNull();
  });

  it('never restarts anything in read-only mode', () => {
    const repo = live();
    repo.writeMode = 'read_only';
    expect(keepAliveDelaySeconds(repo, 900)).toBeNull();
  });
});
