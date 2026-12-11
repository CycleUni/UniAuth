/**
 * Scheduled work: each job on its own, so one failure never skips the others. A failure is logged under a stable tag
 * (`[cron] job=<name> failed`) that a log alert can match; the message only, never a body or a stack with data.
 */
export async function runJobs(jobs: readonly (readonly [name: string, run: () => Promise<unknown>])[]): Promise<void> {
  for (const [name, run] of jobs) {
    try {
      await run();
    } catch (e) {
      console.error(`[cron] job=${name} failed`, e instanceof Error ? e.message : 'unknown');
    }
  }
}
