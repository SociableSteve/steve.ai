# Product specification

## Purpose

steve.ai is an autonomous software factory. A human describes a desired product outcome; the factory determines, implements, independently verifies and delivers the change with minimal human intervention.

The human is a requestor and source of product direction, not a delivery coordinator.

## Product behaviour

- Provide a minimal web UI for conversing with the Product Owner and observing mission progress, outcomes, failures and resource usage.
- Allow natural-language requests, including references to GitHub issues. The Product Owner interprets intent, evaluates value and defines actionable missions with objectives, requirements, acceptance criteria and relevant constraints.
- Make reasonable assumptions and decisions within delegated authority. Seek clarification only for consequential ambiguity or decisions beyond that authority.
- Commission a delivery pod for each mission and manage priorities and concurrency across missions.
- Independently verify changes before publishing a PR. Investigate and remediate implementation, assurance, publication and CI failures without routine human intervention.
- Accept, merge and deliver verified changes autonomously within configured repository permissions and delivery policies. Use existing CI/CD rather than build a separate deployment platform; distinguish a merged change from a confirmed deployment.
- Communicate meaningful progress, outcomes, evidence, trade-offs and genuinely unresolved blockers. Preserve the ability for the human to intervene.

Product Owner replies link to cited sources. A blocked mission surfaces the failed GitHub check and any concise annotations alongside its blocker, with the full evidence available in its run log.

## Product and mission scope

A Product Owner represents one product, which may span multiple repositories. The initial implementation can demonstrate the model with one product and one configured GitHub repository.

Conversations are independent of missions. A conversation may create or discuss multiple missions; a mission may be discussed or resumed from different conversations. Conversational context is not a permission boundary or the authoritative record of a mission.

The initial release responds to human requests. Autonomous backlog selection and proactive mission commissioning are later capabilities; the architecture should not require a redesign to support them. The PO may already commission follow-up or recovery work necessary to fulfil an authorised request.

## Success measures

- Successful autonomous delivery and recovery.
- Fewer human interventions per mission.
- Shorter time from request to verified delivery.
- Resource consumption proportionate to the work.
- Fewer defects escaping independent assurance.

These are measures for learning and improvement, not hard-coded quotas or controls.
