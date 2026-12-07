/** Run one job now and print its message instead of sending it: npm run job -- morning-brief */
import { loadJobs, runJob } from "./jobs.ts";

const name = process.argv[2];
const job = (await loadJobs()).find((j) => j.name === name);
if (!job) {
  console.error(`No job "${name}". Jobs: ${(await loadJobs()).map((j) => j.name).join(", ")}`);
  process.exit(1);
}
await runJob(job, async (t) => console.log(t), { retryOnLimit: false });
