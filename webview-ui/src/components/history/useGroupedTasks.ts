import { useState, useMemo, useCallback } from "react"
import type { HistoryItem } from "@tumble-code/types"
import {
	bySection,
	listSection,
	type DisplayHistoryItem,
	type ListSection,
	type SubtaskTreeNode,
	type TaskGroup,
	type GroupedTasksResult,
} from "./types"

/**
 * Recursively builds a subtask tree node for the given task.
 * Pure function — exported for independent testing.
 *
 * @param task - The task to build a tree node for
 * @param childrenMap - Map of parentId → direct children
 * @param expandedIds - Set of task IDs whose children are currently expanded
 * @returns A SubtaskTreeNode with recursively built children sorted by ts (newest first)
 */
export function buildSubtree(
	task: HistoryItem,
	childrenMap: Map<string, HistoryItem[]>,
	expandedIds: Set<string>,
): SubtaskTreeNode {
	const directChildren = (childrenMap.get(task.id) || []).slice().sort((a, b) => b.ts - a.ts)

	return {
		item: task as DisplayHistoryItem,
		children: directChildren.map((child) => buildSubtree(child, childrenMap, expandedIds)),
		isExpanded: expandedIds.has(task.id),
	}
}

/**
 * Hook to transform a flat task list into grouped structure based on parent-child relationships.
 * In search mode, returns a flat list with isSubtask flag for each item.
 *
 * @param tasks - The list of tasks to group
 * @param searchQuery - Current search query (empty string means not searching)
 * @returns GroupedTasksResult with groups, flatTasks, toggleExpand, and isSearchMode
 */
export function useGroupedTasks(tasks: HistoryItem[], searchQuery: string): GroupedTasksResult {
	const [expandedIds, setExpandedIds] = useState<Set<string>>(new Set())

	const isSearchMode = searchQuery.trim().length > 0

	// Build a map of taskId -> HistoryItem for quick lookup
	const taskMap = useMemo(() => {
		const map = new Map<string, HistoryItem>()
		for (const task of tasks) {
			map.set(task.id, task)
		}
		return map
	}, [tasks])

	// Group tasks by parent-child relationship
	const groups = useMemo((): TaskGroup[] => {
		if (isSearchMode) {
			// In search mode, we don't group - return empty groups
			return []
		}

		// Build children map: parentId -> direct children[]. A task naming itself
		// as parent (corrupt or legacy data) would otherwise be its own child,
		// reachable from no root, and vanish from the list.
		const childrenMap = new Map<string, HistoryItem[]>()

		for (const task of tasks) {
			if (task.parentTaskId && task.parentTaskId !== task.id && taskMap.has(task.parentTaskId)) {
				const siblings = childrenMap.get(task.parentTaskId) || []
				siblings.push(task)
				childrenMap.set(task.parentTaskId, siblings)
			}
		}

		// Identify root tasks - tasks that either:
		// 1. Have no parentTaskId, or name themselves
		// 2. Have a parentTaskId that doesn't exist in our task list (orphans promoted to root)
		const rootTasks = tasks.filter(
			(task) => !task.parentTaskId || task.parentTaskId === task.id || !taskMap.has(task.parentTaskId),
		)

		// Build groups from root tasks with recursively nested subtask trees
		const taskGroups: TaskGroup[] = rootTasks.map((parent) => {
			const directChildren = (childrenMap.get(parent.id) || []).slice().sort((a, b) => b.ts - a.ts)

			return {
				parent: parent as DisplayHistoryItem,
				subtasks: directChildren.map((child) => buildSubtree(child, childrenMap, expandedIds)),
				isExpanded: expandedIds.has(parent.id),
			}
		})

		// Groups whose parent is in a section (pinned, then a working tree)
		// first, then by parent timestamp (newest first).
		taskGroups.sort((a, b) => bySection(a.parent, b.parent) || b.parent.ts - a.parent.ts)

		return taskGroups
	}, [tasks, taskMap, isSearchMode, expandedIds])

	// Flatten tasks for search mode with isSubtask flag
	const flatTasks = useMemo((): DisplayHistoryItem[] | null => {
		if (!isSearchMode) {
			return null
		}

		return tasks.map((task) => ({
			...task,
			isSubtask: !!task.parentTaskId && task.parentTaskId !== task.id && taskMap.has(task.parentTaskId),
		})) as DisplayHistoryItem[]
	}, [tasks, taskMap, isSearchMode])

	// Toggle expand/collapse for a group
	const toggleExpand = useCallback((taskId: string) => {
		setExpandedIds((prev) => {
			const newSet = new Set(prev)
			if (newSet.has(taskId)) {
				newSet.delete(taskId)
			} else {
				newSet.add(taskId)
			}
			return newSet
		})
	}, [])

	return {
		groups,
		flatTasks,
		toggleExpand,
		isSearchMode,
	}
}

/**
 * §2.9: a Virtuoso row — either a day header before the first group of a new
 * calendar day, or a task group (whose subtask tree is untouched).
 */
export type HistoryRow =
	| { type: "day-header"; key: string; label: string; day: string }
	| { type: "section-header"; key: string; label: string; section: ListSection }
	| { type: "group"; key: string; group: TaskGroup }

const dayKey = (ts: number): string => {
	const d = new Date(ts)
	return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`
}

/** Localized day label: Today / Yesterday / the full date. Pure, exported for tests. */
export function dayLabel(ts: number, t: (key: string) => string): string {
	const now = new Date()
	const today = new Date(now.getFullYear(), now.getMonth(), now.getDate())
	const diffDays = Math.round((today.getTime() - new Date(ts).setHours(0, 0, 0, 0)) / 86400000)
	if (diffDays === 0) {
		return t("history:today")
	}
	if (diffDays === 1) {
		return t("history:yesterday")
	}
	return new Date(ts).toLocaleDateString()
}

const SECTION_LABEL_KEYS: Record<ListSection, string> = {
	pinned: "history:section.pinned",
	active: "history:section.active",
}

/**
 * §2.9: interleave headers into the group list. The groups of a section
 * (pinned, then working trees, see `listSection`) come first and each section
 * gets one header; the
 * newest-first rest gets a day header where the next group starts a new
 * calendar day. The parent-child grouping is untouched.
 */
export function toDayRows(groups: TaskGroup[], t: (key: string) => string): HistoryRow[] {
	const rows: HistoryRow[] = []
	let lastHeader: string | undefined
	for (const group of groups) {
		const section = listSection(group.parent)
		if (section) {
			if (section !== lastHeader) {
				rows.push({
					type: "section-header",
					key: `section-${section}`,
					label: t(SECTION_LABEL_KEYS[section]),
					section,
				})
				lastHeader = section
			}
		} else {
			const day = dayKey(group.parent.ts)
			if (day !== lastHeader) {
				rows.push({ type: "day-header", key: `day-${day}`, label: dayLabel(group.parent.ts, t), day })
				lastHeader = day
			}
		}
		rows.push({ type: "group", key: group.parent.id, group })
	}
	return rows
}
