import { useEffect, useRef, useState, type ReactNode } from "react"

import { ExtensionStateContext, ExtensionStoreContext, type ExtensionStoreHandle } from "../extensionContexts"
import type { ExtensionStateContextType } from "../ExtensionStateContext"
import type { ExtensionStore } from "../extensionStateReducer"

/**
 * Provides both `ExtensionStateContext` and `ExtensionStoreContext` for unit
 * tests, updating subscribers whenever `value` changes across rerenders.
 */
export function TestExtensionStateProvider({
	value,
	children,
}: {
	value: Record<string, unknown>
	children: ReactNode
}) {
	const valueRef = useRef(value)
	const listenersRef = useRef(new Set<() => void>())
	const [handle] = useState<ExtensionStoreHandle>(() => ({
		subscribe: (listener) => {
			listenersRef.current.add(listener)
			return () => {
				listenersRef.current.delete(listener)
			}
		},
		getValue: () => valueRef.current as unknown as ExtensionStateContextType,
		getStore: () => ({ extensionState: valueRef.current }) as unknown as ExtensionStore,
	}))

	useEffect(() => {
		valueRef.current = value
		for (const listener of listenersRef.current) {
			listener()
		}
	}, [value])

	return (
		<ExtensionStoreContext.Provider value={handle}>
			<ExtensionStateContext.Provider value={value as unknown as ExtensionStateContextType}>
				{children}
			</ExtensionStateContext.Provider>
		</ExtensionStoreContext.Provider>
	)
}
