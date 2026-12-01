# Session history memory

Core keeps a bounded hierarchical index of a terminal session's saved visible
conversation and typed host assignment receipts. It belongs to the existing session ID: renaming the alias, changing
models or switching Solo, Delegate and Validate preserves it. Two terminals in the
same directory have separate indexes. There is no new project entity.

Original events remain authoritative. Summaries are derived, lossy navigation
records with source sequence references, hashes and a generation ID. They cannot
prove a finding, grant permissions, satisfy a goal or replay completed work.
Indexing never rewrites original history. This is not a promise of an infinite
context window or lossless model recall.

## Index and recall

During a continuing native goal and after finalized responses, Core indexes visible user/assistant messages and
input questions/answers. A separate allowlisted projection adds specialist
creation, execution, allocation warnings/extensions, stopped rounds and supervisor
reviews. Receipts retain assignment/round identities, immutable specialist pins,
stop reasons, missing-report flags and report/evidence references. Creation and
follow-up receipts also retain a bounded, sanitized preview of the parent-assigned
objective, so a generic or missing report does not erase which check was assigned.
The focused objective for a later round stays distinct from the original task. Worker claims
and supervisor review outcomes stay distinct; an accepted review is not proof of
a vulnerability. Replayed copies of the same transition count once.

Raw tool output, worker transcripts, account bindings, private reasoning, approval
answers and intermediate debate transcripts are excluded. Leaves group eight logical source messages/receipts
or about 12 KB of source text, reading bounded Unicode slices, with a maximum of
4,096 immutable source references per leaf. Ready sibling
summaries form a binary tree. Source hashes are checked before publishing or
expanding; maps validate node integrity without rereading the entire original
history on every turn. Corrupt indexes require a rebuild; summaries cannot repair
originals.

Credential redaction runs across each complete logical message, including
streamed assistant deltas, before source excerpts are sliced. Derived material
joins those masked fragments into coherent logical messages with source headers;
the complete per-fragment references and hashes remain in the node. Host extracts
select complete sentences without breaking exact URLs and filenames. Citation
boundaries come from validated metadata, not header-like text in a message, and
source changes repeat their citation even when relevance changes sentence order.
Logical messages
larger than 128 KiB or 4,096 deltas are safely omitted from derived material and
memory expansion, with an explicit omission marker. Their original saved history
remains intact for local inspection; no partial secret fragments are exposed.
Task previews expose at most 600 UTF-8 bytes. Credential and private email-alias
masking processes the complete original task before bounding it; originals above
128 KiB receive an omission marker. Raw task text is not copied into a derived
record. Its source hash remains independent of current credentials, and the
complete original is used only as ephemeral redaction context. Receipt masking
likewise processes the complete projected receipt before slices.
Projection versions and hashes are checked when original receipts are reopened.

Ordinary chat and Delegate supervisors receive a bounded map on first recall,
provider handoff or native context compaction. Models can call
`read_session_memory` and `expand_session_memory` to navigate their own session
and inspect sanitized original excerpts. Byte `offset`/`limit` page the leaf text;
`sourceOffset`/`sourceLimit` independently page exact source references (64 by
default, at most 128). `sourceCount`, `omittedSources`, `nextSourceOffset` and
`hasMoreSources` make omitted reference metadata explicit. Every original
reference remains available without repeating thousands of IDs in each text page.
Tools cannot select another session.
Native provider compaction and recent-message handoffs remain in place.
Independent workers receive explicit mission context, scope and original evidence,
without arbitrary parent-history summary access. After context refresh, a bounded
current assignment capsule comes from live Core records separately from history.
An old summary saying a worker was running cannot restart it, override a newer
round, enable a disabled specialist or supply budget/account permissions. Live
usage has its own budget view; polling counters does not invalidate structural
task-state revisions on every tick.

## Background compactor

The compactor and Validate's consensus explanation share one provider/model/effort
selection. It **inherits BZZY Core by default**, independently of the terminal's
current model. CLI Settings → Default models → Consensus & Compactor can choose
an independent custom selection or return to Core inheritance. Core itself remains
configurable with `bzzy-core assistant set PROVIDER --model MODEL --effort EFFORT`
and its existing settings APIs.

Inherited selection follows later Core changes; a custom selection remains
independent. Unconfigured inheritance or missing host authentication waits without
falling back to another provider. Jobs pin their selection, the shared settings
revision and, when inherited, Core's revision. Changing defaults affects fresh
jobs, while existing jobs keep their original selection through retries and
explicit resume. Authentication stays in Core's private backend setup.

