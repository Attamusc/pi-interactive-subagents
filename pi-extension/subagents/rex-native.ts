import { readWrapperExitRecord, readWrapperStartRecord } from './completion.ts';
import { probeNativeEntry, readNativeCapture, type NativeCapturePaths } from './native-job.ts';

export function observeRexNativeExit(spec: {
  block: string; runId: string; start: string; exit: string; capture: NativeCapturePaths;
}, probe: (pid: number, signal: 0) => void = process.kill, capture = readNativeCapture) {
  const started = readWrapperStartRecord(spec.start, spec.runId, spec.block);
  if (!started.ok) return;
  try { probe(started.value.wrapperPid, 0); return; }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') return; }
  const entry = probeNativeEntry(spec.capture, spec.runId, probe);
  if (entry.state !== 'absent') return;
  const exited = readWrapperExitRecord(spec.exit, spec.runId);
  if (!exited.ok) return { entry };
  const output = capture(spec.capture, spec.runId);
  if (output.nativeExit !== exited.value.exit.shellStatus) throw new Error('Rex wrapper exit and native capture status disagree');
  return { entry, output };
}
