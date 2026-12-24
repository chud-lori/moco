// Usage: node upload-retry.test.mjs <path to 03-upload.js>
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

const ctx = vm.createContext({ document: { querySelector: () => null } });
vm.runInContext(readFileSync(process.argv[2], "utf8"), ctx);
const { uploadRetryDelayMs, sendUploadWithRetry } = ctx;

const MINUTE = 60 * 1000;
const created = { kind: "response", status: 201, data: {} };
const network = { kind: "network" };

// Each scripted send is a result, or a function of the harness returning one (to flip `online` as it fails).
function harness(sends) {
  const h = { log: [], online: true, clock: 0, controller: new AbortController() };
  h.send = async () => {
    h.log.push("send");
    const next = sends.shift();
    return typeof next === "function" ? next(h) : next;
  };
  h.opts = {
    isOnline: () => h.online,
    waitOnline: async () => { h.log.push("waitOnline"); h.online = true; },
    sleep: async (ms) => { h.log.push(`sleep ${ms}`); h.clock += ms; },
    onWaiting: () => h.log.push("waiting"),
    now: () => h.clock,
    signal: h.controller.signal,
  };
  return h;
}

const dropConnection = (h) => { h.online = false; return network; };

test("backoff is 2s, 5s, 15s, then 30s", () => {
  assert.deepEqual([0, 1, 2, 3, 4, 9].map(uploadRetryDelayMs), [2000, 5000, 15000, 30000, 30000, 30000]);
});

test("network errors retry with backoff until the server answers", async () => {
  const h = harness([network, network, created]);
  const result = await sendUploadWithRetry(h.send, h.opts);
  assert.equal(result.status, 201);
  assert.deepEqual(h.log, ["send", "waiting", "sleep 2000", "send", "waiting", "sleep 5000", "send"]);
});

test("offline waits for the online event before backing off", async () => {
  const h = harness([dropConnection, created]);
  await sendUploadWithRetry(h.send, h.opts);
  assert.deepEqual(h.log, ["send", "waiting", "waitOnline", "sleep 2000", "send"]);
});

test("going offline again during backoff waits again before sending", async () => {
  const h = harness([network, created]);
  const sleep = h.opts.sleep;
  let first = true;
  h.opts.sleep = async (ms) => {
    await sleep(ms);
    if (first) h.online = false;
    first = false;
  };
  await sendUploadWithRetry(h.send, h.opts);
  assert.deepEqual(h.log, ["send", "waiting", "sleep 2000", "waitOnline", "sleep 2000", "send"]);
});

test("three network failures while online give up", async () => {
  const h = harness([network, network, network, created]);
  const result = await sendUploadWithRetry(h.send, h.opts);
  assert.equal(result.kind, "failed");
  assert.deepEqual(h.log, ["send", "waiting", "sleep 2000", "send", "waiting", "sleep 5000", "send"]);
});

test("a failure while offline resets the online failure count", async () => {
  const h = harness([network, network, dropConnection, network, network, created]);
  const result = await sendUploadWithRetry(h.send, h.opts);
  assert.equal(result.status, 201);
  assert.equal(h.log.filter((e) => e === "send").length, 6);
});

test("staying offline past ten minutes gives up", async () => {
  const h = harness([dropConnection, created]);
  h.opts.waitOnline = async (_signal, ms) => {
    h.log.push("waitOnline");
    assert.equal(ms, 10 * MINUTE);
    h.clock += ms;
  };
  const result = await sendUploadWithRetry(h.send, h.opts);
  assert.equal(result.kind, "failed");
  assert.deepEqual(h.log, ["send", "waiting", "waitOnline"]);
});

test("repeated drops past ten minutes in total give up", async () => {
  const dropAfterFourMinutes = (h) => { h.clock += 4 * MINUTE; return dropConnection(h); };
  const h = harness([dropAfterFourMinutes, dropAfterFourMinutes, dropAfterFourMinutes, created]);
  const result = await sendUploadWithRetry(h.send, h.opts);
  assert.equal(result.kind, "failed");
  assert.equal(h.log.filter((e) => e === "send").length, 3);
});

for (const status of [400, 413, 422, 500, 503]) {
  test(`server status ${status} is not retried`, async () => {
    const h = harness([{ kind: "response", status, data: { error: "no" } }, created]);
    const result = await sendUploadWithRetry(h.send, h.opts);
    assert.equal(result.status, status);
    assert.deepEqual(h.log, ["send"]);
  });
}

test("cancel while waiting stops without another send", async () => {
  const h = harness([network, created]);
  h.opts.sleep = async () => { h.log.push("sleep"); h.controller.abort(); };
  const result = await sendUploadWithRetry(h.send, h.opts);
  assert.equal(result.kind, "aborted");
  assert.deepEqual(h.log, ["send", "waiting", "sleep"]);
});

test("cancel during a send is not retried", async () => {
  const h = harness([{ kind: "aborted" }, created]);
  const result = await sendUploadWithRetry(h.send, h.opts);
  assert.equal(result.kind, "aborted");
  assert.deepEqual(h.log, ["send"]);
});
