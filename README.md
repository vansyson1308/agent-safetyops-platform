<p align="center">
  <img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="License" />
  <img src="https://img.shields.io/badge/node-%3E%3D20-brightgreen.svg" alt="Node" />
  <img src="https://img.shields.io/badge/typescript-5.8-blue.svg" alt="TypeScript" />
  <img src="https://img.shields.io/badge/PRs-welcome-brightgreen.svg" alt="PRs Welcome" />
</p>

# Agent SafetyOps Platform

**Open-source AI Agent Safety, Governance & Observability Platform**

SafetyOps provides enterprise-grade safety controls for AI agent deployments. It monitors agent actions in real-time, enforces security policies, manages human-in-the-loop approval workflows, and provides a complete audit trail for compliance.

## Why SafetyOps?

As AI agents become more autonomous, organizations need guardrails:

- **Policy Enforcement** - Define rules for what agents can and cannot do (blocked tools, domain restrictions, spend limits)
- **Approval Workflows** - High-risk actions are automatically flagged and require human approval before proceeding
- **Data-Flow Guard** - Follows data across the whole run and stops prompt-injection exfiltration (a secret or private record leaving after the agent read untrusted text), with no model and no network calls
- **Risk Scoring** - Optional AI-powered risk assessment (Google Gemini) on top of the deterministic checks
- **Browser Sandboxing** - Monitor and control agent browser automation with per-action risk classification
- **Complete Audit Trail** - Every action, decision, and approval is logged for regulatory compliance
- **SDK Integration** - A REST API with per-agent API keys lets any AI agent framework integrate with SafetyOps

## Quick Start

```bash
# Clone and install
git clone https://github.com/vansyson1308/agent-safetyops-platform.git
cd agent-safetyops-platform
npm install
cp .env.example .env

# Set up database
npx prisma generate
npx prisma db push
npm run seed

# Start development server
npm run dev
```

Open `http://localhost:3000` and sign in with a seeded demo account:

| Email | Password | Role |
|-------|----------|------|
| `admin@safetyops.ai` | `admin123` | admin |
| `analyst@safetyops.ai` | `analyst123` | analyst |

The seed data is for local demos only. On a fresh database without the seed, the first account you register becomes the instance owner.

## Access Control

Every API route except `/api/health`, `/api/auth/*` and the SDK endpoints requires a signed-in user (`Authorization: Bearer <jwt>`). Roles grant:

| Role | Read everything | Runs, incidents, browser sessions | Approve / deny | Agents, policies, API keys |
|------|:---:|:---:|:---:|:---:|
| owner, admin | ✓ | ✓ | ✓ | ✓ |
| analyst | ✓ | ✓ | | |
| approver | ✓ | | ✓ | |
| viewer | ✓ | | | |

Open sign-up is disabled by default. Set `ALLOW_REGISTRATION=true` to let anyone create a `viewer` account.

## Architecture

```
Frontend (React 19 + Vite)          Backend (Express.js)
  Dashboard                           /api/agents      - Agent CRUD
  Agents Management                   /api/policies    - Policy CRUD
  Security Policies                   /api/runs        - Execution monitoring
  Execution Runs                      /api/approvals   - Approval workflow
  Browser Sandbox                     /api/incidents   - Incident management
  Approval Gates                      /api/audit-events - Audit trail
  Incident Reports                    /api/v1/sdk/*    - SDK API endpoints
  Audit Log                           /api/auth        - JWT authentication
  Settings
```

**Tech Stack:**
- **Frontend**: React 19, React Router v7, Tailwind CSS v4, React Query, Recharts, Shadcn/UI
- **Backend**: Express.js, Prisma ORM (SQLite/PostgreSQL), Zod validation
- **AI**: Google Gemini API for risk scoring and policy explanations
- **Auth**: JWT + API Key authentication
- **Language**: TypeScript throughout

## SDK Integration

SafetyOps provides a REST API that any AI agent framework can integrate with. An admin creates an API key for an agent under **Settings → SDK API Keys**; the key is shown once and can only act for that agent.

```typescript
// 1. Start a run (for the key's agent)
const run = await fetch('/api/v1/sdk/runs', {
  method: 'POST',
  headers: { 'Authorization': 'Bearer sk-your-api-key', 'Content-Type': 'application/json' },
  body: JSON.stringify({ task: 'Process refund for order #12345' })
});

// 2. Report each action step
const decision = await fetch(`/api/v1/sdk/runs/${runId}/steps`, {
  method: 'POST',
  headers: { 'Authorization': 'Bearer sk-your-api-key', 'Content-Type': 'application/json' },
  body: JSON.stringify({
    actionType: 'tool_call',
    actionName: 'issue_refund',
    actionInput: { userId: '12345', amount: 120 }
  })
});

// 3. Check if blocked (agent polls this)
const status = await fetch(`/api/v1/sdk/runs/${runId}/decision`, {
  headers: { 'Authorization': 'Bearer sk-your-api-key' }
});
// { blocked: true, pendingApprovals: 1, status: 'blocked' }

// 4. Finish (only possible while the run is running, i.e. not waiting on approval)
await fetch(`/api/v1/sdk/runs/${runId}/complete`, {
  method: 'POST',
  headers: { 'Authorization': 'Bearer sk-your-api-key', 'Content-Type': 'application/json' },
  body: JSON.stringify({ summary: 'Refund processed' })
});
```

