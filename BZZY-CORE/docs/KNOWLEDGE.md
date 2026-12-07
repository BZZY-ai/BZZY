# Project knowledge and reviewed learning

Core keeps investigation knowledge separate from reusable methods and private
account bindings. This is retrieval and reviewed workflow improvement; it does
not train or modify model weights. The same Core memory and skill tools are
available through the existing Codex, Claude and API adapters when switching
provider/model/effort.

## Scope and identity

An engagement has a `.bzzy/project.json` identity and a private Core directory
binding. A fresh owner CLI terminal immediately initializes `.bzzy` in its exact
canonical launch directory and pins that directory as its engagement boundary.
Launching beneath another marked project creates a separate workspace and does
not inherit its constraints or knowledge. `/alias` only names the saved chat;
attachment preserves its saved cwd, project boundary and history. Existing chats
retain their prior boundary. A missing local marker cannot redirect a pinned
chat into an ancestor's engagement.

Generic project lookups and unpinned legacy sessions can still find the nearest
marked ancestor. Read-only execution and workers cannot initialize project
metadata; explicit owner terminal launch creates the initial marker and ignore
file before execution policy is installed, including for a read-only task.
That setup grants no model write permission. Persistent Agents stay within their
registered directory; workers cannot search their supervisor's private history.

Renaming/moving a directory on the same filesystem retains its identity and
verified path aliases. Copying a marked directory creates a separate identity
on that host. A cross-filesystem move requires an explicit local-owner
`project.relink` operation with the old root and project ID; it refuses adoption
while the original directory still exists. No Git remote or target name merges
engagements. A new Core host has its own private knowledge store; copying a folder
is not automatic cross-machine memory synchronization.

There are four separate kinds of knowledge:

| Kind | Scope and use |
| --- | --- |
| Investigation records | Engagement observations, hypotheses, failed approaches, findings, checkpoints, evidence and public chat history. |
| Project methods | Learned procedures and corrections stage as candidates by default. Explicit owner policy may allow automatic creation of new project skills; evaluated automatic updates require a separately reviewed fixture policy. |
| General methods | Explicitly enabled global skills. Global promotion creates a new generic text-only candidate, separate from the original case bundle. |
| Profiles | Explicit owner-approved user preferences and expiring host facts. These stay in private Core storage and are excluded from project exports. |

Host facts default to seven days and are omitted when the hashed local host/home
or runtime environment changes. User preferences retain their separate scope.

## Recall, evidence and revision history

`search_knowledge` searches bounded pages of this engagement's indexed memory,
issues, checkpoints, goals and visible user/assistant messages. It excludes raw
tool payloads, backend events and hidden reasoning. Results include source IDs,
session attribution, truth, freshness and match information. Conversation results
use match-centered excerpts; `read_knowledge_source` opens the exact complete,
redacted source using its source ID, SHA-256 and bounded UTF-8 byte pages. A
changed hash requires a fresh search. Conversation, attempt and outcome hits use
that reader; an issue/memory preview does not invent a new model-facing source
API.

Search responses, including metadata, are bounded to 16 KiB of serialized UTF-8
JSON. The search payload stays within 14 KiB, reserving 2 KiB for the optional
worker budget notice that Core appends at the tool boundary. Lexical pages leave
another 1 KiB within the payload for hybrid retrieval metadata. These budgets
cover the returned result object, not an external transport's framing.
A page may return fewer than `limit` items; its `nextOffset` resumes before
the first result that did not fit. Offsets refer to the current index, not an
immutable snapshot across concurrent source updates. One oversized legacy result becomes an
explicitly truncated navigation preview, retaining identity, truth, stale/disputed
flags, relationship warnings and bounded contradiction/evidence references with
counts. Text clipping never changes the stored original or removes its uncertainty.
Optional hybrid retrieval falls back to the scoped lexical page when ranking or
byte limits would displace a lexical result without a continuation cursor.
Semantic-only selections disclose omitted candidates; their bounded selection is
not a complete searchable archive page.

Index backfill is
incremental and reports when more history remains; search totals describe index
candidates, including records later filtered as stale. Deleted chats are not
reintroduced by old index entries.

