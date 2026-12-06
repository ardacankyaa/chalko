/** Append a typed event to the task's event log, keeping the newest 200. */
export function event(state, type, detail) {
  state.events.push({ at: new Date().toISOString(), type, detail });
  state.events = state.events.slice(-200);
}
