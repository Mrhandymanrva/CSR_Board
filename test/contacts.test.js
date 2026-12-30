import assert from 'node:assert/strict';
import test from 'node:test';
import {
  customerIdsNeedingContacts,
  refreshCustomerPhones,
} from '../src/poll/index.js';

function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

function contactGet(handlers) {
  const seen = [];
  const get = async (_module, path) => {
    const id = Number(String(path).split('/')[1]);
    seen.push(id);
    const handler = handlers[id] ?? handlers.default;
    if (typeof handler === 'function') return handler(id);
    if (handler instanceof Error) throw handler;
    return { data: [{ type: 'Phone', value: `804555${String(id).padStart(4, '0')}` }] };
  };
  get.seen = seen;
  return get;
}

test('409 inactive customers do not stop the contact load', async () => {
  const ids = [1, 2, 3, 4, 5];
  const cache = new Map();
  const get = contactGet({
    2: httpError(409, 'ST crm/customers/2/contacts 409: Customer ID = 2 is not active'),
    4: httpError(404, 'ST crm/customers/4/contacts 404: not found'),
  });
  await refreshCustomerPhones(ids, cache, new Map(), { get });
  assert.deepEqual([...cache.keys()].sort((a, b) => a - b), ids);
  assert.deepEqual(cache.get(2), []);
  assert.deepEqual(cache.get(4), []);
  assert.equal(cache.get(1).length, 1);
  assert.equal(cache.get(5).length, 1);
  assert.deepEqual(get.seen.sort((a, b) => a - b), ids);
});

test('the contact load completes when more than 8 customers are inactive', async () => {
  const ids = Array.from({ length: 20 }, (_, i) => i + 1);
  const cache = new Map();
  const inactive = new Set([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
  const get = contactGet(Object.fromEntries(
    [...inactive].map((id) => [id, httpError(409, `Customer ID = ${id} is not active`)]),
  ));
  await refreshCustomerPhones(ids, cache, new Map(), { get });
  assert.equal(cache.size, 20);
  assert.equal(get.seen.length, 20);
  for (const id of inactive) assert.deepEqual(cache.get(id), []);
  for (const id of ids.filter((n) => !inactive.has(n))) {
    assert.equal(cache.get(id).length, 1);
  }
});

test('consecutive transient failures still stop the contact load at the limit', async () => {
  const ids = Array.from({ length: 30 }, (_, i) => i + 1);
  const cache = new Map();
  const get = contactGet({
    default: () => {
      throw httpError(503, 'ST crm/customers/x/contacts 503: unavailable');
    },
  });
  await refreshCustomerPhones(ids, cache, new Map(), { get });
  assert.equal(cache.size, 0);
  assert.ok(get.seen.length >= 8);
  assert.ok(get.seen.length < ids.length);
});

test('a retry resumes past customers already cached or permanently skipped', async () => {
  const ids = [10, 11, 12, 13];
  const cache = new Map([
    [10, ['8045550010']],
    [11, []],
  ]);
  const get = contactGet({});
  await refreshCustomerPhones(ids, cache, new Map(), { get });
  assert.deepEqual(get.seen.sort((a, b) => a - b), [12, 13]);
  assert.deepEqual(customerIdsNeedingContacts(ids, cache), []);
  assert.deepEqual(cache.get(10), ['8045550010']);
  assert.deepEqual(cache.get(11), []);
});

test('customers already listed inactive are skipped before the contacts request', async () => {
  const cache = new Map();
  const customers = new Map([
    [21, { id: 21, mergedToId: null, active: false }],
    [22, { id: 22, mergedToId: null, active: true }],
  ]);
  const get = contactGet({});
  await refreshCustomerPhones([21, 22], cache, customers, { get });
  assert.deepEqual(get.seen, [22]);
  assert.deepEqual(cache.get(21), []);
  assert.equal(cache.get(22).length, 1);
});
