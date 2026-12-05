import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { organizationFolder } from '../src/settings.js';
import { studioFolder } from '../src/studio-folder.js';

describe('tests never touch the real Studio folder', () => {
  it('points the settings and the Organization Artifacts library at a temporary folder', () => {
    const real = path.join(os.homedir(), '.orkest-studio');
    expect(studioFolder()).not.toBe(real);
    expect(studioFolder().startsWith(os.tmpdir())).toBe(true);
    expect(path.dirname(organizationFolder())).toBe(studioFolder());
  });
});
