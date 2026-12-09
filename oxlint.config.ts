import { defineConfig } from "oxlint";

import preset from "./.ropes/generated/oxlint.ts";

export default defineConfig({
  extends: [preset],
  overrides: [
    {
      files: ["src/**/*.ts"],
      rules: {
        "max-lines": [
          "error",
          { max: 550, skipBlankLines: false, skipComments: false },
        ],
      },
    },
    {
      files: ["tests/**/*.ts"],
      rules: {
        "max-lines": [
          "error",
          { max: 850, skipBlankLines: false, skipComments: false },
        ],
      },
    },
    {
      files: ["src/evaluate-*.ts"],
      rules: {
        "no-restricted-imports": [
          "error",
          {
            paths: [
              {
                message: "Pure evaluators must not perform filesystem I/O.",
                name: "node:fs",
              },
              {
                message: "Pure evaluators must not perform filesystem I/O.",
                name: "node:fs/promises",
              },
              {
                message: "Pure evaluators must not spawn subprocesses.",
                name: "node:child_process",
              },
              {
                message: "Pure evaluators must not depend on node:process.",
                name: "node:process",
              },
              {
                message:
                  "Pure evaluators must not import GitHub transport readers.",
                name: "./github-pull-request-reads.ts",
              },
              {
                message:
                  "Pure evaluators must not import pull request collectors.",
                name: "./collect-pull-request.ts",
              },
              {
                message:
                  "Pure evaluators must not import filesystem ledger stores.",
                name: "./review-ledger-store.ts",
              },
              {
                message:
                  "Pure evaluators must not import filesystem ledger stores.",
                name: "./release-ledger-store.ts",
              },
            ],
          },
        ],
      },
    },
  ],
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
