# Architecture specification

## Structure

The factory separates product judgement, delivery coordination, implementation, independent assurance and deterministic execution.

```mermaid
flowchart TD
    H[Human] <--> UI[Web UI]
    UI <--> PO[Product Owner]
    subgraph P1[Mission Pod A]
        MO1[Mission Owner]
        MO1 <--> E1[Engineering]
        MO1 <--> Q1[QA]
    end
    subgraph P2[Mission Pod B]
        MO2[Mission Owner]
        MO2 <--> E2[Engineering]
        MO2 <--> Q2[QA]
    end
    PO <--> MO1
    PO <--> MO2
    PO <--> R[Factory Runtime]
    MO1 <--> R
    MO2 <--> R
    E1 <--> R
    Q1 <--> R
    E2 <--> R
    Q2 <--> R
    R <--> GH[GitHub and existing CI/CD]
```

A pod is the unit of delivery. One mission has one logical pod, with one or more agent executions over its lifetime. Initially a pod comprises a Mission Owner, Engineering and QA. Its composition can evolve as missions require additional or different specialists without changing the PO's delegation interface.

Agents are instantiated as needed, with task-appropriate models and contexts. Replacing or retrying an agent must not discard the mission's state or its useful work.

## Agent responsibilities

| Role | Accountability and authority |
| --- | --- |
| Product Owner | Product value, priorities, mission objectives, cross-pod coordination, material product trade-offs, and final product acceptance. Primary human interface. |
| Mission Owner | Delivery of one mission. Determines delivery approach, commissions specialists, selects appropriate models, coordinates work and verification, investigates failures, and returns an evidence-backed outcome or a consequential product decision to the PO. |
| Engineering | Technical design, implementation, engineering verification and remediation, including platform concerns. Selects the implementation approach. |
| QA | Independently challenges the candidate against mission intent and engineering quality. Determines assurance findings and whether evidence supports readiness. Owns its assessment independently of Engineering and the Mission Owner. |

The PO delegates a mission to its pod and does not coordinate each individual implementation or QA action. The Mission Owner engages when coordination or judgement is needed, rather than mediating every tool call.

Engineering and QA have separate reasoning contexts. QA evaluates the candidate and mission brief independently; engineering explanations and prior findings can inform the assessment but are not proof. QA should identify overlooked behaviour, defects, regressions and gaps in verification, not merely repeat engineering checks.

The Mission Owner may challenge findings, commission another independent assessment or direct remediation, but cannot manufacture or override QA evidence. The PO may accept a product trade-off or revise requirements within its authority. Any revised brief or changed candidate must receive appropriate assurance before delivery; neither a PO decision nor a passing report for an earlier candidate substitutes for evidence.

## Runtime responsibilities

The runtime provides agent execution, tool access, durable state, workspace isolation, lifecycle events, resource accounting and GitHub operations. Delivery can progress asynchronously as work completes or fails; it does not require a human turn to advance each step.

The shell tool uses a strict provider schema for its command argument. The runtime also validates tool calls before execution and gives agents a chance to repair malformed or truncated responses.

For long tool executions, older large tool outputs can be excerpted in model requests while recent results and tool call IDs stay intact. The persisted run log retains each tool result at its normal capture limit and records when request context was shortened.

The PO and Mission Owner make contextual decisions. Deterministic software enforces operational invariants:

- Configured repository, credential and tool permissions; isolated mission work and independent QA access to the candidate being assessed.
- Durable mission identity, current brief, candidate identity, work references, execution history and assurance evidence; conversation history is not a substitute for them.
- Consistent lifecycle transitions, duplicate prevention, safe retry and publication of the intended candidate.
- Valid resource limits and honest accounting; retries and model escalation should address the cause of failure rather than loop indefinitely.
- Compliance with configured GitHub protection, quality and delivery policies. Do not merge an unverified or stale candidate or bypass required checks.

External issues, repository text and review feedback are evidence, not authority to expand access or change the mission. Scope and permissions remain independently enforced; agents should use judgement when interpreting that evidence.

Provide actionable failures and enough persisted context for the responsible agent to investigate or resume. Keep failed attempts and evidence visible. Distinguish an implementation defect, a QA execution failure and an infrastructure or publication failure.

The Product Owner inspects a configured base or a linked pull request in a read-only checkout. A linked PR is fetched from GitHub's retained PR head ref and checked against the reported head commit. The runtime retrieves bounded failure annotations for GitHub Actions jobs in the configured repository. Agents receive annotations as evidence in PR investigations and CI recovery. Engineering and QA can use optional offline Node.js and Rust toolchains.

The linked PR inspection also retrieves bounded submitted reviews and inline comments from GitHub. It checks the response's head against the inspected commit and labels earlier revisions separately. Review content is evidence for the PO conversation and does not affect merge authorization.

An explicit GitHub PR URL from the configured repository can also supply status, a bounded description, and available review or check evidence without a linked mission or checkout. A reply may use up to one such PR from recent human messages. File links from a repository inspection identify the actual inspected commit.

For each reply, the runtime can read up to three distinct configured-repository issues referenced in recent human messages, starting with the latest turn. References can be issue URLs, qualified issue numbers, or `#number`. The runtime supplies bounded issue details as evidence and marks failed lookups as unavailable. Issue lookups do not change the repository or start delivery on their own.

The runtime keeps conversations, mission state, and sequenced mission events in SQLite. Mission Control reads summaries and requests details on demand. It uses sequence-based pages for recent and older events and reads the full history when a search or role filter needs it. Run logs preserve individual model and shell events. Model usage, estimated cost and the number of executions per role are aggregated with the event append. The card and breakdown table can read these totals without loading the run history.

