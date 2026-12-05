import { describe, expect, it } from 'vitest';
import { STUDIO_STYLE } from '../src/runner.js';
import { workLabel } from '../src/steps.js';

describe('workLabel: plain words for long or background commands', () => {
  it.each([
    ['mvn test', 'Running the backend tests', false],
    ['./mvnw -q test -Dtest=Foo', 'Running the backend tests', false],
    ['npm run build', 'Building the screens', false],
    ['npx vitest run', 'Running the screen tests', false],
    ['python -m pytest tools -q', 'Running the tests', false],
    ['mvn spring-boot:run', 'Starting the application', true],
    ['npm run dev', 'Starting the application', true],
    ['java -jar target/app.jar', 'Starting the application', true],
    ['npm install', 'Preparing the build tools', false],
  ])('%s is "%s"', (command, label, background) => {
    expect(workLabel('Bash', { command })).toEqual({ label, background });
    expect(workLabel('PowerShell', { command })).toEqual({ label, background });
  });

  it('a command run in the background without a known label is still shown, and the label never holds the command', () => {
    expect(workLabel('Bash', { command: 'node my-secret-script.js', run_in_background: true })).toEqual({ label: 'Running something in the background', background: true });
    expect(workLabel('Bash', { command: 'sleep 100 &' })?.background).toBe(true);
    expect(JSON.stringify(workLabel('Bash', { command: 'mvn test --token=abc123' }))).not.toContain('abc123');
  });

  it('a short ordinary command or another tool is not shown', () => {
    expect(workLabel('Bash', { command: 'echo hi' })).toBeNull();
    expect(workLabel('Read', { file_path: 'x' })).toBeNull();
    expect(workLabel('Edit', { file_path: 'a.test.ts' })).toBeNull();
  });
});

describe('the instructions of every run', () => {
  it('say never to run, suggest or mention git or GitHub', () => {
    expect(STUDIO_STYLE).toMatch(/Never run, suggest or mention git or GitHub \(commits, init, push, pull requests\)/);
  });

  it('say that installing, the internet and writing outside the project wait for the person', () => {
    expect(STUDIO_STYLE).toMatch(/Installing or downloading anything, using the internet and writing outside the project folder are not allowed until the person decides/);
    expect(STUDIO_STYLE).toMatch(/Accept or Decline/);
  });
});
