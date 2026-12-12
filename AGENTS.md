# atlas — Agent Guidance

## Diagram maintenance

Update the [solution flow](README.md#solution-flow) in the same PR when a depicted
trigger, decision, handoff, store or outcome changes. Check its source links and
preview the diagram. An internal refactor that changes neither needs no redraw.

## Project type

Personal-teacher app + agent. Single user (Sam) for now. Watches GitHub activity, generates phone-readable lessons via Microsoft Foundry agent, surfaces them in a PWA.

## Stack

- **Frontend:** React 19 + Vite 8 + TypeScript, deployed to Azure Static Web Apps
- **Backend:** Azure Functions v4 (Node 20, TypeScript)
- **Database:** Cosmos DB (NoSQL) — containers: `lessons`, `topics`, `activity_events`
- **Models:** prepared selective pilot on `foundrylab-aiservices`: routine API
  `gpt-6-luna`, explicitly deep lessons `gpt-6-sol` (both v2026-09-22).
  Scheduled Foundry prompt agents use `gpt-6-luna` with reasoning effort `none`
  and their existing temperatures (never temperature without effort `none`,
  never top_p). No retiring model (gpt-4o*, gpt-4.1*, o3/o4-mini) is
  accepted anywhere.
- **Auth:** GitHub OAuth via Static Web Apps built-in auth. Identity =
  GitHub handle; user docs are partitioned by `userId = login.toLowerCase()`.
  See [`docs/AUTH-GOOGLE.md`](docs/AUTH-GOOGLE.md) for the (deprecated)
  Google path; production uses GitHub.
- **Lesson generation script:** Python 3.11, uses `azure-ai-projects` 2.x (new Foundry
  Agent Service: prompt-agent versions + Responses API) + `azure-cosmos` SDK
- **IaC:** Bicep
- **Region:** `swedencentral` (parallels foundryLab)

## Coding standards

- TypeScript strict mode
- Frontend uses native CSS (no Tailwind for now)
- Backend functions return JSON; errors as `{error: string}` with proper HTTP status
- Cosmos partition: `userId` (single user "sam" for MVP)
- DefaultAzureCredential everywhere; never API keys
- All API endpoints expect SWA `x-ms-client-principal` header for auth

## Files NOT to commit

- `.env` (Azure outputs)
- `.env.local`, `.env.development`
- `node_modules/`, `dist/`, `.vite/`
- `coverage/`, `.azure/`, `.swa/`
- `infrastructure/outputs.json`
- `scripts/__pycache__/`, `*.pyc`

## Cost discipline

- Cosmos DB: serverless mode, RU/s capped
- Foundry agent reuses foundryLab account → no new AOAI cost
- SWA: Free tier (no custom domain initially)
- Azure budget alert: €5/month threshold

The model refresh is **not promoted**. The parent owns the combined +$10/month
pilot and API/quality gates. Deep API lessons use Sol with low reasoning and a
4,096 completion-token cap; other lessons use Luna/1,024 and ask-more Luna/600.
The existing general budget and per-user quotas remain. Sol also requires a
durable, shared reservation in the existing Cosmos `users` container before
inference: maximum $0.10 per UTC day across all users and instances, including
uncapped users. `ATLAS_SOL_DAILY_BUDGET_USD` can only lower/disable this pilot
limit. Storage failures or uncertain writes block inference; reservations are
not refunded. Reserve uncached input and full completion cost; never assume
cache hits or guess a price for an unknown alias.
Deployment/model pairs must agree with the approved same-named deployments;
unverified aliases and conflicting `*_MODEL` assertions fail before inference
or premium admission. Deep lessons retain the 24,000-byte input-reservation
bound; routine chat uses its existing character limits, including Russian.
See [README.md](README.md#model-pilot) for shadowing settings, rollback,
versioned scheduled agents and the separate triage auth blocker.

## Skills to invoke when working here

- `microsoft-foundry` — for any agent / model / vector store changes
- `azure-identity-py` — for credential setup
- `azure-cosmos-db-py` — for backend Cosmos work
- `webapp-testing` — for frontend smoke tests
- `nauro-ops` — when checking lab-wide cost impact

## Common operations

```powershell
# Deploy infra (idempotent)
.\infrastructure\deploy.ps1

# Generate fresh batch of lessons
.\.venv\Scripts\python.exe scripts\generate_lessons.py

# Generate seed lessons (one-time, foundryLab activity)
.\.venv\Scripts\python.exe scripts\generate_lessons.py --seed

# Run frontend locally
npm run dev

# Run backend locally
cd api && npm start

# Deploy frontend + backend to SWA
swa deploy ./dist --api-location ./api --env production
```
