/**
 * Framework session event vocabulary.
 *
 * Copied from the harness generated set `KNOWN_SESSION_EVENT_TYPES`
 * (`packages/core/session/src/known-event-types.ts` on master, read 2026-12-04).
 * `validateStoredEvents` refuses a log that contains any other type unless the
 * envelope is `ignorable: true`. Discussion #14798 counted 67 names on that
 * reporter's build; this is the set this tree checks against.
 * https://github.com/deepseek-ai/deepseek-harness/discussions/14798
 */
export const FRAMEWORK_EVENT_TYPES = new Set([
  'action-cards/decision',
  'agent-preset/selected',
  'agent/inbox/spliced',
  'approval/asked',
  'approval/decided',
  'approval/policy',
  'assistant/attempt',
  'assistant/message',
  'command/done',
  'command/run',
  'compaction/end',
  'compaction/prune',
  'compaction/start',
  'compaction/summary',
  'deliverables/presented',
  'developer/message',
  'feedback/message-delete',
  'feedback/message-put',
  'feedback/record',
  'goal/change',
  'hook/invoked',
  'hook/result',
  'image/offload',
  'job/registered',
  'job/settled',
  'llm/retry',
  'llm/retry-started',
  'model/selection',
  'permission/preset',
  'plan/mode',
  'request/context',
  'request/header',
  'sandbox/mode',
  'schedule/change',
  'session-log-deepseek/delivery-accepted',
  'session/end-seed',
  'session/title',
  'session/title-llm-request',
  'step/end',
  'step/start',
  'subagent/catalog',
  'subagent/descriptor',
  'subagent/model-selection-policy',
  'system/message',
  'team/member',
  'team/message/delivered',
  'team/message/queued',
  'team/mode',
  'team/task',
  'todo/write',
  'tool-workflow/agent-end',
  'tool-workflow/agent-start',
  'tool-workflow/run-end',
  'tool-workflow/run-start',
  'tool/call',
  'tool/ptc-dispatch',
  'tool/ptc-dispatch-start',
  'tool/result',
  'turn/end',
  'turn/start',
  'user/message',
  'web/deepseek-search-llm-request',
  'working-directory/change',
  'workspace-root/change',
  'workspace/changes',
])

export function isFrameworkEventType(type) {
  return typeof type === 'string' && FRAMEWORK_EVENT_TYPES.has(type)
}
