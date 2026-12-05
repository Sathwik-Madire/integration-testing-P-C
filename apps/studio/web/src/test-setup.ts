import '@testing-library/jest-dom/vitest';
import { beforeEach } from 'vitest';
import { clearQueries } from './state/query';
import { resetStore } from './state/store';

// The page state and the answer cache live for the whole tab, so every test starts from an empty one.
beforeEach(() => {
  resetStore();
  clearQueries();
});
