import { describe, expect, it } from 'vitest';
import { withVersion } from './engineVersion';

describe('withVersion', () => {
  it('appends the version to a name that does not carry it', () => {
    expect(withVersion('Camunda', '8.9')).toBe('Camunda 8.9');
    expect(withVersion('Camunda', '8.10')).toBe('Camunda 8.10');
  });
  it('does not repeat a major number the name already ends with', () => {
    expect(withVersion('Camunda 7', '7.24.0')).toBe('Camunda 7');
  });
  it('keeps the version when the name ends with another number', () => {
    expect(withVersion('Camunda 7', '8.9')).toBe('Camunda 7 8.9');
  });
  it('is just the name without a version', () => {
    expect(withVersion('Kogito', null)).toBe('Kogito');
    expect(withVersion('Kogito', undefined)).toBe('Kogito');
  });
});
