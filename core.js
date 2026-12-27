import { win32 as pathWin32 } from 'node:path'

export const TITLES = Object.freeze({
  success: 'DSH 任务完成',
  failure: 'DSH 任务失败',
  approval: 'DSH 等待你审批',
  cancelled: 'DSH 任务已取消',
  incomplete: 'DSH 任务未完成',
})

export const DEFAULT_APPROVAL_DELAY_MS = 2000
export const DEFAULT_SKIP_ORIGINS = Object.freeze(['subagent'])
export const MAX_TITLE_CHARS = 64
export const MAX_LABEL_CHARS = 32
export const MAX_CONVERSATION_CHARS = 64
export const MAX_SUMMARY_CHARS = 100
export const MAX_BODY_CHARS = 240

// Control, bidi-control, and invisible formatting characters: keep notification
// text single-purpose and prevent a model answer from reordering its display.
const UNSAFE_INVISIBLE = /[\u0000-\u001f\u007f-\u009f\u061c\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/gu

export function clipUnicode(value, maxChars) {
  const chars = Array.from(typeof value === 'string' ? value : '')
  if (chars.length <= maxChars) return chars.join('')
  if (maxChars <= 0) return ''
  if (maxChars === 1) return '…'
  return `${chars.slice(0, maxChars - 1).join('')}…`
}

export function cleanInline(value, maxChars = Number.POSITIVE_INFINITY) {
  if (typeof value !== 'string') return ''
  const cleaned = value
    .normalize('NFC')
    .replace(UNSAFE_INVISIBLE, ' ')
    .replace(/\s+/gu, ' ')
    .trim()
  return Number.isFinite(maxChars) ? clipUnicode(cleaned, maxChars) : cleaned
}

/** Human-facing project label, with a short session-id fallback. */
export function projectLabel(session) {
  const cwd = session?.header?.cwd
  if (typeof cwd === 'string' && cwd.trim() !== '') {
    const trimmed = cwd.trim().replace(/[\\/]+$/u, '')
    const base = pathWin32.basename(trimmed)
    const label = cleanInline(base || (/^[A-Za-z]:$/u.test(trimmed) ? `${trimmed}\\` : trimmed), MAX_LABEL_CHARS)
    if (label) return label
  }
  const rawId = String(session?.id ?? '')
  const id = cleanInline(rawId, 36).replace(/\s+/gu, '')
  return id ? `会话 ${clipUnicode(id, 28)}` : 'DSH 会话'
}

/** Reduce a final answer to one plain, bounded, single-line summary. */
export function summarizeAnswer(answer) {
  if (typeof answer !== 'string') return ''
  const lines = answer.replace(/\r\n?/gu, '\n').split('\n')
  let inCodeFence = false
  for (const original of lines) {
    let line = original.replace(UNSAFE_INVISIBLE, ' ').trim()
    if (/^(?:```|~~~)/u.test(line)) {
      inCodeFence = !inCodeFence
      continue
    }
    if (inCodeFence || !line || /^[-*_]{3,}$/u.test(line)) continue
    if (/^\|?[\s:|-]+\|?$/u.test(line) && /[-:]/u.test(line)) continue
    line = line
      .replace(/^#{1,6}\s+/u, '')
      .replace(/^>+\s*/u, '')
      .replace(/^(?:[-*+]|\d+[.)])\s+/u, '')
      .replace(/!\[([^\]]*)\]\([^)]*\)/gu, '$1')
      .replace(/\[([^\]]+)\]\([^)]*\)/gu, '$1')
      .replace(/[*_~`]+/gu, '')
    if (line.includes('|')) {
      line = line.replace(/\s*\|\s*/gu, ' · ').trim().replace(/^·\s*|\s*·$/gu, '')
    }
    const summary = cleanInline(line, MAX_SUMMARY_CHARS)
    if (summary && !/^[#>*_~`|\-\s]+$/u.test(summary)) return summary
  }
  return ''
}

/**
 * A step's assistant message is a final-answer candidate only when it is
 * uninterrupted, contains user-visible text, and requests no tool calls.
 * Reasoning blocks never count as an answer.
 */
export function readFinalText(message) {
  const blocks = message?.content
  if (!Array.isArray(blocks)) return null
  if (blocks.some(block => block?.type === 'tool-call')) return null
  const text = blocks
    .filter(block => block?.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('\n')
  return text.trim() ? text : null
}

export function composeToast(title, workspace, conversation, summary) {
  const safeTitle = cleanInline(title, MAX_TITLE_CHARS)
  const safeWorkspace = cleanInline(workspace, MAX_LABEL_CHARS)
  const safeConversation = cleanInline(conversation, MAX_CONVERSATION_CHARS)
  const safeSummary = cleanInline(summary, MAX_SUMMARY_CHARS)
  if (!safeTitle || !safeSummary) return null
  const lines = []
  if (safeWorkspace) lines.push(`项目工作区：${safeWorkspace}`)
  if (safeConversation) lines.push(`对话：${safeConversation}`)
  lines.push(`结果：${safeSummary}`)
  const body = clipUnicode(lines.join('\n'), MAX_BODY_CHARS)
  return { title: safeTitle, body }
}

function finiteTurn(turn) {
  return typeof turn === 'number' && Number.isFinite(turn)
}

function errorDetail(reason) {
  const code = String(reason?.error?.code ?? '').replace(/[^A-Za-z0-9_-]/gu, '').slice(0, 32)
  return code ? `任务执行失败（${code}）。` : '任务执行失败。'
}

const GOAL_PHASES = new Set(['active', 'paused', 'blocked', 'complete'])
const GOAL_OPERATIONS = new Set(['create', 'edit', 'pause', 'resume', 'complete', 'block'])

function readGoalSnapshot(data) {
  const goal = data?.goal
  if (!goal || typeof goal !== 'object' || typeof goal.id !== 'string' || !goal.id) return null
  if (!GOAL_PHASES.has(goal.phase)) return null
  return {
    id: goal.id,
    revision: Number.isFinite(goal.revision) ? goal.revision : null,
    phase: goal.phase,
    blockedReason: {
      code: cleanInline(String(goal.blockedReason?.code ?? ''), 40),
      message: cleanInline(String(goal.blockedReason?.message ?? '')),
    },
  }
}

/**
 * Pure in-memory event observer. Ordinary sessions notify at a completed
 * turn's end. For DSH goals, automatic continuation produces many completed
 * turns for one task, so notification moves to the goal's terminal state:
 * one notice per goal attempt (complete, blocked/paused, or a failed round).
 * Approval alarms are cancelled by the decision, turn end, or disposal.
 */
export class ToastCoordinator {
  constructor({ notifier, logger = null, conversationTitle = null, readGoal = null, approvalDelayMs = DEFAULT_APPROVAL_DELAY_MS, skipOrigins = DEFAULT_SKIP_ORIGINS } = {}) {
    if (typeof notifier !== 'function') throw new TypeError('ToastCoordinator needs a notifier function')
    this.notifier = notifier
    this.logger = logger
    this.conversationTitle = typeof conversationTitle === 'function' ? conversationTitle : null
    this.readGoal = typeof readGoal === 'function' ? readGoal : null
    this.approvalDelayMs = Number.isFinite(approvalDelayMs) ? Math.max(0, approvalDelayMs) : DEFAULT_APPROVAL_DELAY_MS
    this.skipOrigins = new Set(skipOrigins)
    this.states = new Map()
    this.disposed = false
  }

  _state(session) {
    let state = this.states.get(session)
    if (!state) {
      state = {
        session, label: projectLabel(session), turns: new Map(), approvals: new Map(),
        currentTurn: null, lastEndedTurn: -Infinity,
        // Goal state is reconstructed from the durable session log once per
        // session. goalEpoch advances on create/resume/clear; an attempt gets
        // at most one notification. A terminal change during a live turn is
        // held until that turn's final answer (or its failure) arrives.
        restored: false, goal: null, goalEpoch: 0, notifiedEpoch: -1,
        pendingGoal: null, goalAnswer: null,
      }
      this.states.set(session, state)
    }
    return state
  }

  _turn(state, turn) {
    let current = state.turns.get(turn)
    if (!current) {
      current = { finalText: null }
      state.turns.set(turn, current)
    }
    return current
  }

  _conversationTitle(state) {
    try {
      const title = this.conversationTitle ? this.conversationTitle(state.session) : null
      return cleanInline(typeof title === 'string' ? title : '', MAX_CONVERSATION_CHARS) || '未命名对话'
    } catch (error) {
      this._warn('conversation title unavailable', error)
      return '未命名对话'
    }
  }

  _notify(title, state, summary) {
    if (this.disposed) return false
    try {
      // Read the title at send time: provider-generated titles may be revised
      // while a turn is still running, and approval notices fire later.
      const payload = composeToast(title, state.label, this._conversationTitle(state), summary)
      if (!payload) return false
      const pending = this.notifier(payload)
      if (pending && typeof pending.catch === 'function') {
        pending.catch(error => this._warn('delivery promise rejected', error))
      }
      return true
    } catch (error) {
      this._warn('delivery failed', error)
      return false
    }
  }

  _warn(message, error) {
    try {
      this.logger?.warn?.(`toast: ${message}${error?.code ? ` (${error.code})` : ''}`)
    } catch {
      // A logger failure must never disturb the session event feed.
    }
  }

  _clearApproval(state, id) {
    const pending = state.approvals.get(id)
    if (!pending) return
    clearTimeout(pending.timer)
    state.approvals.delete(id)
  }

  _clearApprovals(state) {
    for (const pending of state.approvals.values()) clearTimeout(pending.timer)
    state.approvals.clear()
  }

  _askApproval(state, event) {
    if (event.id === undefined || event.id === null) return
    const id = String(event.id)
    if (state.approvals.has(id)) return
    const tool = cleanInline(String(event.toolName ?? ''), 40) || '工具调用'
    const pending = { timer: null, turn: state.currentTurn }
    pending.timer = setTimeout(() => {
      if (this.disposed || state.approvals.get(id) !== pending) return
      // One reminder per still-pending request. A later decision simply has
      // nothing left to cancel; a new request has a distinct id.
      state.approvals.delete(id)
      this._notify(TITLES.approval, state, `等待你审批「${tool}」。`)
    }, this.approvalDelayMs)
    pending.timer.unref?.()
    state.approvals.set(id, pending)
  }

  _emit(title, state, summary, silent) {
    return silent ? false : this._notify(title, state, summary)
  }

  _liveGoal(state) {
    if (!this.readGoal) return null
    try {
      const value = this.readGoal(state.session)
      if (!value || typeof value !== 'object' || typeof value.id !== 'string' || !GOAL_PHASES.has(value.phase)) return null
      return value
    } catch {
      // The live service is optional enrichment; durable events still work.
      return null
    }
  }

  _syncLiveActivation(state) {
    if (!state.goal) return
    const live = this._liveGoal(state)
    if (live && live.id === state.goal.id && (live.activation === 'armed' || live.activation === 'disarmed')) {
      state.goal.armed = live.activation === 'armed'
    }
  }

  _finishGoal(state, phase, finalText, silent) {
    const goal = state.goal
    let title = TITLES.incomplete
    let summary
    if (phase === 'complete') {
      title = TITLES.success
      summary = summarizeAnswer(finalText ?? state.goalAnswer ?? '') || '目标已完成。'
    } else if (phase === 'blocked') {
      const detail = cleanInline(goal?.blockedReason?.message ?? '', MAX_SUMMARY_CHARS - 7)
      summary = detail ? `目标已阻塞：${detail}` : '目标已阻塞，未完成。'
    } else {
      summary = '目标已暂停，尚未完成。'
    }
    this._emit(title, state, summary, silent)
    // Mark the attempt even if the notifier was detached/failed: retrying on
    // every later event would recreate the notification storm.
    state.notifiedEpoch = state.goalEpoch
  }

  _applyGoalChange(state, data, silent) {
    const operation = data.operation
    if (operation === 'clear') {
      state.goal = null
      state.goalEpoch += 1
      state.pendingGoal = null
      state.goalAnswer = null
      return
    }
    if (!GOAL_OPERATIONS.has(operation)) return
    const snapshot = readGoalSnapshot(data)
    if (!snapshot) return
    const previous = state.goal
    if (previous && previous.id === snapshot.id && previous.revision !== null && snapshot.revision !== null && snapshot.revision <= previous.revision) return

    // create/resume explicitly arm a new attempt. pause/block/complete disarm
    // it; edit preserves the current activation. Live activation sampled from
    // GoalService below is authoritative when available.
    const restarted = !previous || previous.id !== snapshot.id || operation === 'create' || operation === 'resume'
    let armed = false
    if (operation === 'create' || operation === 'resume') armed = true
    else if (operation === 'edit') armed = previous?.armed ?? false
    if (restarted) {
      state.goalEpoch += 1
      state.pendingGoal = null
      state.goalAnswer = null
    }
    state.goal = { ...snapshot, armed }
    if (!silent) this._syncLiveActivation(state)

    if (snapshot.phase === 'active') {
      state.pendingGoal = null
      return
    }
    if (state.notifiedEpoch === state.goalEpoch) {
      state.pendingGoal = null
      return
    }
    if (state.currentTurn !== null) {
      state.pendingGoal = { epoch: state.goalEpoch, phase: snapshot.phase }
      return
    }
    state.pendingGoal = null
    this._finishGoal(state, snapshot.phase, null, silent)
  }

  _restore(state, event) {
    if (state.restored) return
    state.restored = true
    if (typeof state.session.snapshotEvents !== 'function' || !finiteTurn(event.seq)) return
    let history
    try {
      history = state.session.snapshotEvents()
    } catch (error) {
      this._warn('history bootstrap unavailable', error)
      return
    }
    if (!Array.isArray(history)) return
    // Replay silently only up to (not including) the incoming live event.
    // This recovers the current goal and open turn after a plugin hot reload.
    for (const historic of history) {
      if (!historic || typeof historic !== 'object') continue
      if (typeof historic.seq === 'number' && historic.seq >= event.seq) break
      if (['goal/change', 'turn/start', 'assistant/message', 'turn/end'].includes(historic.type)) {
        this._handle(state, historic, true)
      }
    }
  }

  _handle(state, event, silent) {
    const type = event.type
    if (!['goal/change', 'turn/start', 'assistant/message', 'turn/end', 'approval/asked', 'approval/decided'].includes(type)) return
    // Durable events are a discriminated union: { type, seq, time, data }.
    const data = event.data
    if (!data || typeof data !== 'object') return
    if (type === 'goal/change') {
      this._applyGoalChange(state, data, silent)
      return
    }
    if (type === 'turn/start' || type === 'turn/end') this._syncLiveActivation(state)

    if (type === 'turn/start') {
      const { turn } = data
      if (!finiteTurn(turn) || turn <= state.lastEndedTurn || state.turns.has(turn)) return
      this._clearApprovals(state)
      state.currentTurn = turn
      state.pendingGoal = null
      state.turns.set(turn, { finalText: null })
      return
    }

    if (type === 'approval/asked') {
      this._askApproval(state, data)
      return
    }

    if (type === 'approval/decided') {
      if (data.id !== undefined && data.id !== null) this._clearApproval(state, String(data.id))
      return
    }

    if (type === 'assistant/message') {
      const { turn } = data
      if (!finiteTurn(turn) || turn <= state.lastEndedTurn) return
      if (data.interrupted === true) return
      // Every non-interrupted assistant step supersedes the previous answer
      // candidate. Intermediate/tool-call steps or reasoning-only steps
      // therefore clear an earlier textual progress update.
      this._turn(state, turn).finalText = readFinalText(data.message)
      return
    }

    // type === 'turn/end'
    const { turn, reason } = data
    if (!finiteTurn(turn) || turn <= state.lastEndedTurn) return
    state.lastEndedTurn = turn
    const completedTurn = state.turns.get(turn)
    state.turns.delete(turn)
    if (state.currentTurn === turn) state.currentTurn = null
    this._clearApprovals(state)

    const kind = reason?.kind
    if (kind === 'interrupted' || kind === 'forked') {
      state.pendingGoal = null
      return
    }
    const pendingGoal = state.pendingGoal?.epoch === state.goalEpoch ? state.pendingGoal : null
    const activeGoalArmed = state.goal?.phase === 'active' && state.goal.armed
    if (kind === 'completed') {
      state.pendingGoal = null
      if (pendingGoal) {
        this._finishGoal(state, pendingGoal.phase, completedTurn?.finalText ?? null, silent)
        return
      }
      if (activeGoalArmed) {
        // An armed DSH goal automatically starts another turn. This is one
        // intermediate round, not completion of the whole task.
        if (completedTurn?.finalText) state.goalAnswer = completedTurn.finalText
        return
      }
      if (!completedTurn?.finalText) return
      // A non-empty final answer gets a notification even when it is only a
      // code block, table dividers, or other prose-less formatting.
      const summary = summarizeAnswer(completedTurn.finalText) || '已返回最终回答。'
      this._emit(TITLES.success, state, summary, silent)
      // If the live goal was already disarmed, this ordinary answer is the
      // result of that attempt. A later pause/block cleanup must not send a
      // second, contradictory "not complete" notice for the same attempt.
      if (state.goal?.phase === 'active') state.notifiedEpoch = state.goalEpoch
      return
    }

    state.pendingGoal = null
    if (pendingGoal || activeGoalArmed) state.notifiedEpoch = state.goalEpoch
    if (activeGoalArmed && ['error', 'aborted', 'max-tokens'].includes(kind)) state.goal.armed = false
    if (kind === 'error') {
      this._emit(TITLES.failure, state, errorDetail(reason), silent)
    } else if (kind === 'aborted') {
      this._emit(TITLES.cancelled, state, '任务已取消。', silent)
    } else if (kind === 'max-tokens') {
      this._emit(TITLES.incomplete, state, '输出达到上限，任务未完成。', silent)
    } else if (kind === 'blocked') {
      this._emit(TITLES.incomplete, state, '任务被阻塞，未完成。', silent)
    } else {
      this._emit(TITLES.incomplete, state, '任务已结束，但没有正常完成。', silent)
    }
  }

  handleEvent(session, event) {
    if (this.disposed || !session || !event || typeof event !== 'object') return
    try {
      if (this.skipOrigins.has(session.header?.origin)) return
      const state = this._state(session)
      this._restore(state, event)
      this._handle(state, event, false)
    } catch (error) {
      // This is an observer. A classify/format/log bug must not escape into the
      // host's committed session feed.
      this._warn('event observer failed', error)
    }
  }

  handleSessionDisposed(session) {
    const state = this.states.get(session)
    if (!state) return
    this._clearApprovals(state)
    state.turns.clear()
    this.states.delete(session)
  }

  dispose() {
    if (this.disposed) return
    this.disposed = true
    for (const state of this.states.values()) this._clearApprovals(state)
    this.states.clear()
  }
}
