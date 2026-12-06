import { defineConfig } from "oxlint";

import preset from "./.ropes/configs/presets/oxlint.ts";

export default defineConfig({
  extends: [preset],
  rules: {
    // Type-aware rules the Ropes preset turns on and Forge does not pass yet.
    // FOR-98 records each rule's findings at adoption and turns them back on
    // one rule at a time.
    "typescript/await-thenable": "off",
    "typescript/consistent-return": "off",
    "typescript/no-array-delete": "off",
    "typescript/no-base-to-string": "off",
    "typescript/no-confusing-void-expression": "off",
    "typescript/no-misused-spread": "off",
    "typescript/no-unnecessary-boolean-literal-compare": "off",
    "typescript/no-unnecessary-type-arguments": "off",
    "typescript/no-unnecessary-type-assertion": "off",
    "typescript/no-unnecessary-type-conversion": "off",
    "typescript/no-unsafe-argument": "off",
    "typescript/no-unsafe-assignment": "off",
    "typescript/no-unsafe-call": "off",
    "typescript/no-unsafe-member-access": "off",
    "typescript/no-unsafe-return": "off",
    "typescript/no-unsafe-type-assertion": "off",
    "typescript/non-nullable-type-assertion-style": "off",
    "typescript/return-await": "off",
    "typescript/strict-boolean-expressions": "off",
  },
});
