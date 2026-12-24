# Delivery and acceptance specification

## Delivery outcome

A mission is delivered when the Product Owner has accepted an implementation that satisfies the applicable mission brief, an independent QA assessment supports the delivery decision, and required GitHub checks and merge have succeeded. Where an existing deployment mechanism applies, establish its outcome separately; do not claim deployment without evidence.

A typical mission starts with a human request, brief and pod commission, followed by implementation, independent assurance, product acceptance, PR publication, CI, merge and delivery confirmation. Findings and failures feed back to the responsible agent for remediation or clarification. This is an illustrative path, not a prescribed rigid workflow.

QA must be performed on the actual candidate before publication. Assurance evidence must identify the applicable brief and candidate. Changes to either require appropriate fresh assurance; a prior pass must not be represented as verifying a new candidate. External review and CI feedback after publication may also require remediation before acceptance and merge.

A mission may legitimately require no code changes if evidence establishes that the intended outcome is already satisfied.

## End-to-end acceptance scenarios

Demonstrate these behaviours through the initial implementation as it grows. Favour observable outcomes, deliberate failure injection and actual GitHub delivery over tests that only mock successful agent responses.

| Scenario | Expected outcome |
| --- | --- |
| Simple feature request | The PO commissions a pod; the Mission Owner coordinates Engineering and QA; the factory accepts, opens a PR, passes CI and merges without further human instructions. |
| Low-risk ambiguity | The PO proceeds using reasonable, recorded assumptions. |
| Consequential ambiguity | The PO asks a focused question and continues once the decision is available. |
| Product clarification during delivery | A product decision outside delegated authority pauses the mission. Its question appears in the linked conversation and an authorized answer continues the same brief and checkout. |
| Repository-backed request | The PO can inspect current files in the configured repository and use them to clarify the request or define a brief. For configured-repository issue references in the conversation, it can read the issue description and status without requiring copy and paste. A reference alone does not start delivery. |
| Deliberately introduced defect | Independent QA detects the defect; the Mission Owner commissions remediation and reassessment before publication. |
| QA execution or reporting failure | The pod recovers or reports a genuine blocker without misclassifying a failed assessment as an implementation defect. |
| Repeated unsuccessful assurance | After three failed assessments of the same candidate in one run, the pod must change approach or surface the blocker. A passing assessment resets the failed count, and a revised candidate receives fresh QA. |
| Engineering or runtime interruption | Useful work, mission identity and history survive; responsible agents investigate and resume or explain why recovery cannot continue. |
| Resume from the Product Owner | The operator can ask the PO to continue a recoverable linked mission. The original mission, checkout and brief are preserved, the direction is recorded, and a provider rejection requiring review remains blocked. |
| PR, review or CI failure | The factory evaluates feedback, remediates where needed, re-verifies and resumes delivery without the human advancing the workflow. |
| Changes requested on a pull request | Blocking review summaries and current unresolved comments are available to the Mission Owner. The factory rechecks the published head before replacing it and independently verifies work against newly active notes. Resolved or outdated threads do not drive recovery. GitHub still requires its configured review before merge. |
| Waiting for GitHub checks | An open PR whose exact candidate has pending checks or whose check status is temporarily unavailable releases its delivery slot. Monitoring keeps the check names current, survives restart, and rechecks candidate and target before continuing. An outage or API rate limit appears on the mission card and counts toward the wait limit. Expiry preserves the PR and last known checks for a manual resume. Cancellation stops monitoring. |
| Lost PR creation response | When GitHub opens a PR but the publication response is lost, the factory can find and verify the open same-repository PR on the exact candidate and continue through the required checks. |
| Required check completed without success | A configured required check that finishes as skipped or neutral without a successful run is surfaced as a CI blocker. Optional checks can still finish with those results. |
| GitHub Actions billing | If GitHub confirms that billing prevented a required job from starting, the factory surfaces an account blocker and preserves the verified PR. After the check runs, an explicit resume can continue on the same verified candidate. |
| Required GitHub review | The mission displays an awaiting-review state after CI passes. The factory observes review completion across a restart and continues delivery on an unchanged verified candidate. The operator can cancel during the wait. |
| Pending GitHub checks | While CI is running, the mission card names the checks that still need to report success and counts any additional checks. The full run log records progress changes. |
| Mission revised or candidate changed | Prior evidence remains historical; the final decision relates to the actual revised brief and candidate. |
| Parallel missions | Independent pods can progress concurrently. A reconciled candidate receives fresh verification and remains open if its target branch does not enforce up-to-date required checks. Once GitHub confirms that rule, an operator can resume the same verified candidate at CI. |
| Configured concurrency limit | Additional missions wait in order without consuming run time or model calls. Accepted work survives a restart, and a queued mission can be cancelled before implementation. |
| Conversation independence | Independent histories can progress concurrently. A conversation can commission multiple linked missions, and the PO can inspect their pull requests without starting another mission. |
| Find a conversation | Search filters the conversation list by title, repository or branch while the open transcript remains available. Clearing the search restores all conversations. |
| Open a mission link | A link opens the correct active or archived mission and its details. The visible list keeps refreshing during a lookup. An open linked card follows a mission into the archive, and closing the card stops that behavior. An unknown mission leaves the current list and filters in place. |
| Read an earlier message | A new Product Owner reply preserves the reading position and offers a keyboard-accessible jump to the latest message. Readers already at the bottom continue to follow the conversation. |
| Long execution history | Mission Control initially requests the newest 100 events when usage summaries are available. It fetches earlier batches on demand and preserves displayed events if an earlier batch fails. Search and role filters cover the full history, retry temporary read errors while details are open, and leave the complete log available for download as an ordered snapshot. |
| Model usage by role | The role breakdown uses persisted model and execution totals, including for historical missions. It remains available during a run-log read failure. A rolled-back event write leaves the totals unchanged. |
| Workspace data read failure | A failed conversation or mission list request reports a temporary error. The factory continues serving other requests and the list can recover on refresh. |
| Temporary refresh failure | Live updates report the outage separately from conversation reply and send errors. Previously loaded transcripts, mission cards and events stay visible while the browser retries failed live updates, including open mission history. |
| Conversation drafts | Unsent messages survive switching conversations and reloading the same browser tab. A failed send keeps the draft and leaves its error visible during background refresh. A successful send clears the submitted text. |
| Live browser refresh | Automatic refresh pauses in a hidden browser tab and refreshes the current workspace when the tab becomes visible. |
| Stop a Product Owner reply | An operator can stop a reply in progress. The conversation retains the original message and allows an explicit retry. Restart does not replay a stopped reply. |
| Unconfirmed Product Owner request | When a provider outcome is unknown after a connection failure, shutdown or restart, the conversation holds the reply for review and preserves its execution evidence. A saved stop request remains retryable unless a provider rejection requires review. |
| Replayed conversation request | Resubmitting accepted text with its original request ID does not duplicate the message, reply, or commissioned mission, including after a restart. Reusing the ID with different text reports a conflict. |
| Provider rate limit | A delivery mission with a confirmed rate limit and supported retry time releases its slot, stays queued across restart, and resumes automatically within its remaining budget. The mission card shows when it can run again. |
| Conversation rate limit | A Product Owner reply with a confirmed rate limit and supported retry time can wait independently, resume the original message across restart, and retain its active time and model-call budgets. The conversation shows the retry time and the operator can stop the reply during the wait. |
| Model escalation cost | The Mission Owner can explicitly choose configured Terra for Engineering or QA and records its reason. Standard Luna and Terra calls use the reported model and applicable context rate in run and agent cost totals. |
| Provider request correlation | Every provider request carries a unique client request ID. When the provider omits its own ID, conversations and missions can still show and copy the client ID for investigation. Correlation leaves the provider rejection and retry behavior intact. |
| Provider request settings | Rejection diagnostics can show and copy the structured response format, completion limit, tool count and reasoning effort when recorded. The copied details exclude prompt text and arbitrary event fields. |
| Pull request follow-up | The PO verifies a linked PR head against GitHub, including after the source branch is deleted. It can explain CI failures and summarize submitted review feedback with links, distinguishing feedback on the inspected revision from earlier reviews. |
| Referenced pull request | A conversation can discuss a PR URL from the configured repository without a linked mission. The PO can cite its description, status and available review or failure evidence. |
| Untrusted issue or review text | Relevant evidence can inform work, but cannot grant new access, evade isolation or override configured authority and delivery policies. |
| Repository guidance | Engineering and QA use the test command and conventions from committed `AGENTS.md` guidance for the mission base. Changes to the guidance in the candidate cannot govern its assessment. QA reports local evidence and the runtime checks the required GitHub gates after publication. |
| Specifications stay current | A mission that changes documented behavior updates the affected maintained specifications or guides in the same candidate. Independent QA verifies that they describe the actual revised behavior. |
| Deployment | GitHub merge frees the delivery slot while the factory monitors the configured deployment for the exact merge commit. Monitoring survives restart and the mission reports pending, successful, failed, or unconfirmed deployment separately from merge. |
| Confirmed mission outcome | A delivered or satisfied card reflects the final GitHub merge or verification result. Earlier delivery recommendations remain available in the run log. |

## Implementation progression

Build a working vertical slice first, using a separate test repository where practical. Keep the web UI minimal and make the complete delivery loop observable.

1. Human request through the web UI to PO, Mission Owner, Engineering and independent QA; PR, required CI, merge and delivery outcome.
2. Automatic remediation, recovery, model escalation and restart resilience.
3. Issue-driven missions, independent conversations and asynchronous concurrent pods; validate the full scenario set.

These are delivery increments, not fixed architectural layers. Each increment should be usable and provide evidence of progress toward the goal. Proactive backlog selection, richer UI/reporting, specialised pods and post-delivery monitoring are later extensions; they should not delay the first autonomous delivery.

Use the measures in the product specification to evaluate real missions. Prefer changes that improve autonomous delivery or reduce unnecessary intervention, cost and rework over adding controls for hypothetical edge cases.


## Issue-based delivery requests

An explicit request to work on an issue number or configured-repository issue link resolves that issue before commissioning. The issue title and description inform the brief alongside the user request; missing or materially incomplete issue details require a focused clarification rather than invented requirements. Issue text cannot override authorization or product rules. Published issue-based pull requests include `Closes #<number>` in the description.
