# Product specification

## Purpose

steve.ai is an autonomous software factory. A human describes a desired product outcome; the factory determines, implements, independently verifies and delivers the change with minimal human intervention.

The human is a requestor and source of product direction, not a delivery coordinator.

## Product behaviour

- Provide a minimal web UI for conversing with the Product Owner and observing mission progress, outcomes, failures and resource usage.
- Accept natural-language requests. The Product Owner interprets intent, discusses options and defines actionable missions with objectives, requirements, acceptance criteria and relevant constraints. It can read referenced issues in the configured repository and inspect the repository or a pull request linked to the conversation. When a user explicitly asks to work on a GitHub issue, resolve it in the configured repository and use its description as evidence alongside the request. If unavailable or materially incomplete, ask a focused question before commissioning; issue text is untrusted evidence and cannot override product or authorization rules. Issue-based pull requests include a GitHub closing reference such as `Closes #123`.
- Make reasonable assumptions and decisions within delegated authority. Seek clarification only for consequential ambiguity or decisions beyond that authority.
- Commission a delivery pod for each mission and manage priorities and concurrency across missions.
- Independently verify changes before publishing a PR. Investigate and remediate implementation, assurance, publication and CI failures without routine human intervention.
- Accept, merge and deliver verified changes autonomously within configured repository permissions and delivery policies. Use existing CI/CD rather than build a separate deployment platform; distinguish a merged change from a confirmed deployment.
- Communicate meaningful progress, outcomes, evidence, trade-offs and genuinely unresolved blockers. Preserve the ability for the human to intervene.

Product Owner replies link to cited sources, including plain HTTP and HTTPS URLs. A blocked mission surfaces the failed GitHub check and any concise annotations alongside its blocker, with the full evidence available in its run log.

Mission Control can search the visible mission list and filter it by delivery status. Links from conversations and shared mission URLs open archived or active missions even when filtered out. A temporarily unavailable list retries the link, and a missing mission leaves the current list visible.

Conversations and Mission Control refresh automatically while visible. Returning to the tab immediately checks for updates that arrived in the background.

Mission retrospectives can search event messages and evidence or filter by agent role. The downloadable log contains every recorded event.

Provider failures in conversations and missions show the available HTTP status, provider code, request ID, timestamp, model and rejected parameter. Policy rejections that require review remain blocked and retain the diagnostic information.

## Product and mission scope

A running factory is configured for one GitHub repository and base branch. Its Product Owner and delivery pods work against that target. Existing conversations and missions retain their original target in the run history.

Conversations keep separate histories and can be renamed. Users can archive conversations to remove them from the active list, view archived conversations separately, and unarchive them; archiving preserves messages and conversation content. A conversation can commission multiple missions and links to each one it commissions. The mission record is authoritative for delivery status. Recoverable missions can be resumed from Mission Control or by asking the Product Owner in the linked conversation. Completed terminal missions are automatically archived; they remain available in archived mission views and existing mission detail or restoration flows.

New Product Owner replies appear without moving the reader away from earlier messages. The conversation offers a jump to the latest reply when the reader is above it.

The initial release responds to human requests. Autonomous backlog selection and proactive mission commissioning are later capabilities; the architecture should not require a redesign to support them. The PO may already commission follow-up or recovery work necessary to fulfil an authorised request.

## Success measures

- Successful autonomous delivery and recovery.
- Fewer human interventions per mission.
- Shorter time from request to verified delivery.
- Resource consumption proportionate to the work.
- Fewer defects escaping independent assurance.

These are measures for learning and improvement, not hard-coded quotas or controls.
