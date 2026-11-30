import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import process from 'node:process';
import { createDeploymentScaleTool } from '../../sdk/javascript/kubernetes.js';

// The paired shell fixture provisions a fresh API server on the container loopback.
const apiServer = 'https://127.0.0.1:6443';
const url = apiServer + '/apis/apps/v1/namespaces/pilot/deployments/checkout';
const token = await readFile(process.argv[2], 'utf8');
const headers = { Authorization: 'Bearer ' + token };
async function inspect() {
  const response = await fetch(url + '/scale', { headers });
  assert.equal(response.status, 200);
  return response.json();
}
const initial = await inspect();
let consumed = 0;
const client = {
  async getApprovalPreviewPolicy() { return { mode: 'metadata_only' }; },
  async authorizeAction() { return { id: 'fixture-lease-' + (consumed + 1) }; },
  async consumeLease() { consumed++; },
};
const tool = createDeploymentScaleTool(client, {
  apiServer, namespace: 'pilot', deployment: 'checkout', uid: initial.metadata.uid,
  minReplicas: 0, maxReplicas: 4, identityId: 'test-scale', environment: 'dev',
  getToken: () => token,
});
const stale = await tool.prepare(4);
assert.equal((await tool.apply(await tool.prepare(0))).status, 'applied');
assert.deepEqual((await inspect()).spec, {});
assert.equal((await tool.apply(stale)).status, 'rejected');
assert.deepEqual((await inspect()).spec, {});
assert.equal((await tool.apply(await tool.prepare(2))).status, 'applied');
assert.equal((await inspect()).spec.replicas, 2);
const obsolete = await tool.prepare(4);
const oldDeployment = await (await fetch(url, { headers })).json();
const deletion = await fetch(url, { method: 'DELETE', headers });
assert.ok(deletion.ok);
const replacement = await fetch(url.slice(0, url.lastIndexOf('/')), {
  method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
  body: JSON.stringify({
    apiVersion: 'apps/v1', kind: 'Deployment',
    metadata: { name: 'checkout', namespace: 'pilot' }, spec: oldDeployment.spec,
  }),
});
assert.equal(replacement.status, 201);
assert.notEqual((await inspect()).metadata.uid, obsolete.uid);
assert.equal((await tool.apply(obsolete)).status, 'rejected');
await assert.rejects(tool.prepare(1));
assert.equal((await inspect()).spec.replicas, 2);
assert.equal(consumed, 4);
console.log('Verified on Kubernetes: 1 -> 0, stale write rejected, 0 -> 2, same-name replacement protected.');