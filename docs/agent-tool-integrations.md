# Enforce external tool calls

NeuralOps v1.1 adds pre-dispatch adapters for MCP handlers and OpenAI Agents SDK function tools. Both use the existing Agent Control API: authorize the exact action, atomically consume its short-lived lease, then invoke the local tool function. An approval-required response, invalid lease, revoked identity, or unavailable backend means the function is not called.

These adapters protect only functions routed through the wrapper. They do not intercept arbitrary code, provider-hosted tools, subprocesses, or tools registered outside the guarded path. Keep credentials server-side and place real side effects behind a tool handler that the adapter directly wraps.

## Compatibility

| Integration | Version | Install | Adapter |
| --- | --- | --- | --- |
| MCP TypeScript server | `@modelcontextprotocol/server` 2.4.x (Node.js 20+) | Optional peer dependency | `@neuralops/sdk/mcp` `guardMcpTool` |
| OpenAI Agents SDK for Python | `openai-agents` 0.24.x | Optional `openai-agents` extra | `neuralops.guard_openai_tool` |

The JavaScript SDK is version 0.4.0 and the Python SDK is version 0.3.0 in this source tree. They are not yet published to npm or PyPI; install them from a clean clone using the commands below.

## Self-host locally

Start the app and API using the repository quickstart. Register an external identity in Agent Command Center with:

- Environment `dev` or `staging`
- Provider access containing `mcp` or `openai`, matching the integration used
- Permission matching the action: `metadata:read`, `write`, `shell:execute`, `browser:interact`, `external:post`, `secret:read`, or `destructive:execute`

Copy the one-time identity credential to a server-side environment variable. Never put it in an MCP client configuration checked into source control, a prompt, or a browser bundle.

## MCP demo

The runnable server is an in-memory simulation and does not write files or contact external services.

```powershell
cd examples/mcp
npm install
$env:NEURALOPS_API_URL = "http://localhost:8000"
$env:NEURALOPS_AGENT_IDENTITY_ID = "<identity id>"
$env:NEURALOPS_AGENT_CREDENTIAL = "<one-time credential>"
npx @modelcontextprotocol/inspector node index.mjs
```

Call `simulate_publish`. Without a current approval the handler is not invoked and no simulated publish occurs. Review the pending action in Agent Command Center, then call the same action again to exercise the one-use approval and lease. The adapter retains a pending idempotency key in process memory so that this approval-and-retry path addresses the same request. After it succeeds, revoke the identity in Agent Command Center and call it again: the wrapper denies the action before the handler runs.

The workspace starts in metadata-only mode. For an approval summary, an Owner or Admin can switch Reviewer context policy to `Redacted preview`. The adapter then sends only the callback's bounded `summary`, `resource`, and `impact` strings. The callback must redact its values. Raw tool arguments are hashed locally and are not sent in metadata-only mode; switching back clears stored previews.

## JavaScript adapter

```js
import { NeuralOps, AGENT_ACTIONS, AGENT_TOOL_CATEGORIES } from '@neuralops/sdk';
import { guardMcpTool } from '@neuralops/sdk/mcp';

server.registerTool('publish_report', schema, guardMcpTool(neuralops, {
  identityId: process.env.NEURALOPS_AGENT_IDENTITY_ID,
  toolName: 'publish_report',
  action: AGENT_ACTIONS.WRITE,
  toolCategory: AGENT_TOOL_CATEGORIES.WRITE,
  provider: 'mcp',
  environment: 'staging',
  createApprovalPreview: (args) => ({
    summary: 'Publish the reviewed report',
    resource: args.reportName,
    impact: 'One report will be published',
  }),
}, async (args) => publishReport(args)));
```

Pass a callback only when its output is safe for human review; callback output is not automatically scrubbed for arbitrary PII or business-confidential content. The backend rejects preview payloads unless workspace policy enables them and removes known credential patterns before persistence.

