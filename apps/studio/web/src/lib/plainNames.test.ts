import { describe, expect, it } from 'vitest';
import { humanize, humanizeCheck, joinWords, lowerFirst, plainText, singular } from './plainNames';

describe('humanize', () => {
  it.each([
    ['', ''],
    ['   ', ''],
    ['ticket', 'Ticket'],
    ['assignmentStatus', 'Assignment status'],
    ['AssignmentStatus', 'Assignment status'],
    ['ticket_events', 'Ticket events'],
    ['ticket-events', 'Ticket events'],
    ['TICKET_EVENTS', 'Ticket events'],
    ['requester_email', 'Requester email'],
    ['com.orkest.tickettriage.adapters.HttpAssignmentAdapter', 'HTTP assignment adapter'],
    ['a.b.C', 'C'],
    ['HTTPServer', 'HTTP server'],
    ['getHTTPServer', 'Get HTTP server'],
    ['slaBreached', 'SLA breached'],
    ['ticket_id', 'Ticket ID'],
    ['apiKey', 'API key'],
    ['bpmnElementId', 'BPMN element ID'],
    ['dmnDecision', 'DMN decision'],
    ['V2', 'V2'],
    ['migration_v2', 'Migration V2'],
    ['ticket2', 'Ticket2'],
    ['level_2', 'Level 2'],
    ['12345', '12345'],
    ['über_cool', 'Über cool'],
    ['straße_nummer', 'Straße nummer'],
    ['  spaced   out  ', 'Spaced out'],
    ['__private__', 'Private'],
  ])('turns %j into %j', (input, expected) => {
    expect(humanize(input)).toBe(expected);
  });

  it('keeps a very long name as words, without cutting it', () => {
    const long = 'SomeVeryLongName'.repeat(20);
    const out = humanize(long);
    expect(out.startsWith('Some very long name some very long name')).toBe(true);
    expect(out).not.toMatch(/[a-z][A-Z]/);
    expect(out.split(' ')).toHaveLength(80);
  });

  it('never leaves a camelCase seam, a dot, an underscore or a dash', () => {
    for (const name of ['aB', 'fooBarBaz', 'foo.bar_baz-qux', 'HTTPAPIClient', 'x']) {
      expect(humanize(name)).not.toMatch(/[a-z][A-Z]|[._-]/);
    }
  });
});

describe('humanizeCheck', () => {
  it.each([
    ['AssignmentServiceTest', 'Assignment service'],
    ['com.orkest.tickettriage.adapters.HttpAssignmentAdapterTest', 'HTTP assignment adapter'],
    ['TicketTriageProcessTest', 'Ticket triage process'],
    ['TicketRepositoryTests', 'Ticket repository'],
    ['TicketRepositoryIT', 'Ticket repository'],
    ['App.test.tsx', 'App'],
    ['ticketList.spec.ts', 'Ticket list'],
    ['Test', 'Test'],
    ['Tests', 'Tests'],
    ['', ''],
    ['Latest', 'Latest'],
  ])('turns %j into %j', (input, expected) => {
    expect(humanizeCheck(input)).toBe(expected);
  });
});

describe('singular, lowerFirst, joinWords', () => {
  it('makes a table name singular for a sentence', () => {
    expect(singular('Ticket events')).toBe('ticket event');
    expect(singular('Categories')).toBe('category');
    expect(singular('Addresses')).toBe('address');
    expect(singular('Status')).toBe('status');
    expect(singular('Statuses')).toBe('status');
    expect(singular('People')).toBe('person');
    expect(singular('agents')).toBe('agent');
  });
  it('lowers the first letter only when the word is not an acronym', () => {
    expect(lowerFirst('Ticket events')).toBe('ticket events');
    expect(lowerFirst('HTTP adapter')).toBe('HTTP adapter');
    expect(lowerFirst('')).toBe('');
  });
  it('joins a list in words', () => {
    expect(joinWords([])).toBe('');
    expect(joinWords(['a'])).toBe('a');
    expect(joinWords(['a', 'b'])).toBe('a and b');
    expect(joinWords(['a', 'b', 'c'])).toBe('a, b and c');
  });
});

describe('plainText', () => {
  it.each([
    ['Add header retry_policy = exponential (a connector task uses retryBackoff, for example PT30S)', 'Add header retry policy = exponential (a connector task uses retry backoff, for example PT30S)'],
    ['Define zeebe:input and zeebe:output instead of sharing every process variable', 'Define input and output instead of sharing every process variable'],
    ['Add <zeebe:property name="process_version" value="v1.0.0" /> to the process properties', 'Add the setting to the process properties'],
    ['Start the name with a verb from governance-config.json, for example Score application', 'Start the name with a verb from the governance config file, for example Score application'],
    ['Attach an error boundary event and route it to a recovery step', 'Attach an error boundary event and route it to a recovery step'],
    ['The release is v1.0.0 and takes 3.5 hours', 'The release is v1.0.0 and takes 3.5 hours'],
  ])('puts %j in words', (raw, plain) => {
    expect(plainText(raw)).toBe(plain);
  });
});
