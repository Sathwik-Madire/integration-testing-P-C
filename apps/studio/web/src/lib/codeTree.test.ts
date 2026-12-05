import { describe, expect, it } from 'vitest';
import { folderLabel, packageNames } from './codeTree';

describe('packageNames', () => {
  it('lists the folder names a slug can become, without hyphens', () => {
    expect(packageNames('loan-approval')).toEqual(['loanapproval']);
    expect(packageNames('loan')).toEqual(['loan']);
  });

  it('also lists the spelling where a repeated letter at a word boundary was written once', () => {
    expect(packageNames('ticket-triage')).toEqual(['tickettriage', 'ticketriage']);
  });
});

describe('folderLabel', () => {
  const slug = 'it-support-ticket-triage';

  it('shows the project name with hyphens for the Java package folder', () => {
    expect(folderLabel('itsupporttickettriage', slug)).toBe(slug);
  });

  it('also does so when a repeated letter at a word boundary was written once', () => {
    expect(folderLabel('itsupportticketriage', slug)).toBe(slug);
  });

  it('keeps every other folder name', () => {
    expect(folderLabel('backend', slug)).toBe('backend');
    expect(folderLabel('com', slug)).toBe('com');
  });

  it('does not touch a folder that merely contains the name, or differs in case', () => {
    expect(folderLabel('itsupporttickettriage-old', slug)).toBe('itsupporttickettriage-old');
    expect(folderLabel('myitsupporttickettriage', slug)).toBe('myitsupporttickettriage');
    expect(folderLabel('ITSUPPORTTICKETTRIAGE', slug)).toBe('ITSUPPORTTICKETTRIAGE');
  });

  it('handles digits in the slug', () => {
    expect(folderLabel('loan2go', 'loan-2-go')).toBe('loan-2-go');
    expect(folderLabel('app2', 'app-2')).toBe('app-2');
  });

  it('leaves a one-word slug as it is', () => {
    expect(folderLabel('loan', 'loan')).toBe('loan');
  });

  it('is decided for each folder on its own, so every nested occurrence is relabelled', () => {
    const names = ['backend', 'src', 'main', 'java', 'abc', 'abc'];
    expect(names.map((n) => folderLabel(n, 'a-b-c'))).toEqual(['backend', 'src', 'main', 'java', 'a-b-c', 'a-b-c']);
  });
});