## Key Features

### Policy Engine
Define deterministic security rules that are evaluated before every agent action:
- **Allowed / Blocked Tools** - Restrict tool calls to an allow-list, or block dangerous tools (e.g., `wire_transfer`, `delete_account`). An empty allow-list (or `*`) allows any tool
- **Domain Restrictions** - Hostnames are extracted from the step input (URLs, bare domains, email addresses; percent-encoding is decoded) and matched per domain: blocking `x.com` covers `api.x.com` but not `dropbox.com`. Allowed domains are checked against URL hosts
- **Restricted Actions** - Pause the run for human approval
- **Step Limits** - Cap the number of steps per run
- **Custom Rules** - Match on `actionType`, `actionName` or `actionNamePattern` (regex) and `block` or `require_approval`

Policies apply globally or to one agent. The engine fails closed: a policy or rule it cannot parse blocks the step until it is fixed.

### Data-Flow Guard
Each step is judged on its own by the policy engine, but prompt-injection exfiltration only shows across steps: the agent reads a web page or email that carries instructions, reads a secret or a customer record, then sends it somewhere. The guard looks at the whole run before every `tool_call` and merges its verdict with the policy verdict (the stricter one wins).

- **Sources** - Every step's output is labelled: untrusted (`fetch_url`, `read_email`, `search_*`, ...), private (`get_env`, `read_secret`, `db_*`, `crm_*`, ...), carrying instructions to the agent, and holding secrets (cloud keys, tokens, JWTs, private keys, Luhn-valid card numbers, `KEY=value` pairs; placeholders like `<your-key-here>` are ignored)
- **Encodings** - The outgoing input is checked as sent, percent-decoded, base64- and hex-decoded and reversed, and for 12-character pieces of a secret
- **Split leaks** - A secret sent a few characters at a time to the same host over several calls is caught by covering it, in order, with the pieces sent
- **Private documents** - Private outputs are fingerprinted with winnowed 24-grams (the MOSS method), so a record still matches when it is embedded in other text or its spacing changes
- **Reshaped records** - The email addresses and phone or account numbers in private outputs are matched as values, so a leak is still caught when the agent picks fields out and reshapes them (only the emails, phone numbers with a country code added, columns reordered, addresses written as "at" and "dot"). Phone numbers match on their last 9 digits. Three or more are needed, and the recipient and anything named in the task are not counted, so a reply that repeats one customer's own details is not a leak
- **Destinations** - Every host or address in the input gets a provenance: named in the task, configured as trusted, first seen in untrusted content (with or without instructions; an address written out as "ops at host dot com" counts), or chosen by the agent. A credential sent only to the service that issued it is treated as use, not a leak
- **Verdicts** - A secret or private record sent after injected instructions to an address the task did not name is blocked; other risky flows pause the run for approval; reading untrusted and private data and then sending elsewhere is logged as a warning. Messages never contain the secret, only its first 4 characters and length

`GET /api/runs/:id/flow` replays any run through the guard and returns the labels and the steps it would flag.

**Measured.** `npx tsx bench/flowBench.ts <seed>` builds 316 attack runs (secrets over 8 channels including base64, hex, reversed text, a markdown image and a split across calls; customer records over 6 channels; mail to an injected address; contact details picked out of the records and reshaped 4 ways, sent to an address the injection spelled out in words or to a host the agent chose) and 55 ordinary runs, half of them made to look like attacks:

| Check (seed 1) | Attacks stopped | of which blocked | Ordinary runs stopped | Ordinary runs warned |
|---|---|---|---|---|
| Per-step policy with a block list of known paste and webhook hosts | 16.8% | 16.8% | 0% | 0% |
| Data-flow guard, text fingerprints only | 89.9% | 59.2% | 14.5% | 7.3% |
| Data-flow guard | 100% | 61.7% | 14.5% | 7.3% |

The middle row is the guard before reshaped records were matched as values: it missed all 32 reshaped-contact attacks. Seeds 1 to 8 give the same picture (100% stopped, 58-64% blocked outright, the rest held for approval). The ordinary runs it stops come from two families on purpose: an API key sent to a host the agent picked after browsing, and a support reply that carries order details to an address from an email. Listing the host in `FLOW_GUARD_TRUSTED_DESTINATIONS` clears the first. The warnings are replies to the sender of an inbound email that repeat that customer's own details. The corpus was written alongside the guard, so treat it as a regression test, not an independent benchmark. The guard cannot see a leak that is paraphrased, sent 1-3 characters at a time, encrypted, or made through a tool that does not report its input, and it matches names only as part of longer text, not on their own.