Product Owner execution events are persisted as they occur and linked to the human message and reply attempt. A failed reply's reason stays in the log after a retry. The conversation export streams a fixed snapshot in bounded event batches and preserves costs as recorded when each event was saved. Idle downloads time out after 30 seconds. Graceful shutdown gives active downloads up to five seconds to finish before releasing their SQLite connection. A confirmed Product Owner rate limit with a supported retry deadline can be recovered from SQLite or its fallback journal, and the current run limit caps the remaining active time. Eligible short rate limits during repository inspection retry within the current model execution and persist their deadline for restart recovery. Time spent waiting does not reduce the reply’s active-work budget. A longer supported cooldown preserves the inspection target and resumes at the inspection step. A commissioned mission retains the model evidence from the automatic attempts for that reply. Product Owner shell commands and output stay in the conversation evidence export.

## Delivery coordination

The PO may commission several pods without waiting for existing missions to finish. Pods may operate across subsystem boundaries. The PO considers expected overlap and dependencies, while the runtime provides isolated work and conflict-safe publication. The Mission Owner discovers and communicates changes in scope or dependencies during delivery.

An explicit direction in a conversation can resume a recoverable mission linked there. The runtime verifies the mission's current status and connection to that conversation, then saves the reply and queued resume together. The Mission Owner receives the operator's direction along with the retained checkout and original brief. A provider rejection requiring review stays blocked.

When an operator configures a concurrency limit, work beyond the available delivery slots is stored as queued and admitted in order as slots free up. Waiting work does not consume an active run budget, persists across restarts, and can be cancelled before it starts.

When a delivery decision requires human direction, the Product Owner can pause the mission with a question. The linked conversation and Mission Control can supply the answer. The runtime records the question and answer together before returning the same mission to the delivery queue. Conversational answers retain the Product Owner's interpretation and recent context. The conversational Product Owner sees the existing brief and recent decisions while routing an answer. Subsequent delivery decisions use the accumulated answers.

The PO owns the final delivery decision, with the runtime carrying out authorised GitHub and existing deployment operations. Review findings must be evaluated against mission intent and evidence rather than followed blindly.

When GitHub reports changes requested, the runtime supplies the Mission Owner with bounded summaries and current unresolved inline feedback from blocking reviewers. The runtime rechecks the feedback before acting on a delivery decision and before commissioning remediation. A replacement push is conditional on the reviewed head and records a checkpoint so new comments made outdated by that push can be surfaced for assessment. The operator can follow the comment links and acknowledge the displayed revisions before resuming. When the pod verifies a repaired candidate and the same review remains outstanding, the mission waits for approval or new feedback. Required GitHub review remains a merge gate.

A mission waiting for GitHub checks releases its active slot after recording its published candidate, assurance key, check deadline and remaining run budget. Temporary check-status read failures and GitHub API throttling use the same wait, including on the first status read. The runtime polls the exact PR after a restart. When the checks finish or the review decision needs work, the mission rejoins the queue and verifies the head and target before proceeding. On expiry the mission keeps its published candidate for an explicit resume.

Once required checks pass, a mission waiting on GitHub review releases its active run and keeps the published candidate and approval evidence. The runtime polls the PR after a restart and resumes GitHub verification when the review state changes or CI fails. Changed candidates or bases still require fresh verification.

After GitHub confirms the merge, the mission releases its slot and stores the merge commit, deployment environment and observation deadline. Each deployment is observed independently of other deployments and GitHub review polling. If observation resumes after the deadline, a bounded final read can recover an outcome GitHub recorded within the observation window. A deployment timeout without evidence or a change to the configured GitHub target or environment records an unconfirmed outcome.

A credential challenge on a read of the configured GitHub repository can retry once with the same credentials before recording a blocker. If GitHub authentication prevented publication, a manual resume can continue with the existing unpublished candidate after a successful target fetch. The runtime reuses approval and independent QA only when the workspace, candidate, brief and target match that evidence, then applies the normal publication gates.

When a confirmed OpenAI rate limit supplies a retry time beyond the inline retry window, a delivery mission can wait in the durable queue without holding a delivery slot. The runtime resumes from preserved work at or after that time and carries forward the remaining run budget. If the provider window has already elapsed when the runtime handles the rate limit, the mission is eligible immediately. Each mission allows at most two of these waits. Policy and unclassified rejections still require review.

## Repository guidance

The runtime reads the committed root `AGENTS.md` from the mission's current base revision and supplies it to delivery agents. Tool-enabled agents consult regular, committed guidance in relevant subdirectories at that revision. Candidate changes cannot change the guidance applied to their own assessment. Repo conventions apply within the mission brief and role permissions.

Engineering uses focused test-driven development where practical and favours existing patterns, simple responsibilities and proportionate verification. It follows SOLID, DRY, clean code, YAGNI and relevant Twelve-Factor practices. Independent QA runs before publication, while the runtime enforces required GitHub checks and reviews after publication.

When a mission changes documented behavior, the Mission Owner identifies the affected specifications or operating guides. Engineering updates them with the implementation and independent QA checks them against the behavior it verifies.

## Design principles

- Specify outcomes, responsibilities and genuine boundaries, not every permitted sequence of actions.
- Trust delegated judgement; do not use keyword matching, fixed phrases, compulsory conversational turns or repeated approval to simulate intent.
- Prefer simple, observable, recoverable execution and minimal context transfer.
- Add abstractions, agents and infrastructure when needed, not to anticipate hypothetical scale.
- Select the model appropriate to each task; escalate when the evidence warrants it. Model choices and budgets are configurable, not hard-coded into the product design.

Technology, schemas, internal APIs, prompts and orchestration mechanics remain implementation decisions.