The optional worker gives foreground work scheduling priority, but a long goal
is never idle. A paid summary waits at most `maxForegroundWaitSeconds` (default
600) behind foreground work. After that it runs with the per-session cooldown,
one background request at a time and within the daily budget. 0 restores
idle-only summaries. Indexing never waits for model output; short material may be retained verbatim without inference.
Larger pending nodes receive source-linked host extractive fallback views. Query
recall combines relevant nodes with recent coverage; originals stay unchanged.
Local extraction also runs when paid compaction is disabled, without creating
paid jobs or reservations. A stopped prior turn or an uncertain paid request
does not prevent local extraction once the source session can run. Active
session/owner/operator pauses and cancellation still stop summary-tree
maintenance. Event capture and the separate conversation/search index keep their
existing behavior; a compactor pause does not delete or disable those originals.
Uncertain paid jobs keep their dispatch receipts and stay paused. An uncertain
outcome is scoped to its own job: it is charged conservatively and never
auto-replayed, but it does not pause the whole session, so the remaining nodes
keep summarizing. A session control left in a legacy `uncertain_request` hold
is re-enabled by the next foreground run, while its individual uncertain jobs
stay parked for explicit inspection or resume.
Status distinguishes `fallbackNodes`, `hostSummaries`, `modelSummaries` and
`uncoveredNodes`; extracts do not increase the completed model-summary count.
Model jobs use the verified restricted document profile, an empty private working
directory and no tools, native commands, account operations or network tool access.

Defaults: 20,000 tokens and 45 seconds per job (the per-job ceiling), 100,000
tokens per UTC day, one compaction request at a time, and 2,048 UTF-8 bytes per
summary. A request carries two separate amounts:

- The **attempt ceiling** is where the backend stops itself. It is the job's
  whole remaining budget (`attemptBudget.tokenBudget`), never the reservation.
- The **reservation** (`reservedTokens`) is what the request holds from the
  daily budget and is charged in full when its outcome is unknown. It is the
  expected cost of one request, not the per-job ceiling, so an interrupted
  attempt cannot drain the daily budget away from the remaining nodes.

The reservation starts from the dispatch estimate (`estimatedTokens`: the bytes
Core supplies plus the full summary). A real request costs more than that,
because the native backend adds its own base instructions and tool schemas and
the model spends reasoning tokens: measured summaries used 10,000–16,000 tokens
against a 6,000–12,000 estimate. Each measured request therefore calibrates a
per-route overhead (`core.session.compactor.route-usage`) that later
reservations add to the estimate. Calibration only sizes the reservation; it
never lowers the ceiling or refuses a node.

The two amounts must stay separate. Passing the reservation to the backend as
its ceiling made every summary cross that limit on its first usage report and
interrupt itself after the model had already answered, so no model summary was
ever published while each attempt was still paid for.

Requests reserve daily usage before dispatch. Host limits bound scheduling, wall
time and accepted output; native backends cannot guarantee an exact billing
ceiling. Reported overages are charged. A request that reaches its ceiling is a
measured budget stop (`budget_limited`, `job_budget`) charged what it reported,
not an uncertain request. A retry is not dispatched when the job budget left is
below what its previous attempt measurably cost or, when that usage is unknown,
below the expected cost of the request on its route; the node keeps its host
extract. A first attempt is never refused on an expectation. Unknown usage
conservatively consumes the reservation; uncertain
dispatched failures require explicit resume. Restart never blindly replays an
uncertain paid request.

A summary that is clean but longer than the 2,048-byte budget is trimmed to a
safe sentence/line boundary and kept (marked `truncated`), instead of discarding
a paid call and recharging a retry; only an empty, control-character or
secret-bearing output still rejects. A retry with too little job runtime left
falls back to the host extract rather than dispatching an attempt that can only
time out and be charged. A paid-lane circuit breaker (`route-health`, the same
exponential backoff as learning reviews) defers fresh paid dispatches after
repeated terminal failures, so a summarizer that cannot meet the output contract
cannot drain the daily budget in a burst; the free host-extract lane keeps
running, a success clears the breaker, and an explicit owner resume resets it.
Previously deferred paid jobs wait out the active breaker without rereading
original source text; cached publication remains eligible during that wait.

### Compactor cost estimate

CLI **Metrics → DeepSeek spending · whole chat** separates Compactor from Chat
and their Total in eligible direct-DeepSeek Solo/Delegate selections. See
[session spending](SESSION-COST.md). The owner-local
`bzzy session-memory cost [SESSION]` command reads the same lifetime estimate;
`status` includes it as `cost`. Reading either view starts no inference or
maintenance. Existing saved sessions work without creating a new chat.

New restricted compactor executions retain one private cost receipt per document
attempt, with the original session/job identity, selected provider/model, reported
input/cached-input/output totals and a pinned price snapshot. Repeated cumulative
telemetry updates that receipt; retries use separate receipts. Chat model changes,
renaming, reopening and memory-index rebuilds do not reset or reprice them. This
first version prices supported DeepSeek Flash and V4 Pro calls using published
rates verified on 2026-10-28. Rates remain labelled estimates, not provider invoices.
Possible peak/Chinese-holiday boundaries and missing cache counters produce ranges.
Other providers and unrecognized model versions remain explicitly unpriced.

