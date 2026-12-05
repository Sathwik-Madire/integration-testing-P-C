import { describe, expect, it } from 'vitest';
import { linuxPathOf } from '../src/agents/launch.js';

describe('the working folder given to WSL', () => {
  it('turns a Windows drive path into the path the distribution mounts it at', () => {
    expect(linuxPathOf(String.raw`U:\Camunda-Projects\Orkest-AI`)).toBe('/mnt/u/Camunda-Projects/Orkest-AI');
    expect(linuxPathOf('c:/work/app/')).toBe('/mnt/c/work/app');
  });

  it('leaves a path that is not a drive path as it is', () => {
    expect(linuxPathOf('/home/me/app')).toBe('/home/me/app');
    expect(linuxPathOf(String.raw`\server\share`)).toBe(String.raw`\server\share`);
  });
});
