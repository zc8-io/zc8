// Enum schemas for request validation: Elysia's t.UnionEnum, minus the `default: values[0]` it adds
// -- Elysia applies a schema default to an ABSENT field, so a PATCH that left an optional enum out
// silently set it to the first value (a booking edit confirmed it, a dashboard edit made it private,
// a device edit made it team-only) and a missing required one passed as that value instead of 422.
// Always use this, never t.UnionEnum directly (test/one-of.test.ts).
import { t } from "elysia";

export const oneOf: typeof t.UnionEnum = (values, options = {}) => t.UnionEnum(values, { default: undefined, ...options });
