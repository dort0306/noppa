import type { PlaybackEngine } from '../../packages/core/controller.ts'

/**
 * Test-only, sanitized fact tap. main.ts enables it only when NOPPA_OBSERVE=1
 * so real CLI acceptance can measure media-clock samples without touching
 * stdout JSON or exposing a command channel. Facts are written to stderr with
 * integer milliseconds and a wall-clock timestamp for ordering.
 */
export function observeEngine(
  engine: PlaybackEngine,
  engineName: 'mpv' | 'native',
): PlaybackEngine {
  // Diagnostic output must never break playback if stderr is closed.
  const write = (value: Record<string, unknown>) => {
    try {
      process.stderr.write('noppa-observe ' + JSON.stringify(value) + '\n')
    } catch {
      // Test observation is best-effort and not part of the playback contract.
    }
  }
  const observed: PlaybackEngine = {
    open(request, onEvent) {
      write({
        event: 'open',
        engine: engineName,
        resumeMs: request.resumeMs,
        at: Date.now(),
      })
      return engine.open(request, (event) => {
        write({
          event: 'fact',
          engine: engineName,
          kind: event.kind,
          seq: event.seq,
          ms: event.ms,
          at: Date.now(),
        })
        onEvent(event)
      })
    },
    seek: ms => engine.seek(ms),
    stop: () => engine.stop(),
    dispose: () => engine.dispose(),
  }
  if (engine.check) observed.check = () => engine.check!()
  return observed
}
