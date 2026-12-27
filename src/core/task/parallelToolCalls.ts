import { type ProviderSettings, resolveExecutionPolicy } from "@tumble-code/types"

/**
 * The `parallelToolCalls` value of a request's metadata, read from the task's own
 * profile (`ExecutionPolicy.parallelToolCalls`). Every handler that sends
 * `parallel_tool_calls` reads it from the metadata, so the task's requests
 * (TaskApiLoop) and its condense requests (TaskContextManager) both resolve it here.
 */
export function resolveParallelToolCalls(taskApiConfiguration: ProviderSettings | undefined): boolean {
	return resolveExecutionPolicy(taskApiConfiguration).parallelToolCalls
}
