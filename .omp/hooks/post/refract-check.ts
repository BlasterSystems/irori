// refract end-of-turn check: runs the project's test command after each agent run.
import type { HookAPI } from "@oh-my-pi/pi-coding-agent/extensibility/hooks";
const TEST_COMMAND = "pnpm test";
export default function (pi: HookAPI) {
	let running = false;
	let rerun = false;
	pi.on("agent_end", (_event, ctx) => {
		if (!ctx.hasUI) return;
		// omp times out extension handlers after 30s; a longer test run must not
		// hold the handler open, so run it in the background.
		if (running) {
			rerun = true;
			return;
		}
		running = true;
		void (async () => {
			do {
				rerun = false;
				try {
					const { code, killed } = await pi.exec("sh", ["-c", TEST_COMMAND], {
						cwd: ctx.cwd,
						timeout: 120_000,
					});
					if (killed) ctx.ui.notify(`refract: test command timed out: ${TEST_COMMAND}`, "warning");
					else if (code !== 0) ctx.ui.notify(`refract: test command failed: ${TEST_COMMAND}`, "warning");
				} catch {
					ctx.ui.notify(`refract: test command could not run: ${TEST_COMMAND}`, "warning");
				}
			} while (rerun);
			running = false;
		})();
	});
}
