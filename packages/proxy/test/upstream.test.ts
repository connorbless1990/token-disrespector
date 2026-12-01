/**
 * Upstream resolution + local-host detection tests.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { isLocalHost, resolveUpstreamBase } from "../src/upstream.ts";

test("isLocalHost: loopback, bare and bracketed IPv6, and ports", () => {
  for (const h of [
    "localhost",
    "127.0.0.1",
    "0.0.0.0",
    "::1",
    "[::1]",
    "[::1]:8080",
    "http://localhost",
    "http://127.0.0.1:11434",
    "localhost:8080",
    "127.0.0.1:11434",
  ]) {
    assert.equal(isLocalHost(h), true, `expected local: ${h}`);
  }
});

test("isLocalHost: RFC1918 LAN addresses", () => {
  for (const h of ["10.0.0.5", "192.168.1.2", "172.16.0.1", "172.31.255.255", "http://10.0.0.5:11434"]) {
    assert.equal(isLocalHost(h), true, `expected local: ${h}`);
  }
});

test("isLocalHost: .local mDNS names", () => {
  assert.equal(isLocalHost("mybox.local"), true);
  assert.equal(isLocalHost("mybox.local:8080"), true);
});

test("isLocalHost: public and non-RFC1918 hosts are NOT local", () => {
  for (const h of [
    "api.openai.com",
    "api.anthropic.com",
    "https://api.deepseek.com",
    "8.8.8.8",
    "172.32.0.1", // outside 172.16/12
    "192.169.1.2", // not 192.168/16
  ]) {
    assert.equal(isLocalHost(h), false, `expected NOT local: ${h}`);
  }
});

test("resolveUpstreamBase honors TDS_UPSTREAM_URL first (generic override)", () => {
  assert.equal(
    resolveUpstreamBase({ TDS_UPSTREAM_URL: "http://localhost:8000/v1/" } as Record<string, string | undefined>),
    "http://localhost:8000/v1"
  );
  // TDS_UPSTREAM_URL wins over the legacy Copilot override.
  assert.equal(
    resolveUpstreamBase({
      TDS_UPSTREAM_URL: "http://localhost:8000",
      TDS_COPILOT_API_URL: "https://api.githubcopilot.com",
    } as Record<string, string | undefined>),
    "http://localhost:8000"
  );
});
