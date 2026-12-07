const modelLabel = selection => [selection?.provider, selection?.model].filter(Boolean).join(' / ');
const tokens = (value, complete = true) => value == null ? 'usage unavailable' : `${complete ? '' : 'at least '}${value.toLocaleString()} tokens`;

export function delegationTokenLines(session, usage) {
  const count = usage.assignmentCount ?? (usage.agents?.length || null);
  const providers = usage.providers || [], agents = usage.agents || [];
  const handsKnown = count === 0 || (providers.length ? providers.every(provider => provider.available) : agents.length > 0 && agents.every(agent => agent.available));
  const hands = count === 0 ? '0 tokens · not used (no assignments)'
    : handsKnown ? tokens(usage.delegatedTokens)
      : usage.delegatedTokens > 0 ? tokens(usage.delegatedTokens, false) + ' · some usage unavailable' : 'usage unavailable';
  const executor = providers.length === 1 ? providers[0] : session.executor;
  return [
    `BRAIN${modelLabel(session) ? ' · ' + modelLabel(session) : ''}: ${tokens(usage.supervisorTokens)}`,
    `HANDS / EXECUTOR${modelLabel(executor) ? ' · ' + modelLabel(executor) : ''}: ${hands}`,
    `TOTAL: ${tokens(usage.totalTokens, usage.complete)}${usage.complete ? '' : ' · some usage unavailable'}`,
    // The totals above are dominated by context the backend resends on every
    // request. A supervisor holds one long thread while each worker runs a
    // short one, so those totals compare thread length more than work: a real
    // delegate goal read as 581M brain against 177M hands while the new
    // tokens behind them were 5.2M and 4.65M. Shown only when the backend
    // reported which share was cached; an unknown split is never guessed.
    ...(usage.supervisorFreshTokens != null && usage.delegatedFreshTokens != null
      ? [`NEW TOKENS (excludes resent context): BRAIN ${usage.supervisorFreshTokens.toLocaleString()} · HANDS ${usage.delegatedFreshTokens.toLocaleString()}`]
      : []),
    // Executable work actually performed by each side. In Delegate the BRAIN
    // should be planning and judging, so a brain share near or above the HANDS
    // means the supervisor is doing the executor's job — the expensive way,
    // since each of its calls resends the whole thread.
    // The executor's count is read from the workers' own records for the final
    // summary; while a goal is still running only the brain's is known.
    ...(usage.handsOn && (usage.handsOn.supervisor || usage.handsOn.delegated)
      ? [Number.isSafeInteger(usage.handsOn.delegated)
        ? `HANDS-ON CALLS: BRAIN ${usage.handsOn.supervisor.toLocaleString()} · HANDS ${usage.handsOn.delegated.toLocaleString()}`
          + ` · ${Math.round(100 * usage.handsOn.supervisor / (usage.handsOn.supervisor + usage.handsOn.delegated))}% done by the brain`
        : `HANDS-ON CALLS: BRAIN ${usage.handsOn.supervisor.toLocaleString()}`]
      : []),
  ];
}