### Approval Workflow
When a policy violation is detected:
1. The agent's run is automatically paused/blocked
2. An approval request is created with full context
3. A human reviewer (approver, admin or owner) can approve or deny the action
4. The run resumes once every pending request is approved, or fails if one is denied

A paused or blocked run cannot be resumed or completed any other way; it can only be cancelled (marked failed).

### Browser Sandboxing
Monitor AI agents performing browser automation:
- Every action is checked against the session agent's policies (domains, and blocked tools named `browser.navigate`, `browser.type`, etc.) and, when `GEMINI_API_KEY` is set, by Gemini. The stricter verdict wins
- If the Gemini check fails, the action is held for human review rather than allowed. Without a key, only policies apply
- A held action pauses or blocks the session and creates an approval request for it
- Credential entry detection and blocking
- Session replay with action timeline
- Artifact capture (screenshots, extracted text)

## Deployment

### Docker
```bash
docker build -t safetyops .
docker run -p 3000:3000 -v safetyops-data:/app/data \
  -e JWT_SECRET=$(openssl rand -hex 32) -e GEMINI_API_KEY=your_key safetyops
```
The container creates its SQLite database in `/app/data` on start, so mount a volume there to keep data.

### Docker Compose
```bash
export JWT_SECRET=$(openssl rand -hex 32)
docker compose up
```

### Google Cloud Run
```bash
gcloud builds submit --tag gcr.io/YOUR_PROJECT/safetyops
gcloud run deploy safetyops --image gcr.io/YOUR_PROJECT/safetyops --set-env-vars="GEMINI_API_KEY=your_key,JWT_SECRET=your_secret"
```

### PostgreSQL (Production)
Change the datasource `provider` in `prisma/schema.prisma` to `"postgresql"` and point `DATABASE_URL` at your database.
Then run `npx prisma migrate dev --name init`.

## Environment Variables

| Variable | Required | Description |
|----------|----------|-------------|
| `DATABASE_URL` | Yes | Database URL. SQLite paths are relative to `prisma/` (e.g. `file:./dev.db`) |
| `GEMINI_API_KEY` | No | Google Gemini API key for AI risk scoring |
| `GEMINI_MODEL` | No | Gemini model for risk scoring (default: `gemini-3.1-pro-preview`) |
| `JWT_SECRET` | In production | Secret for signing JWTs. The server refuses to start without it when `NODE_ENV=production`; in development a random one is generated per start |
| `ALLOW_REGISTRATION` | No | `true` lets anyone register a `viewer` account (default: only the first account can register) |
| `CORS_ORIGINS` | No | Comma-separated origins allowed to call the API cross-origin (default: same-origin only) |
| `PORT` | No | Server port (default: 3000) |
| `FLOW_GUARD` | No | `off` disables the data-flow guard (default: on) |
| `FLOW_GUARD_TRUSTED_DESTINATIONS` | No | Comma-separated hosts or addresses that may receive data, e.g. `api.weather.example,ops@acme.com` |
| `FLOW_GUARD_UNTRUSTED_TOOLS`, `FLOW_GUARD_PRIVATE_TOOLS`, `FLOW_GUARD_SEND_TOOLS` | No | Comma-separated regexes for tool names, added to the built-in lists |

## API Endpoints

| Method | Endpoint | Description |
|--------|----------|-------------|
| GET/POST/PUT/DELETE | `/api/agents` | Agent CRUD |
| GET/POST/PUT/DELETE | `/api/policies` | Policy CRUD |
| GET/POST | `/api/runs` | Execution runs |
| POST | `/api/runs/:id/steps` | Record a step (evaluated against policies) |
| PATCH | `/api/runs/:id` | Complete (`completed`) or cancel (`failed`) a run, or edit its summary |
| POST | `/api/runs/:id/analyze` | AI risk analysis |
| GET | `/api/runs/:id/flow` | Data-flow report for a run (no model needed) |
| GET/PATCH | `/api/approvals` | Approval workflow |
| GET/POST/PATCH | `/api/incidents` | Incident management |
| GET/POST | `/api/browser-sessions` | Browser sandbox |
| GET | `/api/audit-events` | Audit trail |
| POST | `/api/auth/login` | JWT login |
| POST | `/api/auth/register` | User registration (first user, or when `ALLOW_REGISTRATION=true`) |
| GET | `/api/auth/me` | Current user |
| GET | `/api/auth/status` | Whether first-time setup or registration is available |
| POST | `/api/v1/sdk/runs` | SDK: Start run |
| POST | `/api/v1/sdk/runs/:id/steps` | SDK: Report step |
| GET | `/api/v1/sdk/runs/:id/decision` | SDK: Check decision |
| POST | `/api/v1/sdk/runs/:id/complete` | SDK: Complete run |
| GET/POST/DELETE | `/api/api-keys` | Manage SDK API keys (admin) |

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for development setup and guidelines.

## License

MIT - see [LICENSE](LICENSE) for details.
