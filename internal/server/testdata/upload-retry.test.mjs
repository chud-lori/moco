// Usage: node upload-retry.test.mjs <path to 03-upload.js>
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

const ctx = vm.createContext({ document: { querySelector: () => null } });
vm.runInContext(readFileSync(process.argv[2], "utf8"), ctx);
const { uploadRetryDelayMs, sendUploadWithRetry } = ctx;

function harness(results, { online = () => true } = {}) {
  const log = [];
  const controller = new AbortController();
  const opts = {
    isOnline: online,
    waitOnline: async () => { log.push("waitOnline"); },
    sleep: async (ms) => { log.push(`sleep ${ms}`); },
    onWaiting: () => log.push("waiting"),
    signal: controller.signal,
  };
  const send = async () => {
    log.push("send");
    return results.shift();
  };
  return { log, controller, opts, send };
}

test("backoff is 2s, 5s, 15s, then 30s", () => {
  assert.deepEqual([0, 1, 2, 3, 4, 9].map(uploadRetryDelayMs), [2000, 5000, 15000, 30000, 30000, 30000]);
});

test("network errors retry with backoff until the server answers", async () => {
  const h = harness([{ kind: "network" }, { kind: "network" }, { kind: "response", status: 201, data: {} }]);
  const result = await sendUploadWithRetry(h.send, h.opts);
  assert.equal(result.status, 201);
  assert.deepEqual(h.log, ["send", "waiting", "sleep 2000", "send", "waiting", "sleep 5000", "send"]);
});

test("offline waits for the online event before backing off", async () => {
  let online = false;
  const h = harness([{ kind: "network" }, { kind: "response", status: 201, data: {} }], { online: () => online });
  h.opts.waitOnline = async () => { h.log.push("waitOnline"); online = true; };
  await sendUploadWithRetry(h.send, h.opts);
  assert.deepEqual(h.log, ["send", "waiting", "waitOnline", "sleep 2000", "send"]);
});

test("going offline again during backoff waits again before sending", async () => {
  const states = [true, false, false, true];
  const h = harness([{ kind: "network" }, { kind: "response", status: 200, data: {} }], { online: () => states.shift() ?? true });
  await sendUploadWithRetry(h.send, h.opts);
  assert.deepEqual(h.log, ["send", "waiting", "sleep 2000", "waitOnline", "sleep 2000", "send"]);
});

for (const status of [400, 413, 422, 500, 503]) {
  test(`server status ${status} is not retried`, async () => {
    const h = harness([{ kind: "response", status, data: { error: "no" } }, { kind: "response", status: 201, data: {} }]);
    const result = await sendUploadWithRetry(h.send, h.opts);
    assert.equal(result.status, status);
    assert.deepEqual(h.log, ["send"]);
  });
}

test("cancel while waiting stops without another send", async () => {
  const h = harness([{ kind: "network" }, { kind: "response", status: 201, data: {} }]);
  h.opts.sleep = async () => { h.log.push("sleep"); h.controller.abort(); };
  const result = await sendUploadWithRetry(h.send, h.opts);
  assert.equal(result.kind, "aborted");
  assert.deepEqual(h.log, ["send", "waiting", "sleep"]);
});

test("cancel during a send is not retried", async () => {
  const h = harness([{ kind: "aborted" }, { kind: "response", status: 201, data: {} }]);
  const result = await sendUploadWithRetry(h.send, h.opts);
  assert.equal(result.kind, "aborted");
  assert.deepEqual(h.log, ["send"]);
});
