import assert from "node:assert/strict";
import { test } from "node:test";
import { accountIdentity, LatestGeneration } from "./latest.ts";
import type { AccountInfo } from "./types.ts";

function account(uid: string | null, authenticated = true): AccountInfo {
  return { hasToken: true, authenticated, uid, name: authenticated ? `User ${uid}` : null, error: null };
}

test("account identity changes with uid and auth state", () => {
  assert.equal(accountIdentity(null), "loading");
  assert.equal(accountIdentity(account("1")), "auth:1");
  assert.equal(accountIdentity(account("2")), "auth:2");
  assert.notEqual(accountIdentity(account("1")), accountIdentity(account("2")));
  assert.equal(accountIdentity(account(null, false)), "invalid");
  assert.equal(accountIdentity({ hasToken: false, authenticated: false, uid: null, name: null, error: null }), "guest");
});

test("latest generation invalidates stale account and wave requests", () => {
  const generation = new LatestGeneration();
  const oldRequest = generation.begin();
  assert.equal(generation.isCurrent(oldRequest), true);
  generation.invalidate();
  assert.equal(generation.isCurrent(oldRequest), false);
  const newRequest = generation.begin();
  assert.equal(generation.isCurrent(oldRequest), false);
  assert.equal(generation.isCurrent(newRequest), true);
});
