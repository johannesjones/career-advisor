import { test } from "node:test";
import assert from "node:assert/strict";
import { contentSecurityPolicy } from "@/lib/security/csp";

const directives = (csp: string) => Object.fromEntries(csp.split("; ").map((d) => [d.split(" ")[0], d.split(" ").slice(1).join(" ")]));

test("production CSP: scripts and styles by nonce only, images and requests to this origin only", () => {
  const d = directives(contentSecurityPolicy("abc123", false));
  assert.equal(d["script-src"], "'self' 'nonce-abc123' 'strict-dynamic'");
  assert.equal(d["style-src"], "'self' 'nonce-abc123'");
  assert.equal(d["img-src"], "'self' data:");
  assert.equal(d["connect-src"], "'self'");
  assert.equal(d["object-src"], "'none'");
  assert.doesNotMatch(contentSecurityPolicy("abc123", false), /unsafe/);
});

test("development CSP adds only what React's dev tooling needs", () => {
  const d = directives(contentSecurityPolicy("abc123", true));
  assert.match(d["script-src"], /'unsafe-eval'/);
  assert.equal(d["style-src"], "'self' 'unsafe-inline'");
  assert.equal(d["img-src"], "'self' data:");
});
