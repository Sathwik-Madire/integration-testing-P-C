/**
 * Studio's own plain labels for test activity. The server writes them into the chat history and the page recognises them there (older histories
 * hold nothing else), so both read this one list.
 */

/** Progress lines about tests. */
export const TEST_STEP = { writing: 'Writing tests', running: 'Running the tests' } as const;

/** Live work lines that are a test run. */
export const TEST_WORK = { backend: 'Running the backend tests', screens: 'Running the screen tests', other: 'Running the tests' } as const;