Older attempts without receipts remain visible as historical gaps. Conservative
token reservations cannot recover an input/output/cache split and never become
measured dollars. Interrupted requests with reported usage contribute only a
partial known estimate; missing usage is not zero. Only an adapter-proven failure
before any inference establishes zero. Receipts include counts/model/cost metadata,
never summary bodies, credentials or private reasoning, and stay out of portable
project imports. The estimate covers direct background summary generation only;
native backend context compaction and foreground chat/worker costs belong to the
separate Chat subtotal. Hypothetical future savings are not estimated. Updating does not replace code in active runners or
replay old work; new compactions must run through the updated Core implementation.

Session pause/cancel, Core stop, deletion and shutdown stop background work.
An already dispatched summary can finish against immutable sources during an
ordinary foreground turn. Owner/source stops and uncertain requests require
explicit inspection/resume for previously paused paid jobs. After an explicitly
admitted new source run is saved, a host hook reopens local
summary-tree maintenance held by a goal pause/cancel or Core stop. Merely starting
Core, opening status or queueing an idle session cannot clear those holds. The
hook checks the current run ID; a late callback from the stopped run cannot undo
a newer pause. An independent `ownerHold` retains an explicit compactor pause or
cancel across goal/host events and new runs, including legacy owner-stop reasons.
Only the explicit compactor resume operation clears it. While held, summary-tree
indexing, extracts and paid summaries stop; ordinary event capture and the separate
conversation/search index remain unchanged.

New source runs do not resume old paid jobs, alter their uncertain dispatch
receipts or reset charges. Fresh jobs remain governed by the paid settings and
foreground scheduling policy. Startup can recover provably undispatched shutdown
work and checked cached publication without another model request. Known
invalid-output retries retain their settled-attempt receipts and backoff across
shutdown, while uncertain requests remain paused. Already-paused legacy jobs
without enough provenance still require inspection.

Health diagnostics expose `scheduleReason` and `reasonPaused` separately; their
compatibility `reason` prefers the actual pause reason for stopped jobs. A daemon
shutdown preserves an existing compactor pause/cancellation reason, including
owner/session stops and uncertain requests. Repeated queue and backfill calls
do not revise unchanged control fields. Recovery never clears explicit owner
intent or enables foreground inference automatically. See
[permanent sessions](PERMANENT-SESSIONS.md) for the implemented lifecycle,
archive discovery, investigation state and generated MEMORY.md view.

Completed native messages now advance deterministic indexing while the overall
goal continues. Source generation 5 retains whole-message masking, the
unfinished-tail boundary and typed assignment receipts, and groups streaming
fragments before constructing extractive navigation. Task previews stay separate
from worker prose and private bindings. Older derived maps rebuild in bounded
batches without rewriting original events or active goal contracts. Maintenance
also migrates previously queued idle sessions whose older index was caught up;
it honors owner pauses and pins the previously authorized source cursor. Old
generation records remain archived, and old paid jobs retain their own recovery
state. Merely reading memory never starts migration. Source-local memory/compactor cursors, nodes, jobs and
accounting receipts are excluded from project transfer; recipients rebuild their
own indexes from historical originals and never resume imported compactor jobs. Owner-only
settings can allow budgeted inference during foreground work without the
bounded wait (`duringForeground`), with a cooldown. By default foreground work
keeps priority for the bounded wait. See [long-run reliability](LONG-RUN-RELIABILITY.md)
for update/resume behavior, source boundaries and scheduling controls.

## Owner controls

```sh
bzzy session-memory status [SESSION]
bzzy session-memory cost [SESSION]
bzzy session-memory read [SESSION]
bzzy session-memory build [SESSION]
bzzy session-memory pause [SESSION]
bzzy session-memory resume [SESSION]
bzzy session-memory cancel [SESSION]
```

`build` indexes older saved history including a short index tail, without replaying
the chat. Lookup uses existing alias/ID/current-directory rules. Status/read never
queue inference.

Privileged `CoreKnowledge.request` and owner-only `/knowledge/` operations expose
`session-memory.status`, `.read`, `.expand`, `.queue`, `.control`, `.settings`
and `.rebuild`. Editable settings are enabled state and token/time/day budgets,
requiring `expectedRevision` and `reviewed:true`. Rebuild requires the exact
`expectedGeneration` and `reviewed:true`: old queued summaries cannot overwrite
the replacement generation. Control requires the displayed control revision.
These administration operations are not model tools or remote session grants.

The trusted local `backgroundModelSettings()` / `configureBackgroundModel()` API
owns the shared model choice separately from compactor budgets. Configuration
requires the displayed revision and optionally an idempotency request ID. It
validates Core's installed provider/model/effort selection, stores no credentials
and starts no inference. See [Core model settings](ASSISTANT.md).
