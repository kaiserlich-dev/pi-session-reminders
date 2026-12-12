import type {
	ExtensionAPI,
	ExtensionContext,
	Theme,
} from "@earendil-works/pi-coding-agent";
import { Box, Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import {
	advanceAfterRun,
	formatDuration,
	parseSchedule,
	prepareForResume,
	type Reminder,
	usage,
} from "./schedule.js";

const ENTRY_TYPE = "session-reminders-state";
// A fired reminder: a custom message, so it reaches the model and renders as a reminder card.
const FIRED_TYPE = "session-reminder";
// The /reminders list: a custom entry, shown in the transcript but kept out of the model's context.
const LIST_TYPE = "session-reminders-list";
const MAX_TIMEOUT_MS = 2_147_000_000;
const RETRY_MS = 30_000;
const WIDGET_ROWS = 3;

type ReminderSnapshot = {
	version: 1;
	reminders: Reminder[];
};

type FiredDetails = {
	id: string;
	run: number;
	kind: Reminder["kind"];
	intervalMs?: number;
	endAt?: number;
	nextRunAt?: number;
	firedAt: number;
};

type ListData = { listedAt: number; reminders: Reminder[] };

function createId(existingIds: Set<string>): string {
	let candidate: string;
	do {
		candidate = Math.random().toString(36).slice(2, 8);
	} while (!candidate || existingIds.has(candidate));
	return candidate;
}

function latestSnapshot(ctx: ExtensionContext): Reminder[] {
	let reminders: Reminder[] = [];
	for (const entry of ctx.sessionManager.getEntries()) {
		if (entry.type !== "custom" || entry.customType !== ENTRY_TYPE) continue;
		const data = entry.data as ReminderSnapshot | undefined;
		if (data?.version === 1 && Array.isArray(data.reminders)) {
			reminders = data.reminders;
		}
	}
	return reminders;
}

/** Local clock time, with the date when it is not today: "14:32" or "13 Dec 09:00". */
export function clock(ms: number, nowMs = Date.now()): string {
	const at = new Date(ms);
	const time = at.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
	if (at.toDateString() === new Date(nowMs).toDateString()) return time;
	return `${at.toLocaleDateString([], { day: "numeric", month: "short" })} ${time}`;
}

/** Compact interval for cadences: 30s, 10m, 1h, 1.5h, 2d. */
export function shortDuration(ms: number): string {
	const units: [number, string][] = [[86_400_000, "d"], [3_600_000, "h"], [60_000, "m"], [1_000, "s"]];
	for (const [size, unit] of units) {
		if (ms >= size) return `${Number((ms / size).toFixed(1))}${unit}`;
	}
	return `${Math.round(ms / 1_000)}s`;
}

/** "once" / "every 30m" / "every 30m until 18:00" — how a reminder repeats. */
export function cadence(reminder: Pick<Reminder, "kind" | "intervalMs" | "endAt">, nowMs = Date.now()): string {
	if (reminder.kind === "once") return "once";
	const every = `every ${shortDuration(reminder.intervalMs ?? 60_000)}`;
	return reminder.endAt ? `${every} until ${clock(reminder.endAt, nowMs)}` : every;
}

/** Plain-text line used for the model-facing tool output and tests. */
function describeReminder(reminder: Reminder, nowMs: number): string {
	return `- ${reminder.id} · ${cadence(reminder, nowMs)} · next ${clock(reminder.nextRunAt, nowMs)} (in ${formatDuration(reminder.nextRunAt - nowMs)}) · runs ${reminder.runCount}\n  ${reminder.prompt}`;
}

/** One themed row per reminder: time left, prompt, cadence. */
function reminderRow(theme: Theme, reminder: Reminder, nowMs: number, live: boolean): string {
	const when = live
		? theme.fg("accent", formatDuration(reminder.nextRunAt - nowMs).padStart(7))
		: theme.fg("accent", clock(reminder.nextRunAt, nowMs).padStart(7));
	const meta = [reminder.id, cadence(reminder, nowMs), reminder.runCount ? `${reminder.runCount} run${reminder.runCount === 1 ? "" : "s"}` : ""]
		.filter(Boolean)
		.join(" · ");
	return `${when}  ${theme.fg("text", reminder.prompt)}  ${theme.fg("dim", meta)}`;
}

export default function sessionReminders(pi: ExtensionAPI) {
	let reminders: Reminder[] = [];
	let currentCtx: ExtensionContext | undefined;
	const timers = new Map<string, NodeJS.Timeout>();
	let uiTicker: NodeJS.Timeout | undefined;

	const active = () => reminders.filter((reminder) => reminder.active);

	function persist() {
		pi.appendEntry(ENTRY_TYPE, {
			version: 1,
			reminders,
		} satisfies ReminderSnapshot);
	}

	function updateUi(ctx = currentCtx) {
		if (!ctx?.hasUI) return;
		const list = active().sort((a, b) => a.nextRunAt - b.nextRunAt);
		if (list.length === 0) {
			ctx.ui.setStatus("session-reminders", undefined);
			ctx.ui.setWidget("session-reminders", undefined);
			return;
		}

		const theme = ctx.ui.theme;
		const nowMs = Date.now();
		ctx.ui.setStatus(
			"session-reminders",
			theme.fg("accent", "⏱ ") +
				theme.fg("muted", `${list.length} · next ${formatDuration(list[0].nextRunAt - nowMs)}`),
		);
		const rows = list.slice(0, WIDGET_ROWS).map((reminder) => reminderRow(theme, reminder, nowMs, true));
		if (list.length > WIDGET_ROWS) rows.push(theme.fg("dim", `         +${list.length - WIDGET_ROWS} more · /reminders`));
		ctx.ui.setWidget("session-reminders", [theme.fg("dim", "⏱ reminders"), ...rows]);
	}

	function clearTimers() {
		for (const timer of timers.values()) clearTimeout(timer);
		timers.clear();
		if (uiTicker) clearInterval(uiTicker);
		uiTicker = undefined;
	}

	function scheduleOne(reminder: Reminder) {
		const existing = timers.get(reminder.id);
		if (existing) clearTimeout(existing);
		const delay = Math.max(0, reminder.nextRunAt - Date.now());
		const timer = setTimeout(() => {
			timers.delete(reminder.id);
			if (reminder.nextRunAt > Date.now()) scheduleOne(reminder);
			else void fire(reminder.id);
		}, Math.min(delay, MAX_TIMEOUT_MS));
		timers.set(reminder.id, timer);
	}

	function scheduleAll() {
		clearTimers();
		for (const reminder of active()) scheduleOne(reminder);
		if (reminders.some((reminder) => reminder.active)) {
			uiTicker = setInterval(() => updateUi(), 1_000);
		}
		updateUi();
	}

	function retryLater(reminder: Reminder, firedAt: number) {
		reminder.nextRunAt = firedAt + RETRY_MS;
		if (reminder.endAt !== undefined && reminder.nextRunAt > reminder.endAt) {
			reminder.active = false;
		} else {
			scheduleOne(reminder);
		}
		persist();
		updateUi();
	}

	async function fire(reminderId: string) {
		const index = reminders.findIndex((reminder) => reminder.id === reminderId && reminder.active);
		if (index < 0) return;

		const reminder = reminders[index];
		const firedAt = Date.now();
		if (reminder.endAt !== undefined && reminder.nextRunAt > reminder.endAt) {
			reminder.active = false;
			persist();
			updateUi();
			return;
		}

		const next = advanceAfterRun(reminder, firedAt);
		const details: FiredDetails = {
			id: reminder.id,
			run: next.runCount,
			kind: reminder.kind,
			intervalMs: reminder.intervalMs,
			endAt: reminder.endAt,
			nextRunAt: next.active ? next.nextRunAt : undefined,
			firedAt,
		};
		try {
			// followUp waits until the agent is done with its current work; triggerTurn starts a turn when it is idle.
			await pi.sendMessage(
				{
					customType: FIRED_TYPE,
					display: true,
					content: `[session-reminder ${reminder.id}, run ${next.runCount}]\n${reminder.prompt}`,
					details,
				},
				{ deliverAs: "followUp", triggerTurn: true },
			);
		} catch {
			retryLater(reminder, firedAt);
			return;
		}

		reminders[index] = next;
		if (next.active) scheduleOne(next);
		persist();
		updateUi();
	}

	function createReminder(
		expression: string,
	): { reminder: Reminder; error?: never } | { reminder?: never; error: string } {
		const parsed = parseSchedule(expression);
		if (parsed.error !== undefined) return { error: parsed.error };
		const reminder: Reminder = {
			id: createId(new Set(reminders.map((item) => item.id))),
			...parsed.reminder,
		};
		reminders.push(reminder);
		persist();
		scheduleAll();
		return { reminder };
	}

	function cancelReminder(target: string): number {
		let count = 0;
		for (const reminder of reminders) {
			if (!reminder.active) continue;
			if (target !== "all" && reminder.id !== target) continue;
			reminder.active = false;
			const timer = timers.get(reminder.id);
			if (timer) clearTimeout(timer);
			timers.delete(reminder.id);
			count += 1;
		}
		if (count) persist();
		scheduleAll();
		return count;
	}

	function scheduledText(reminder: Reminder): string {
		return `Reminder ${reminder.id} scheduled: ${cadence(reminder)}, next ${clock(reminder.nextRunAt)} (in ${formatDuration(reminder.nextRunAt - Date.now())})`;
	}

	// ---------- rendering ----------

	pi.registerMessageRenderer<FiredDetails>(FIRED_TYPE, (message, { expanded, outputPad }, theme) => {
		const details = message.details;
		const prompt = typeof message.content === "string" ? message.content.replace(/^\[session-reminder [^\]]*\]\n/, "") : "";
		const head = [
			theme.fg("accent", theme.bold("⏱ Reminder")),
			details ? theme.fg("dim", `${details.id} · run ${details.run}${details.kind === "interval" ? ` · ${cadence(details)}` : ""}`) : "",
		].filter(Boolean).join("  ");
		let text = `${head}\n${theme.fg("customMessageText", prompt)}`;
		if (details?.nextRunAt) text += `\n${theme.fg("dim", `next ${clock(details.nextRunAt)}`)}`;
		else if (details?.kind === "interval") text += `\n${theme.fg("dim", "last run")}`;
		if (expanded && details) text += `\n${theme.fg("dim", `fired ${new Date(details.firedAt).toLocaleString()}`)}`;
		const box = new Box(outputPad, 1, (line) => theme.bg("customMessageBg", line));
		box.addChild(new Text(text, 0, 0));
		return box;
	});

	pi.registerEntryRenderer<ListData>(LIST_TYPE, (entry, _options, theme) => {
		const data = entry.data;
		const list = data?.reminders ?? [];
		const lines = [theme.fg("accent", theme.bold("⏱ Reminders")) + theme.fg("dim", `  ${list.length} active · as of ${clock(data?.listedAt ?? Date.now())}`)];
		for (const reminder of list) lines.push(reminderRow(theme, reminder, data?.listedAt ?? Date.now(), false));
		if (!list.length) lines.push(theme.fg("dim", "No active reminders"));
		const box = new Box(1, 1, (line) => theme.bg("customMessageBg", line));
		box.addChild(new Text(lines.join("\n"), 0, 0));
		return box;
	});

	// ---------- lifecycle ----------

	pi.on("session_start", async (_event, ctx) => {
		currentCtx = ctx;
		const nowMs = Date.now();
		reminders = latestSnapshot(ctx)
			.map((reminder) => prepareForResume(reminder, nowMs))
			.filter((reminder) => reminder.active);
		scheduleAll();
	});

	pi.on("session_shutdown", async () => {
		clearTimers();
		currentCtx = undefined;
	});

	// ---------- commands ----------

	pi.registerCommand("remind", {
		description: "Session reminder: +10m, every 30m, every 30m for 6h, or every 30m until 18:00",
		getArgumentCompletions: (prefix) => {
			if (prefix.includes(" ")) return null;
			const items = ["+10m", "+1h", "every 30m", "every 30m for 4h", "every 1h until 18:00"].map((value) => ({ value: `${value} `, label: value }));
			const matches = items.filter((item) => item.value.startsWith(prefix));
			return matches.length ? matches : null;
		},
		handler: async (args, ctx) => {
			currentCtx = ctx;
			const result = createReminder(args);
			if (result.error || !result.reminder) {
				ctx.ui.notify(result.error ?? usage(), "warning");
				return;
			}
			ctx.ui.notify(scheduledText(result.reminder), "info");
		},
	});

	pi.registerCommand("reminders", {
		description: "List active session reminders",
		handler: async (_args, ctx) => {
			currentCtx = ctx;
			const list = active().sort((a, b) => a.nextRunAt - b.nextRunAt);
			if (list.length === 0) {
				ctx.ui.notify("No active reminders", "info");
				return;
			}
			pi.appendEntry(LIST_TYPE, { listedAt: Date.now(), reminders: list } satisfies ListData);
		},
	});

	pi.registerCommand("remind-cancel", {
		description: "Cancel a reminder by id, or all reminders",
		getArgumentCompletions: (prefix) => {
			const items = [
				...active().map((reminder) => ({ value: reminder.id, label: reminder.id, description: reminder.prompt.slice(0, 60) })),
				{ value: "all", label: "all", description: "Cancel every reminder" },
			].filter((item) => item.value.startsWith(prefix.trim()));
			return items.length ? items : null;
		},
		handler: async (args, ctx) => {
			currentCtx = ctx;
			const target = args.trim();
			if (!target) {
				ctx.ui.notify("Usage: /remind-cancel <id|all>", "warning");
				return;
			}
			const count = cancelReminder(target);
			ctx.ui.notify(count ? `Cancelled ${count} reminder${count === 1 ? "" : "s"}` : `No active reminder matched ${target}`, count ? "info" : "warning");
		},
	});

	// ---------- tools ----------

	pi.registerTool({
		name: "session_reminder_create",
		label: "Create session reminder",
		description:
			"Create a one-shot or recurring reminder bound to this Pi session. Recurring reminders are infinite unless 'for' or 'until' is supplied.",
		parameters: Type.Object({
			schedule: Type.String({
				description:
					"Schedule plus prompt: '+10m Check CI', 'every 30m Check chats', 'every 30m for 4h Check chats', or 'every 30m until 18:00 Check chats'",
			}),
		}),
		promptSnippet: "Create session-bound one-shot or recurring reminders, optionally with an end time",
		promptGuidelines: [
			"Use session_reminder_create when the user asks for a reminder, timer, recurring scan, or scheduled follow-up.",
		],
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			currentCtx = ctx;
			const result = createReminder(params.schedule);
			if (result.error || !result.reminder) {
				return {
					content: [{ type: "text", text: result.error ?? usage() }],
					details: { ok: false, error: result.error ?? usage() },
					isError: true,
				};
			}
			return {
				content: [{ type: "text", text: `${scheduledText(result.reminder)}.` }],
				details: { ok: true, reminder: result.reminder },
			};
		},
		renderCall(args, theme) {
			return new Text(theme.fg("toolTitle", theme.bold("remind ")) + theme.fg("muted", args.schedule ?? ""), 0, 0);
		},
		renderResult(result, _options, theme) {
			const details = result.details as { ok: boolean; error?: string; reminder?: Reminder } | undefined;
			if (!details?.ok || !details.reminder) return new Text(theme.fg("error", details?.error ?? "Could not schedule"), 0, 0);
			const reminder = details.reminder;
			return new Text(
				theme.fg("success", "✓ ") +
					theme.fg("text", `${reminder.id} · ${cadence(reminder)}`) +
					theme.fg("dim", ` · next ${clock(reminder.nextRunAt)}`),
				0,
				0,
			);
		},
	});

	pi.registerTool({
		name: "session_reminder_list",
		label: "List session reminders",
		description: "List active reminders bound to this Pi session.",
		parameters: Type.Object({}),
		promptSnippet: "List active session-bound reminders",
		async execute(_toolCallId, _params, _signal, _onUpdate, ctx) {
			currentCtx = ctx;
			const list = active().sort((a, b) => a.nextRunAt - b.nextRunAt);
			const nowMs = Date.now();
			return {
				content: [
					{
						type: "text",
						text: list.length ? list.map((reminder) => describeReminder(reminder, nowMs)).join("\n") : "No active reminders",
					},
				],
				details: { reminders: list, listedAt: nowMs },
			};
		},
		renderCall(_args, theme) {
			return new Text(theme.fg("toolTitle", theme.bold("reminders")), 0, 0);
		},
		renderResult(result, { expanded }, theme, context) {
			const details = result.details as { reminders?: Reminder[]; listedAt?: number } | undefined;
			const list = details?.reminders ?? [];
			if (!list.length) return new Text(theme.fg("dim", "No active reminders"), 0, 0);
			const at = details?.listedAt ?? Date.now();
			const shown = expanded ? list : list.slice(0, WIDGET_ROWS);
			const lines = shown.map((reminder) => reminderRow(theme, reminder, at, false));
			if (!expanded && list.length > shown.length) {
				lines.push(theme.fg("dim", `+${list.length - shown.length} more (${context.keyHint("app.tools.expand", "to expand")})`));
			}
			return new Text(lines.join("\n"), 0, 0);
		},
	});

	pi.registerTool({
		name: "session_reminder_cancel",
		label: "Cancel session reminder",
		description: "Cancel a session reminder by id, or all active reminders.",
		parameters: Type.Object({
			id: Type.String({ description: "Reminder id, or 'all'" }),
		}),
		promptSnippet: "Cancel active session-bound reminders",
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			currentCtx = ctx;
			const count = cancelReminder(params.id.trim());
			return {
				content: [
					{
						type: "text",
						text: count ? `Cancelled ${count} reminder(s).` : `No active reminder matched ${params.id}.`,
					},
				],
				details: { cancelled: count, id: params.id },
			};
		},
		renderCall(args, theme) {
			return new Text(theme.fg("toolTitle", theme.bold("cancel reminder ")) + theme.fg("muted", args.id ?? ""), 0, 0);
		},
		renderResult(result, _options, theme) {
			const details = result.details as { cancelled?: number; id?: string } | undefined;
			return details?.cancelled
				? new Text(theme.fg("success", `✓ cancelled ${details.cancelled}`), 0, 0)
				: new Text(theme.fg("warning", `No active reminder matched ${details?.id ?? ""}`), 0, 0);
		},
	});
}
