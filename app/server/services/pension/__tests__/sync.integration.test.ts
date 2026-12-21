import path from 'path';
import { spawnSync } from 'child_process';
import { describe, expect, it } from 'vitest';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const electronBinary = require('electron');

describe('pension sync', () => {
  it('links funds to accounts and records dated balances in a real database', () => {
    const result = spawnSync(electronBinary, [path.join(__dirname, 'sync.integration.runner.cjs')], {
      encoding: 'utf8',
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', TZ: 'UTC' },
      timeout: 60_000,
    });
    expect(result.status, result.stderr || result.stdout).toBe(0);
    expect(result.stdout).toContain('pension-sync:ok');
  });
});