For orchestrators that reconstruct an approved call after process restart, configure `idempotencyKey(args, ...handlerContext)` to return a stable, non-secret operation identifier. NeuralOps hashes that value before sending it. Without a callback, the adapter preserves the pending request key in process memory for approve-then-retry, then creates a fresh key after successful execution.

## OpenAI Agents SDK for Python

This demo invokes the real SDK `FunctionTool` boundary directly, so it needs no model API key or external side-effect credentials:

```powershell
python -m pip install -e "sdk/python[openai-agents]"
$env:NEURALOPS_API_URL = "http://localhost:8000"
$env:NEURALOPS_AGENT_IDENTITY_ID = "<identity id>"
$env:NEURALOPS_AGENT_CREDENTIAL = "<one-time credential>"
python examples/openai-agents/demo.py
```

The first call prints that authorization was blocked before the simulated function ran. Approve the pending request in Agent Command Center, then rerun the printed command with the same `--call-id` to execute against the same approval. Revoke the identity and run the demo again with a new call ID; authorization must fail before the function runs.

For an agent that has already been created by your application, wrap its Python function and add the returned function tool to `Agent.tools`:

```python
from agents import Agent, Runner
from neuralops import NeuralOpsClient, guard_openai_tool

client = NeuralOpsClient(agent_credential=credential)
guarded_tool = guard_openai_tool(
    client,
    simulated_write,
    identity_id=identity_id,
    action="write",
    tool_category="write",
    provider="openai",
    environment="dev",
)
agent = Agent(name="governed-demo", instructions="Use the simulated write tool.", tools=[guarded_tool])
result = Runner.run_sync(agent, "Run the simulated write")
print(result.final_output)
```

That application-driven example uses whichever model provider and credentials your agent is configured with. The local boundary demo above does not call a model.

The Python extra is optional. The base SDK remains usable without installing the OpenAI Agents SDK. See [the Python SDK guide](../sdk/python/README.md) for preview policy and approval retry behavior.

## Operational boundaries

### Recovering an interrupted call

At the guarded handler boundary, `action_outcome_unknown` means the host should pause that operation. Capture the error's `recovery` object in your operator workflow. Both adapters use the same field names. For example:

```json
{
  "phase": "tool_execution",
  "leaseId": "lease_example",
  "operation": "publish_report.call",
  "idempotencyKey": "nop_mcp_<hashed-operation-identifier>"
}
```

| Phase | What the adapter knows | Operator action |
| --- | --- | --- |
| `lease_consumption` | Consumption was attempted. This invocation did not start the handler. The server may already have consumed the lease. | Use workspace read access to find the lease ID in `GET /api/agent-control/leases`. Check its status and correlate other attempts for this operation before resuming. |
| `tool_execution` | The server confirmed consumption and control passed to the handler. An error or cancellation interrupted the result. | Inspect the target system's record or receipt for the operation. Treat the lease as spent. A consumed lease alone cannot establish whether the downstream change completed. |

If completion is confirmed, use the downstream result. If the evidence is inconclusive, leave the operation paused. A new action after reconciliation follows the normal authorization and approval policy. The adapters return identifiers to the host; persisting the receipt and pausing orchestration are the host's responsibility. Capture structured errors inside the host boundary if an outer protocol translates exceptions to text. In Python, catch ToolOutcomeUnknownError for interrupted calls. Cancellation carries the same receipt on ToolOutcomeUnknownCancelledError, a subclass of asyncio.CancelledError; record the receipt and re-raise to preserve task cancellation. A synchronous handler already running in a worker thread may continue after cancellation.

For the JavaScript MCP guard with automatically generated keys, keep the function returned by `guardMcpTool`. Calls with the same inputs return the same recovery receipt until the host checks the downstream outcome and calls `guardedTool.reconcile(receipt)`. A matching receipt returns `true` and retires the generated key. A stale or mismatched receipt returns `false`. This acknowledgement performs no tool call. If another action is needed, invoking the guard again requests fresh authorization. Concurrent matching calls using a generated key receive `action_in_progress` while the first call is running. This state lives in the guard instance. For continuity across restarts or processes, persist your operation identifier and receipt and supply an `idempotencyKey` callback. With caller-supplied keys, the host controls rotation after reconciliation.

