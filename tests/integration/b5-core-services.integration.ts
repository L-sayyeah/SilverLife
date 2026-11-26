import { test } from "node:test";
import assert from "node:assert/strict";
import { loadProjectEnv } from "../../src/config/env.ts";
import { readTestDatabaseOptions } from "../../src/memory/persistence/config.ts";
import { CORE_CASES, executeCoreCase } from "../helpers/core-cases.ts";
loadProjectEnv();
const config = readTestDatabaseOptions();
for (const [id, label] of CORE_CASES)
  test(`${id} ${label}`, async () => {
    const r = await executeCoreCase(id, config);
    assert.equal(r.failure, undefined);
    assert.deepEqual(
      r.checks!.filter((c) => !c.passed),
      [],
    );
  });
