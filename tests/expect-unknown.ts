import { expect } from "bun:test";

// Compare runtime shapes even when the expected fixture has a different static type.
export const expectUnknown = (value: unknown) => expect(value);