- High-risk actions require explicit approval. Do not interpret a pending request as permission to run.
- Authorization leases are single-use and bound to identity, action, tool category, operation, context hash, content hash, provider, environment, and idempotency key.
- The lease is consumed before the wrapped function starts. If the function crashes after consumption, reconcile the external side effect before requesting another action; do not blindly replay writes.
- Revocation blocks future authorization and consumption; it cannot undo an external side effect already started by a function.
- The SDK may retry idempotent authorization requests using the same key. Lease consumption is not replayed because its response may be ambiguous.

## Bind a scaling approval to a Kubernetes Deployment

Use this adapter when an agent may propose changing the replica count of one named workload. The host configures the HTTPS API endpoint, namespace, Deployment name, expected Deployment UID, and allowed replica range. Obtain the UID independently when enrolling the workload. Give the host credential only get and patch on the named deployments/scale subresource in its namespace. Keep that credential outside the agent runtime and trust the cluster CA through the host's TLS configuration.

Import createDeploymentScaleTool from the source SDK's kubernetes subpath. Construct the tool once in the trusted host. Call prepare with the desired replica count and retain its returned intent. Pass that same intent to apply through the normal NeuralOps approval flow. If an operator must approve each change, configure that requirement in the workspace policy. A change from two to four replicas is distinct from approval for a different target, count or observed version.

Grant the NeuralOps identity access to provider `kubernetes` and permission `write`. For example, in a trusted server process with the source SDK installed locally:

```js
import { createDeploymentScaleTool } from '@neuralops/sdk/kubernetes';

const scaling = createDeploymentScaleTool(neuralops, {
  apiServer: 'https://kubernetes.default.svc',
  namespace: 'staging',
  deployment: 'api',
  uid: process.env.ENROLLED_DEPLOYMENT_UID,
  identityId: process.env.NEURALOPS_AGENT_IDENTITY_ID,
  environment: 'staging',
  minReplicas: 1,
  maxReplicas: 6,
  getToken: readServiceAccountToken, // Trusted host callback returning the current token
});
const intent = await scaling.prepare(4);
// Retain this exact intent across the approval prompt.
const result = await scaling.apply(intent);
```

The Kubernetes API server compares the UID, resource version and observed replica count as part of the write. A rollout, autoscaler or another operator may make an intent stale. Prepare a new intent and use the normal approval flow again. An interrupted write has an unknown outcome. Inspect the workload and its audit records before reconciling the receipt. A matching desired replica count alone does not identify who changed it. Acceptance by the API server says nothing about whether the new Pods became ready.

For a human running an occasional scale command, kubectl scale already offers resource-version and current-replica checks. The extra behavior here is binding those observations and the enrolled object identity to the agent's NeuralOps authorization. Protection applies only to writes routed through this adapter. [Kubernetes scale preconditions](https://kubernetes.io/docs/reference/kubectl/generated/kubectl_scale/)

Keep the tool instance alive through approval and reconciliation. Pending keys and unknown-outcome locks are process-local. After a worker restart, inspect outstanding operations before requesting fresh authorization.

Run the isolated acceptance check with `node scripts/test-kubernetes-scale.mjs`. The launcher needs Docker, curl, and network access to obtain fixture dependencies. The test itself runs offline in a disposable Linux container. It starts NeuralOps with an empty SQLite database, Kubernetes, and etcd. A scripted workspace owner approves each intent through the API. The adapter uses a separate service account restricted to reading and patching the scale of one named Deployment. The check verifies persisted lease records and replica counts, including a stale approval and a same-name replacement. No Pods are scheduled.