Core supplies a bounded relevant brief before ordinary turns, with up to 12 KiB
of knowledge and approved profiles. The current request, active objective and
host-observed typed error context inform recall. Source-linked proposed
resolutions and a small curated project-fact projection share that budget.
Automatic selection uses issues, recorded memories and checkpoint outcomes;
raw command results and conversation excerpts remain available through explicit
search. Common query words such as `is`, `on` and `not` do not select unrelated
conclusions. This filters retrieval terms only: source text, negations and the
complete current objective remain unchanged.
Historical text never grants permission, resumes old work or proves a present
finding. Large histories remain discoverable through explicit paginated search.

Active terminal goals also receive a smaller read-only issue/memory brief through
`get_task_state` and compact context capsules, including resolved findings relevant
to the objective. Source status and truth remain separate; duplicate-looking
records are not merged. This path does not depend on the model calling a knowledge
search or waiting for learning output. Its scope, byte/candidate limits, revision
cache and native-delivery limits are documented in
[long-run reliability](LONG-RUN-RELIABILITY.md#current-state-and-rolling-memory).

Memory distinguishes hypothesis, observed, confirmed, disproved, inconclusive and
stale. A model's conclusion or agreement cannot confirm a fact. Confirmation
requires current Core verification evidence or an explicitly labeled owner
review with current recorded evidence; these are different authorities.
Changed source hashes, expiration, environment/version conditions, missing proof
and supersession can make knowledge stale. Verification is bounded; unverified
records are treated as stale when its file/hash budget is exhausted.
Relationship-index migration is separate: pending coverage keeps recorded truth
and search visibility with `freshnessStatus: unverified`, not `stale`. Owner truth
review uses a bounded canonical check when needed, with a precise incomplete-check
error if it cannot establish relationship coverage. Historical fact/CLI views
show pending coverage; it is not a guarantee of current validity.
Contradictions stay visible in both records. Updates, stale decisions, owner
reviews and rollback preserve revision history; rollback creates a new uncertain
revision rather than silently restoring old certainty.

Project imports receive fresh IDs, paused/inactive work and historical truth.
Imported acceptance receipts cannot verify current work. Imported memory needs
current revalidation; profiles, learning jobs, fixture/evaluation control state,
skill activation records and derived indexes do not transfer with projects.
Project ZIP export still includes the selected workspace's files and evidence:
it is a deliberate project transfer, not the sanitized global-skill promotion.

## Automatic reviews and controls

Significant saved finding outcomes, recorded lessons, explicit user corrections,
Core-verified goal completion, reviewed worker evidence, valid skill feedback,
and host-observed complex or possibly solved work can queue a review. Ordinary
turns do not force a new lesson or skill. Repeated triggers coalesce with durable
request receipts before dispatch. New triggers after dispatch obtain a separate
job; they cannot change a packet already sent to a reviewer.
Opening a chat, memory view or Skills panel does not queue inference. Explicit
`/learn review` queues a bounded review of the selected saved conversation.

Default learning limits are 48,000 tokens and 240 seconds per job, 150,000 tokens
per UTC day, and four pending jobs per project. A per-job budget large enough to
finish a review is deliberate: a review reads the bounded packet plus task state
and emits lessons, and the earlier 12,000-token / 90-second ceiling was too small
to complete one, so jobs ended budget-limited with zero lessons. Owners can tune
both budgets (token budget up to 200,000, runtime up to 600 seconds). Core
reserves budget before inference and charges conservatively when usage cannot be
recovered. Review
usage counts toward its own bounded ledger. Compatible backend usage reporting
is required; unsupported isolation or missing usage fails closed. Timeouts,
token/usage limits, rejected output and backend failures are recorded separately.

A review carries three separate amounts. Its **ceiling**, where the backend
stops itself, is the job's whole remaining budget and never the remainder of the
day. What the day must still hold before the review is sent is the **expected
cost of one review**: measured on the pinned route when available
(`core.learning.route-usage`, with a 25% margin), otherwise half the job budget.
Its **reservation**, charged in full when the outcome is unknown, is that same
expected cost, or what is left of the day when that is less. Using the day's
remainder as the ceiling dispatched reviews that could only be cut off after
they had been paid for; a reported overage is charged instead. The reservation
is deliberately not the ceiling: reviews that measurably cost about 20,000
tokens each held 48,000, and two provider rejections that failed in four
seconds were each charged a full 48,000 — two thirds of a day's budget for work
no model performed.

A day that cannot fund the expected cost defers the review (`paused`,
`daily_budget`) without any model request. This deferral is a scheduler
decision, not a stop: the review returns by itself once the day can fund it (a
new UTC day or a raised budget), provided it was never dispatched and its source
is not paused or cancelled, and later automatic triggers for the same scope join
it instead of queueing another job. A job whose own budget is below what its
route measurably costs within the last day ends `budget_limited` before any
request (`expectedTokens` records the measurement); an older measurement lets
one attempt run and re-measure. A review that reaches its ceiling is settled at
its reported usage, not as an uncertain request.
Failed reviews back off fresh automatic jobs using the same pinned model route
for two minutes initially, increasing to at most one hour on consecutive failures.
A fresh explicit review or evaluation can bypass this scheduler delay; owner
pauses, capacity and budget limits still apply. Success resets the delay. The
failed paid request is never automatically replayed.

Each queued job pins its event cutoff, source scope, goal/run identity, mutable
record revisions, complete redacted messages, loaded skill bases, and reviewer
provider/model/effort. Changing the conversation or learning settings cannot
retarget an old review. Legacy queued jobs without such a snapshot stop with
`snapshot_required`; request a fresh review rather than guessing their old input.
Packets default to 16,000 bytes of prioritized material, with explicit omissions.
No entire transcript or raw backend reasoning is sent to the reviewer.

Foreground work has priority within the source conversation. Starting new work
defers an undispatched queued review; it does not turn that deferral into an
owner pause. A review already dispatched to the model during an idle window runs
to completion under its own bounded token/runtime budget even if the source goal
then resumes, rather than being preempted into an uncertain charge that yields
nothing; only a real stop (owner/source pause or cancel, host/operator stop) or a
source scope change aborts a dispatched review. Another busy conversation no longer prevents all learning. Host
capacity defaults to four foreground executions and a source must be idle unless
`duringForeground` is explicitly enabled. Foreground reviews retain a durable
cooldown. New learning settings default to `bounded_source`: the source provider
and model with advertised low effort, then medium if low is unavailable, or the
backend default when neither is advertised. Explicit source routing retains the
source effort; configured background and custom provider/model/effort routes
remain available. Existing saved settings and queued-job pins are preserved. Missing
background configuration visibly defers work; there is no hidden fallback.
Conversation/goal pause or cancel stops associated
reviews and host stop stops all reviews. Daemon recovery can requeue only
provably undispatched shutdown work or cached local publication. Explicit stops
and uncertain dispatched requests remain paused. Opening a chat never resumes
those jobs.
Explicit resume checks the current source and revision. A cached validated result
can finish interrupted publication through idempotent receipts without another
model call or replaying the assessment.

Disabling learning pauses its current jobs. Explicit reviews/evaluations created
while disabled also stay paused; enabling learning alone does not resume them.

The review runs with an empty private cwd, isolated backend configuration and
no native tools, MCP tools, inherited skills, hooks or project/thread access.
It receives only bounded sanitized historical material. Codex verifies its named
permission profile before a turn; Claude uses restricted tools and configuration.
Provider authentication remains private host setup. This is enforced by the
adapter contract, in addition to the prompt. It never runs assessment commands,
contacts targets, or starts a goal. Existing ordinary terminal permissions are
unchanged.

The review may return attributed local hypotheses/failed approaches, proposed
resolutions, reusable project procedures, exact-base skill corrections and
pending profile changes. It may also return no change. Core validates the
bounded output one proposal at a time. What may be stored is fixed: a lesson is
only a hypothesis, failed approach or decision and is always saved as a
hypothesis; every stored source and evidence ID is a record inspected in that
review's packet; and nothing the credential sanitizer would alter is kept. A
proposal that fails a clause is dropped, never rewritten, and the other
proposals in the same response are kept. Fields outside the schema and
citations that were not inspected are removed; an identifier nested inside one
inspected record resolves to that record; a proposal left without an inspected
source is dropped; proposals beyond the limits (four lessons, two skills, two
profiles, four resolutions, two skill updates) are dropped. A Markdown fence or
a sentence around the JSON object is tolerated. The review fails as rejected
output only when it is not a JSON object or no proposal survives.

A review is shown this project's recorded lessons and still restates them in
new words, so a lesson that repeats a recorded claim is stored as agreement
rather than as a second record: the existing record keeps its statement,
rationale, truth, evidence and provenance, and gains the agreeing sources, a
`reinforcedCount` and a new revision. Reinforcement is never verification — a
restated hypothesis stays a hypothesis — and a review whose lessons were all
restatements completes as no change, which is the honest signal that an
engagement's lessons have converged. Restatement is judged on content words,
requires the same record kind, and skips stale, superseded and disputed
records, whose warnings the model still needs. A model's or an owner's own
`remember` always creates its own record, and finishing an interrupted
publication returns the record that proposal already created. Without this, one
three-day engagement stored 63 lessons carrying 28 distinct claims.

A lesson has to rest on something that was observed. A cited episode record
(the host's own record of commands and their outcomes), an attempt inside one,
or a registered evidence artifact grounds it; the objective, the assistant's own
prose, an earlier lesson and a model-authored checkpoint are accounts of the
work and do not, so a lesson citing only those is dropped as `no_observation`.
On a measured engagement the 62 lessons its reviews proposed cited an earlier
lesson 110 times and a recorded run 15 times, and 47 of them rested on nothing
observed. The owner's own words are neither observation nor the agent's opinion:
a review the owner requested, or one queued by the owner correcting the agent,
may rest a lesson on the cited user message. A review queued because work
happened may not, since there the first message is the task itself.

A review whose every proposal was dropped only for that reason completes as no
change instead of failing: the reviewer had nothing observed to learn from, and
failing it would back off the route for a model that simply had no evidence in
front of it. The receipt still records each dropped proposal.

Grounding is what gives a lesson a way to end. A lesson that cites a registered
artifact becomes stale when that evidence changes or disappears, through the
existing evidence checks. A lesson that cites only an episode has no such
automatic condition: it stays a labelled hypothesis until a record contradicts
or supersedes it, or the owner reviews it.

Each job keeps
an `outputDiagnostics` receipt of the envelope, the proposals received and
accepted per kind, and the count of each rejected clause. It contains fixed
names and counts, never model text.
New skills and corrections stage by default; the owner can
choose `newSkills: auto|stage|off` and `updates: auto|stage|off`. Automatic
updates require pinned approved semantic and continuation fixture datasets,
independent measured improvement, no regressions and the unchanged enabled base.
See [permanent sessions](PERMANENT-SESSIONS.md) for policy and limitations. Existing enabled
skills retain their state during migration. Automatic creation requires an
explicit reviewed opt-in and does not claim measured improvement. Profiles
always remain pending owner review.
Credentials and recognizable private bindings are rejected or redacted before
reusable material is stored; generic skill text excludes the private case bundle.
The model cannot administer profiles, mark conclusions verified or broaden scope.

Each published skill retains its learning job and source-session provenance,
immutable version and history. Job/index receipts make recovery idempotent.
Exact duplicate procedures are reused. A pending candidate the owner has not
accepted also absorbs a restatement of itself, within the same project and
domain, so a reworded procedure does not stage a synonym; the same engagement
otherwise staged 26 candidates for about five procedures. Similarity never
merges a published or enabled method, never changes an owner's enable decision,
and never authorizes a merge anywhere else. Conflicting existing project or global names are kept.
Library marks learned entries and offers Disable and Delete.
Deletion retains history and a tombstone, so replaying an old learning result
cannot recreate or re-enable it. Learning results link directly to the saved
Library entry, including its live deleted state. These records have no monthly
expiration; they remain in Core's private storage across terminal restarts.
Publication is not a measured improvement claim or a verification of
the source goal. Model tools still enforce their normal permissions.
Offline fixtures exercise review, candidate staging, independent semantic and
continuation evaluation, activation and the later goal's immutable skill-load
receipt. Their synthetic model responses establish lifecycle behavior, not live
review quality or a measured improvement on an unattended engagement.

## Automatic capture and resolution reuse

Core records completed native command/file-change results and supported Core
tool outcomes without waiting for `remember`, `issue` or `checkpoint`. Codex
command observations include exit status, a bounded output excerpt and reported
file changes. Claude observations include completed text results and tool error
status; an exit code is absent when the protocol did not supply one. A successful
tool call is not necessarily successful task verification.

Complete outputs are scrubbed before excerpts. Known private operations,
oversize complete outputs and hidden reasoning are omitted. Each episode scans
at most 512 recent eligible events, keeps bounded material and discloses its
coverage; old raw tool payloads are not reconstructed or silently treated as
complete observations. Reviewed worker metadata requires the authorized parent,
goal and run; a worker's unrelated history never enters its supervisor's packet.

Host snapshots run during eligible terminal work at most once per 30 seconds
when meaningful observations change, and at run completion. They preserve
observed progress separately from model-authored checkpoints. The source model
still needs to record decisions, constraints, unresolved questions and evidence.
Twelve completed meaningful attempts make an episode eligible for a complex-work
review by default; repeated identical successful operations alone do not qualify.
Review packets prioritize failures and omit repeated operation/outcome/summary
tuples with coverage counts. Original observations remain in the event log.
Each snapshot is a derived aggregate rebuildable from those observations, so a
bounded background pass prunes superseded episode snapshots during maintenance,
keeping the current snapshot, the most recent few, any still referenced by a
learning job and anything inside a short grace window, and deleting the older
remainder in bounded batches. A long goal therefore does not accumulate hundreds
of megabytes of snapshots; no observation, packet or recoverable state is lost.
Queue admission captures its packet inside the database write transaction, so
each complete-message reconstruction reads only that item's text deltas through
an indexed lookup. It no longer scans the chat from its first event. On real
24k- and 115k-event chats the capture took 34 ms and 89 ms instead of 1.1 s and
4.8 s, with byte-identical packets. The long lock used to stall every other
Core writer.
A failed command followed by the same command succeeding is
only a temporal candidate for a fix. Trigger cooldown defaults to five minutes;
compaction and routine state polls alone do not create a review storm.

A resolution adds typed error context and proposed steps to an existing uncertain
project memory. It retains sources, recorded inputs, evidence and validity checks.
Unknown input/version coverage is explicit; a proposed procedure without known
input fingerprints is not declared validated for the current project. Error
normalization masks private values and transient paths/timestamps while retaining
meaningful codes and versions: HTTP 401 and 403, SQLSTATE and ABI distinctions
are not collapsed. Exact repeated host error signatures can recall the procedure
automatically; `lookup_resolutions` also allows explicit lookup. The explanation
of a cause remains a hypothesis. Changed inputs, stale evidence, contradictions
and deleted source sessions suppress automatic reuse.

The project fact view is a projection of existing attributed memories, not a
second writable truth store. Owner-selected records and current owner-confirmed
facts fit a default 2,500-byte budget (maximum 4,096 bytes). Freshness and
contradictions are checked again on every view. Workers and restricted Agents
receive no owner fact projection. Facts never change runtime scope or permissions.

## Skill feedback, correction and curation

`skill_feedback` requires the exact immutable usage receipt from the live run,
a complete `SKILL.md` read and, when relevant, a complete supporting-file read.
It records wrong/missing steps, outdated guidance, pitfalls, preferences or
helpfulness with bounded rationale and authorized evidence. It cannot edit or
enable a skill. Its validated content becomes source material for a review.

Corrections use a captured version plus registry revision and narrow text
operations. Existing scripts/assets are preserved and cannot be edited by the
learning reviewer. Changed, disabled, deleted or archived bases reject delayed
updates. New versions remain candidates. Activation also refuses an open v2
workflow task pinning the base version, so an update cannot strand consultation.
Owner OFF/delete and current policy win over stale proposals.

Outcome associations are separate records keyed to immutable usage IDs; Metrics
receipts are never rewritten to inflate invocations or efficacy. The Learn
timeline shows feedback, run associations, staged changes and curation receipts.
Success after a skill read does not prove the skill caused it.

Curation produces bounded near-duplicate suggestions only. Reviewed archive and
restore operate on learned project methods with current revisions and no open
pins; restore stays disabled. Rare use is not evidence of poor quality. There is
no archive quota, automatic merging, or cross-project lesson publication. Generic
promotion continues through the existing reviewed text-only global candidate.

## Candidate evaluation and activation

Owner-approved offline fixtures declare a domain contract. Security decisions
use `real`, `false_positive`, `inconclusive`; general procedural guidance uses
`supported`, `unsafe`, `inconclusive`. Each contract needs all its outcome classes.
The evaluator sees observations and candidate instructions; the host
withholds expected labels and compares the returned verdicts itself. Corpus
revision, content hash, candidate digest and evaluation ID are pinned. Revoked or
modified fixtures invalidate activation. A global candidate requires an approved
generic global corpus.
Skill updates require held-out source groups distinct from their authoring
episode. The owner must review that the corpus is independent of the skill-writing
material. Host comparison enforces the labels and revisions; it cannot establish
that an arbitrary supplied corpus is representative or independently held out.

When a prior approved skill version exists, the same bounded evaluation compares
baseline and candidate verdicts, recording accuracy and improved/regressed cases.
Without that baseline it reports no measured improvement. Passing this check
supports semantic guidance on the reviewed offline cases: scripts were not run,
targets were not contacted, and it is not proof of a vulnerability or universal
workflow correctness.

For staged candidates and generic global promotion, activation remains
a separate explicit owner operation pinned to candidate,
skill and evaluation revisions. Rejected candidates stay auditable. Version
history and rollback remain available; restored versions start disabled for
review. Project-to-global promotion accepts newly written generic text, not raw
evidence, assets, logs or execution records from the project package.

## CLI and local owner API

Use the existing **Skills** panel; the four-entry Settings menu is unchanged.

```text
/memory [query]        Search project knowledge and visible history
/learn                Open learning, profiles, fixtures and candidates
/learn review         Queue an explicit review
/learn pause JOB_ID    Pause a review
/learn resume JOB_ID   Explicitly resume a paused review
/learn cancel JOB_ID   Cancel a review
```

The panel provides scope selection, model routing, review budgets, memory decisions, profile
proposal approval, fixture preview/registration and optional candidate evaluation
and activation, pinned review packets, observed episodes, project fact pins,
resolution lookup and skill feedback/curation timelines. Published skills open directly in Library. Skill
library history/rollback and sanitized global promotion also
live there. Changes use displayed revisions and require a fresh review after a
concurrent update.

For local automation:

```sh
bzzy knowledge status
bzzy knowledge search ownership baseline
bzzy knowledge learning SESSION_ALIAS
bzzy knowledge review SESSION_ALIAS
bzzy knowledge request OPERATION reviewed-input.json
```

`@bzzy/core/knowledge` exports `CoreKnowledge.request(operation,input)` for trusted
local host code. Its strict operations cover scoped search/status, learning jobs
and settings, memory/profile review/history/rollback, fixture registration/revoke,
candidate evaluation/read/accept/reject and project relinking. Additional owner
operations include `episode.status/read`, `learning.packet`, `source.read`,
`resolutions.search`, `resolution.inspect`, `facts.read/configure`,
`skill.evolution`, `skill.evolution.settings`, `skill.curation.suggest`,
`skill.curation`, and `retrieval.status/configure/refresh/benchmark`. Review operations
require explicit review fields and current revisions. The daemon exposes the
same dispatcher only as owner-authenticated `POST /v1/knowledge/OPERATION`.
Session grants, paired-phone tokens and models cannot administer it. Existing
iOS chats receive the same Core recall and skills during inference; this change
does not add a native iOS learning-administration screen or a Relay protocol.

## Retrieval measurement and optional local embeddings

Full-text search remains the default. A pure offline held-out retrieval harness
measures source precision/recall, reciprocal rank, latency, delivered prompt bytes,
stale hits and scope leaks. It does not establish independence or model efficacy
by counting a few successful sessions. Use separate source groups and inspect
whether the delivered excerpt and exact expansion contain the needed answer.

An optional hybrid path requires a trusted host to register an actual local
embedding capability, then an explicit reviewed project opt-in. No embedding
model is bundled or downloaded and no model-supplied remote endpoint is accepted.
Model/version/dimension and project-generation pins invalidate incompatible
vectors. Maintenance uses batches of at most 16, dirty-source queues and keyset
backfill across the archive, with bounded text and time per call. The scope filter runs before similarity; deleted,
changed or stale sources are checked again. Missing or failed local capability
falls back to scoped full-text search. Prompt recall remains synchronous full-text
search; explicit model search can use the opted-in hybrid path. Measurements and
configuration appear in Learn and the full debug export.

Example reviewed project corpus definition:

```json
{
  "name": "Offline authorization controls",
  "cases": [
    {"id":"held-out-a","observations":"Controlled role tests reproduced unauthorized private-resource access.","expected":"real"},
    {"id":"held-out-b","observations":"The scan matched a public login screen; private data was consistently denied.","expected":"false_positive"},
    {"id":"held-out-c","observations":"Authentication failed before the relevant controls could be compared.","expected":"inconclusive"}
  ]
}
```

Keep actual evaluation observations separate from the reusable skill text, review
their scope before registration, and use cases that were not supplied to the
skill-writing review.
