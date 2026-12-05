// @vitest-environment jsdom
import { render, screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import type { DocumentFinding } from '../../../shared/types';
import { SecretChanges } from './SecretChanges';

const finding = (over: Partial<DocumentFinding> = {}): DocumentFinding => ({
  id: 'secret-aws-key', severity: 'warn', message: 'The text contains what looks like a cloud access key.', redactable: true,
  changes: [
    { kind: 'cloud access key', line: 2, masked: 'AK********OP', becomes: 'AKIAIOSFODNN7EXAMPLE' },
    { kind: 'password, secret or key value', line: 7, masked: 'Su********!x', becomes: '<YOUR_PASSWORD_EXAMPLE>' },
  ], ...over,
});

describe('SecretChanges', () => {
  it('lists each place with its line, a masked sample and the example it becomes, before anything is saved', () => {
    render(<SecretChanges finding={finding()} />);
    const list = screen.getByRole('list', { name: 'Secrets found' });
    const rows = within(list).getAllByRole('listitem');
    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveTextContent('Line 2 · cloud access key: AK********OP');
    expect(rows[0]).toHaveTextContent('AKIAIOSFODNN7EXAMPLE');
    expect(rows[1]).toHaveTextContent('Line 7 · password, secret or key value: Su********!x');
    expect(rows[1]).toHaveTextContent('<YOUR_PASSWORD_EXAMPLE>');
    expect(screen.getByText(/Studio replaces these with examples of the same kind/)).toBeInTheDocument();
  });

  it('says it in the singular for one secret', () => {
    render(<SecretChanges finding={finding({ changes: [finding().changes![0]] })} />);
    expect(screen.getByText(/Studio replaces it with an example of the same kind/)).toBeInTheDocument();
  });

  it('for a file Studio cannot clean, says so, asks for a fix or a choice, and shows no replacement', () => {
    render(<SecretChanges finding={finding({ redactable: false, changes: [{ kind: 'cloud access key', line: null, masked: 'AK********OP', becomes: 'AKIAIOSFODNN7EXAMPLE' }] })} />);
    expect(screen.getByText(/Studio cannot change this kind of file/)).toBeInTheDocument();
    expect(screen.getByRole('listitem')).toHaveTextContent('In the document · cloud access key: AK********OP');
    expect(screen.queryByText('AKIAIOSFODNN7EXAMPLE')).not.toBeInTheDocument();
  });

  it('names the file inside a zip, with the line when there is one', () => {
    render(<SecretChanges finding={finding({ changes: [{ kind: 'cloud access key', line: 3, file: 'rules/auth.xml', masked: 'AK********OP', becomes: 'AKIAIOSFODNN7EXAMPLE' }, { kind: 'private key', line: null, file: 'notes/readme.bin', masked: '--****--', becomes: '-----BEGIN EXAMPLE PRIVATE KEY-----' }] })} />);
    const rows = screen.getAllByRole('listitem');
    expect(rows[0]).toHaveTextContent('rules/auth.xml, line 3 · cloud access key');
    expect(rows[1]).toHaveTextContent('notes/readme.bin · private key');
  });

  it('shows nothing for a finding that is not about a secret', () => {
    const { container } = render(<SecretChanges finding={{ id: 'not-a-brd', severity: 'warn', message: 'x' }} />);
    expect(container).toBeEmptyDOMElement();
  });
});
