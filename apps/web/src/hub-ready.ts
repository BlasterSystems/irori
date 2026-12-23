import { watch } from "vue";
import { live } from "./live";

/**
 * IR-373: while the hub is not ready, automatic store-backed loaders and
 * pollers must not call the API. `live.hubReady` is false while the first
 * `/readyz` is in flight and while degraded; older hubs without `/readyz`
 * (404) count as ready.
 */
export function isHubReady(): boolean {
  return live.hubReady.value;
}

/** Re-run an automatic loader when the hub becomes ready (degraded → ready). */
export function onHubReady(load: () => void | Promise<void>): void {
  watch(live.hubReady, (ready, was) => {
    if (ready && !was) void load();
  });
}
