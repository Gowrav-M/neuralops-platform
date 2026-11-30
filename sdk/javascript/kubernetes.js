import { AGENT_ACTIONS, AGENT_TOOL_CATEGORIES } from './index.js';
import { guardMcpTool } from './mcp.js';

const MAX_REPLICAS = 2 ** 31 - 1;
const DNS_LABEL = /^[a-z0-9](?:[-a-z0-9]{0,61}[a-z0-9])?$/;
const INTENT_FIELDS = ['apiServer', 'namespace', 'deployment', 'uid', 'resourceVersion', 'previousReplicas', 'replicas'];

function isReplicaCount(value) {
  return Number.isInteger(value) && value >= 0 && value <= MAX_REPLICAS;
}

function requireVersion(value) {
  if (typeof value !== 'string' || !value.length || value.length > 256 || /\s/.test(value)) {
    throw new Error('Missing or invalid Kubernetes resourceVersion');
  }
  return value;
}

/** Guard a single host-selected Deployment/scale endpoint and its immutable UID. */
export function createDeploymentScaleTool(client, config) {
  const { namespace, deployment, uid, minReplicas, maxReplicas, identityId, environment, getToken, fetchImpl = globalThis.fetch } = config;
  const server = new URL(config.apiServer);
  if (server.protocol !== 'https:' || server.username || server.password || server.href !== server.origin + '/') {
    throw new Error('apiServer must be an HTTPS origin without credentials or a path');
  }
  if (typeof namespace !== 'string' || !DNS_LABEL.test(namespace) ||
      typeof deployment !== 'string' || deployment.length > 253 || !deployment.split('.').every(label => DNS_LABEL.test(label))) {
    throw new Error('Invalid Kubernetes namespace or Deployment name');
  }
  if (typeof uid !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(uid)) throw new Error('A fixed Deployment UID is required');
  if (!isReplicaCount(minReplicas) || !isReplicaCount(maxReplicas) || minReplicas > maxReplicas) throw new Error('Invalid replica limits');
  if (!['dev', 'staging', 'prod'].includes(environment)) throw new Error('An explicit NeuralOps environment is required');
  if (typeof getToken !== 'function' || typeof fetchImpl !== 'function') throw new Error('Kubernetes transport requires getToken and fetch');
  const target = Object.freeze({ apiServer: server.origin, namespace, deployment, uid });
  const url = server.origin + '/apis/apps/v1/namespaces/' + namespace + '/deployments/' + deployment + '/scale';

  function checkDesired(replicas) {
    if (!isReplicaCount(replicas) || replicas < minReplicas || replicas > maxReplicas) throw new Error('Requested replicas outside configured bounds');
  }

  async function request(method, patch) {
    const token = await getToken();
    if (typeof token !== 'string' || !token.length || /\s/.test(token)) throw new Error('Invalid Kubernetes token');
    const headers = { Authorization: 'Bearer ' + token, Accept: 'application/json' };
    if (patch) headers['Content-Type'] = 'application/json-patch+json';
    return fetchImpl(url, {
      method, headers, redirect: 'error', signal: AbortSignal.timeout(15000),
      ...(patch ? { body: JSON.stringify(patch) } : {}),
    });
  }

  function readScale(scale) {
    if (scale?.kind !== 'Scale' || scale.apiVersion !== 'autoscaling/v1' ||
        scale.metadata?.uid !== uid || scale.metadata.namespace !== namespace || scale.metadata.name !== deployment ||
        !scale.spec || typeof scale.spec !== 'object' || Array.isArray(scale.spec)) {
      throw new Error('Kubernetes Scale does not match the configured Deployment');
    }
    const replicas = Object.hasOwn(scale.spec, 'replicas') ? scale.spec.replicas : 0;
    if (!isReplicaCount(replicas)) throw new Error('Invalid Kubernetes replica count');
    return { replicas, resourceVersion: requireVersion(scale.metadata.resourceVersion) };
  }

  const guarded = guardMcpTool(client, {
    identityId, environment, toolName: 'kubernetes.scaleDeployment', operation: 'kubernetes.deployment.scale',
    action: AGENT_ACTIONS.WRITE, toolCategory: AGENT_TOOL_CATEGORIES.WRITE, provider: 'kubernetes',
    context: { ...target, minReplicas, maxReplicas },
    createApprovalPreview: intent => ({
      summary: 'Scale the configured Kubernetes Deployment',
      resource: 'Deployment UID ' + uid,
      impact: 'Change desired replicas from ' + intent.previousReplicas + ' to ' + intent.replicas,
    }),
  }, async intent => {
    // Kubernetes omits ScaleSpec.replicas when zero. RFC 6902 cannot test or replace a missing member.
    const fromZero = intent.previousReplicas === 0;
    const patch = [
      { op: 'test', path: '/metadata/uid', value: uid },
      { op: 'test', path: '/metadata/resourceVersion', value: intent.resourceVersion },
      fromZero ? { op: 'test', path: '/spec', value: {} } : { op: 'test', path: '/spec/replicas', value: intent.previousReplicas },
      { op: fromZero ? 'add' : 'replace', path: '/spec/replicas', value: intent.replicas },
    ];
    const response = await request('PATCH', patch);
    if ([401, 403, 404, 409, 422].includes(response.status)) return { status: 'rejected', httpStatus: response.status };
    if (response.status !== 200) throw new Error('Kubernetes write outcome requires reconciliation');
    const updated = readScale(await response.json());
    if (updated.replicas !== intent.replicas) throw new Error('Unexpected Kubernetes response after scaling');
    return { status: 'applied', ...updated };
  });

  return Object.freeze({
    async prepare(replicas) {
      checkDesired(replicas);
      const response = await request('GET');
      if (!response.ok) throw new Error('Kubernetes scale lookup failed (HTTP ' + response.status + ')');
      const current = readScale(await response.json());
      return Object.freeze({ ...target, resourceVersion: current.resourceVersion, previousReplicas: current.replicas, replicas });
    },
    async apply(intent) {
      if (!intent || typeof intent !== 'object' || Reflect.ownKeys(intent).length !== INTENT_FIELDS.length ||
          !INTENT_FIELDS.every(field => Object.hasOwn(intent, field))) throw new Error('Invalid scale intent fields');
      const { apiServer, namespace: ns, deployment: name, uid: targetUid, resourceVersion, previousReplicas, replicas } = intent;
      if (apiServer !== target.apiServer || ns !== namespace || name !== deployment || targetUid !== uid) throw new Error('Scale intent target mismatch');
      requireVersion(resourceVersion);
      if (!isReplicaCount(previousReplicas)) throw new Error('Invalid previous replica count');
      checkDesired(replicas);
      return guarded(Object.freeze({ ...target, resourceVersion, previousReplicas, replicas }));
    },
    reconcile: guarded.reconcile,
  });
}
