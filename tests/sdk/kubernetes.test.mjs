import test from 'node:test';
import assert from 'node:assert/strict';
import { createDeploymentScaleTool } from '../../sdk/javascript/kubernetes.js';

const config = {
  apiServer: 'https://cluster.test', namespace: 'demo', deployment: 'api', uid: 'uid-abc',
  identityId: 'agent-1', environment: 'staging', minReplicas: 0, maxReplicas: 6,
  getToken: () => 'test-bearer',
};
function fixture(overrides = {}, options = {}) {
  const state = { uid: config.uid, version: '18', replicas: 2, calls: [], auth: [] };
  const client = {
    getApprovalPreviewPolicy: async () => ({ mode: 'metadata_only' }),
    authorizeAction: async m => { state.auth.push(m); return { id: 'lease' }; },
    consumeLease: async () => {}, ...options,
  };
  const tool = createDeploymentScaleTool(client, {
    ...config, fetchImpl: async (url, init) => {
      assert.equal(url, 'https://cluster.test/apis/apps/v1/namespaces/demo/deployments/api/scale');
      assert.equal(init.redirect, 'error');
      assert.equal(init.headers.Authorization, 'Bearer test-bearer');
      state.calls.push(init.method);
      if (init.method === 'PATCH') {
        state.patch = JSON.parse(init.body);
        if (state.error) throw new Error('lost reply');
        if (state.httpStatus) return new Response(null, { status: state.httpStatus });
        if (state.patch[0].value !== state.uid || state.patch[1].value !== state.version) return new Response(null, { status: 422 });
        state.replicas = state.patch.at(-1).value;
        state.version = '19';
      }
      return Response.json({
        kind: 'Scale', apiVersion: 'autoscaling/v1', metadata: { name: 'api', namespace: 'demo', uid: state.uid, resourceVersion: state.version },
        spec: state.replicas ? { replicas: state.replicas } : {},
      });
    }, ...overrides,
  });
  return { state, tool };
}

test('scale snapshots the trusted target then submits one atomic, approved PATCH', async () => {
  const { tool, state } = fixture();
  const intent = await tool.prepare(4);
  assert.ok(Object.isFrozen(intent));
  assert.deepEqual(state.calls,['GET']);
  const copy = { ...intent };
  const execution = tool.apply(copy);
  copy.replicas = 5;
  assert.deepEqual(await execution, { status:'applied', resourceVersion:'19', replicas:4 });
  assert.deepEqual(state.patch, [
    { op:'test', path:'/metadata/uid', value:'uid-abc' },
    { op:'test', path:'/metadata/resourceVersion', value:'18' },
    { op:'test', path:'/spec/replicas', value:2 },
    { op:'replace', path:'/spec/replicas', value:4 },
  ]);
  assert.equal(state.auth.length, 1);
  assert.ok(!JSON.stringify(state.auth).includes('test-bearer'));
});

test('an omitted zero replica count is checked atomically when scaling up from zero', async () => {
  const { tool, state } = fixture();
  state.replicas = 0;
  const intent = await tool.prepare(1);
  await tool.apply(intent);
  assert.deepEqual(state.patch.slice(2), [{op:'test',path:'/spec',value:{}}, {op:'add',path:'/spec/replicas',value:1}]);
});

test('approval denial and mismatched target never dispatch PATCH', async () => {
  const { tool, state } = fixture({}, { authorizeAction: async () => { throw new Error('denied'); } });
  const intent = await tool.prepare(3);
  await assert.rejects(tool.apply(intent), /denied/);
  for (const delta of [{ uid:'other' }, { deployment:'other' }, { apiServer:'https://other.test' }, { namespace:'prod' }, { replicas:7 }, { body:'write' }]) {
    await assert.rejects(tool.apply({ ...intent, ...delta }));
  }
  state.uid = 'different';
  await assert.rejects(tool.prepare(3));
  assert.deepEqual(state.calls,['GET','GET']);
});

test('stale or recreated Deployments are rejected without retry', async () => {
  for (const change of [{uid:'different'},{version:'20'}]) {
    const {tool,state} = fixture();
    const intent = await tool.prepare(3);
    Object.assign(state,change);
    assert.deepEqual(await tool.apply(intent),{status:'rejected',httpStatus:422});
    assert.equal(state.replicas,2);
    assert.deepEqual(state.calls,['GET','PATCH']);
  }
});

test('lost PATCH reply and server errors lock the same intent pending reconciliation', async () => {
  for (const change of [{error:true},{httpStatus:503}]) {
    const {tool,state} = fixture();
    const intent = await tool.prepare(3);
    Object.assign(state,change);
    let receipt;
    await assert.rejects(tool.apply(intent), e => { receipt=e.recovery; return e.code==='action_outcome_unknown'; });
    await assert.rejects(tool.apply(intent), e => e.code==='action_outcome_unknown');
    assert.deepEqual(state.calls,['GET','PATCH']);
    assert.ok(tool.reconcile(receipt));
  }
});

test('invalid host bindings and out-of-range choices fail before requests', async () => {
  for (const change of [{apiServer:'http://bad.test'}, {apiServer:'https://user:pass@bad.test'}, {apiServer:'https://bad.test/path'}, {deployment:'../prod'}, {namespace:'bad/name'}, {uid:''}, {minReplicas:5,maxReplicas:2}, {environment:undefined}]) {
    assert.throws(() => fixture(change));
  }
  const {tool,state} = fixture();
  for (const replicas of [-1,7,'2',1.5]) await assert.rejects(tool.prepare(replicas));
  assert.deepEqual(state.calls,[]);
});

test('human approval binds the expected revision and replica change across retries', async () => {
  const authorizations = [];
  let approved;
  const { tool, state } = fixture({}, {
    getApprovalPreviewPolicy: async () => ({mode:'redacted_preview'}),
    authorizeAction: async metadata => {
      authorizations.push(metadata);
      if (metadata.contentHash !== approved) {
        throw Object.assign(new Error('approval required'), { code:'approval_required' });
      }
      return {id:'lease'};
    },
  });
  const intent = await tool.prepare(4);
  await assert.rejects(tool.apply(intent), {code:'approval_required'});
  approved = authorizations[0].contentHash;
  await assert.rejects(tool.apply({...intent, replicas:3}), {code:'approval_required'});
  await assert.rejects(tool.apply({...intent, resourceVersion:'17'}), {code:'approval_required'});
  assert.deepEqual(state.calls,['GET']);
  assert.equal((await tool.apply(intent)).status, 'applied');
  assert.equal(authorizations.at(-1).idempotencyKey, authorizations[0].idempotencyKey);
  assert.match(authorizations.at(-1).approvalPreview.impact, /2 to 4/);
});

test('failed lease consumption prevents the write even after authorization succeeds', async () => {
  const { tool, state } = fixture({}, {
    consumeLease: async () => { throw Object.assign(new Error('revoked'), {code:'lease_revoked'}); },
  });
  const intent = await tool.prepare(3);
  await assert.rejects(tool.apply(intent), {code:'lease_revoked'});
  assert.deepEqual(state.calls,['GET']);
});
