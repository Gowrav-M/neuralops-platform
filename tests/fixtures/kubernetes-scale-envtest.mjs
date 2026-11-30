import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import process from 'node:process';
import { NeuralOps } from '../../sdk/javascript/index.js';
import { createDeploymentScaleTool } from '../../sdk/javascript/kubernetes.js';

// The paired shell fixture provisions a fresh API server on the container loopback.
const apiServer = 'https://127.0.0.1:6443';
const url = apiServer + '/apis/apps/v1/namespaces/pilot/deployments/checkout';
const token = await readFile(process.argv[2], 'utf8');
const headers = { Authorization: 'Bearer ' + token };
const operator = (await readFile(process.argv[3], 'utf8')).trim();
const scaleToken = (await readFile(process.argv[4], 'utf8')).trim();
const baseUrl = 'http://127.0.0.1:8000';
async function operatorRequest(path, body) {
  const response = await fetch(baseUrl + '/api/' + path, {
    method: body ? 'POST' : 'GET',
    headers: { Authorization: 'Bearer ' + operator, 'Content-Type': 'application/json', 'Idempotency-Key': randomUUID() },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  assert.equal(response.status, 200, path + ' returned ' + response.status);
  return response.json();
}
async function inspect() {
  const response = await fetch(url + '/scale', { headers });
  assert.equal(response.status, 200);
  return response.json();
}
const initial = await inspect();
assert.equal((await fetch(url, { headers: { Authorization: 'Bearer ' + scaleToken } })).status, 403);
await operatorRequest('workspace');
const { identity, credential } = await operatorRequest('agent-control/identities', {
  displayName: 'Kubernetes scale acceptance', owner: 'owner-scale@example.invalid',
  environment: 'dev', permissions: ['write'], providerAccess: ['kubernetes'],
});
const client = new NeuralOps({ baseUrl, agentCredential: credential });
const tool = createDeploymentScaleTool(client, {
  apiServer, namespace: 'pilot', deployment: 'checkout', uid: initial.metadata.uid,
  minReplicas: 0, maxReplicas: 4, identityId: identity.id, environment: 'dev',
  getToken: () => scaleToken,
});

const approvals = new Set();
async function approve(intent) {
  const before = await inspect();
  let approvalId;
  await assert.rejects(tool.apply(intent), error => {
    assert.equal(error.code, 'approval_required');
    assert.equal(error.approval.status, 'pending');
    approvalId = error.approval.id;
    return true;
  });
  const after = await inspect();
  assert.equal(after.metadata.resourceVersion, before.metadata.resourceVersion);
  assert.deepEqual(after.spec, before.spec);
  const pending = (await operatorRequest('agent-control/approvals')).find(entry => entry.id === approvalId);
  assert.equal(pending?.identityId, identity.id);
  assert.equal(pending.operation, 'kubernetes.deployment.scale');
  assert.equal(pending.provider, 'kubernetes');
  const expectedHash = 'sha256:' + createHash('sha256').update(JSON.stringify(intent, Object.keys(intent).sort())).digest('hex');
  assert.equal(pending.contentHash, expectedHash);
  const review = await operatorRequest('agent-control/approvals/' + approvalId + '/approve', {
    reason: 'Fixture owner reviewed the exact scaling intent', evidenceHash: expectedHash,
  });
  assert.equal(review.status, 'approved');
  approvals.add(approvalId);
}
const stale = await tool.prepare(4);
await approve(stale);
const toZero = await tool.prepare(0);
await approve(toZero);
assert.equal((await tool.apply(toZero)).status, 'applied');
assert.deepEqual((await inspect()).spec, {});
assert.equal((await tool.apply(stale)).status, 'rejected');
assert.deepEqual((await inspect()).spec, {});
const toTwo = await tool.prepare(2);
await approve(toTwo);
assert.equal((await tool.apply(toTwo)).status, 'applied');
assert.equal((await inspect()).spec.replicas, 2);
const obsolete = await tool.prepare(4);
await approve(obsolete);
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
const leases = (await operatorRequest('agent-control/leases')).filter(lease => lease.identityId === identity.id);
assert.equal(approvals.size, 4);
assert.equal(leases.length, 4);
assert.deepEqual(new Set(leases.map(lease => lease.approvalId)), approvals);
assert.ok(leases.every(lease => lease.status === 'consumed' && lease.consumedAt));
console.log('Verified four real NeuralOps approvals and consumed leases; Kubernetes stayed unchanged before approval, accepted 1 -> 0 -> 2, and rejected stale and replacement writes.');
