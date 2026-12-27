import { spawn } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ToastCoordinator } from './core.js'

export const name = 'dsh-windows-toast'
export const inject = ['sessionTitle']

const SCRIPT_PATH = join(dirname(fileURLToPath(import.meta.url)), 'toast.ps1')
const SENDER_TIMEOUT_MS = 15000

function hiddenPowerShell() {
  const root = process.env.SystemRoot || process.env.windir || 'C:\\Windows'
  return join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
}

export function apply(ctx) {
  const log = (level, message) => {
    try {
      ctx.logger?.[level]?.(message)
    } catch {
      // Logging must never affect the session.
    }
  }

  if (process.platform !== 'win32') {
    log('info', 'dsh-windows-toast: inactive on this non-Windows host')
    return
  }

  let disposed = false
  const children = new Set()

  function notify(payload) {
    if (disposed) return
    let child
    try {
      child = spawn(hiddenPowerShell(), [
        '-NoLogo',
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy', 'Bypass',
        '-WindowStyle', 'Hidden',
        '-File', SCRIPT_PATH,
      ], {
        stdio: ['pipe', 'ignore', 'ignore'],
        windowsHide: true,
      })
    } catch (error) {
      log('warn', `dsh-windows-toast: could not start sender${error?.code ? ` (${error.code})` : ''}`)
      return
    }

    children.add(child)
    let settled = false
    const settle = () => {
      if (settled) return
      settled = true
      clearTimeout(timeout)
      children.delete(child)
    }
    const timeout = setTimeout(() => {
      log('warn', 'dsh-windows-toast: sender timed out; stopping helper')
      try { child.kill() } catch { /* helper may already be gone */ }
      settle()
    }, SENDER_TIMEOUT_MS)
    timeout.unref?.()

    child.on('error', error => {
      settle()
      if (!disposed) log('warn', `dsh-windows-toast: sender error${error?.code ? ` (${error.code})` : ''}`)
    })
    child.on('close', (code) => {
      settle()
      if (!disposed && code !== 0) log('warn', `dsh-windows-toast: sender exited with code ${String(code)}`)
    })
    child.stdin.on('error', error => {
      if (!disposed && error?.code !== 'EPIPE') {
        log('warn', `dsh-windows-toast: sender input error${error?.code ? ` (${error.code})` : ''}`)
      }
    })
    try {
      // Encoding is explicit; payload is data on stdin, never a shell command.
      child.stdin.end(JSON.stringify(payload), 'utf8')
    } catch (error) {
      log('warn', `dsh-windows-toast: could not pass payload${error?.code ? ` (${error.code})` : ''}`)
      try { child.kill() } catch { /* ignore */ }
      settle()
    }
  }

  const coordinator = new ToastCoordinator({
    notifier: notify,
    logger: { warn: message => log('warn', `dsh-windows-toast: ${message}`) },
    // SessionTitleService is a synchronous projection over the live Session.
    // Do not cache its value: automatic titles can change during a turn.
    conversationTitle: session => ctx.sessionTitle?.get?.(session)?.title,
    // GoalService activation is process-local (not in durable goal/change).
    // Read it opportunistically so a paused/disarmed goal does not suppress
    // the next ordinary human task. No new required dependency is added.
    readGoal: session => {
      try {
        const agent = ctx.get?.('agents')?.get?.(session.id)
        if (!agent || agent.session !== session) return undefined
        return ctx.get?.('goals')?.get?.(agent)
      } catch {
        return undefined
      }
    },
  })

  // Cordis scope owns ctx.on subscriptions. effect() owns timers and helpers.
  ctx.on('session/event', (session, event) => coordinator.handleEvent(session, event))
  ctx.on('session/disposed', session => coordinator.handleSessionDisposed(session))
  ctx.effect(() => () => {
    disposed = true
    coordinator.dispose()
    for (const child of children) {
      try { child.kill() } catch { /* ignore */ }
    }
    children.clear()
  })
  log('info', 'dsh-windows-toast: goal-aware toast observer ready')
}
