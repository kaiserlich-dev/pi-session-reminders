import assert from "node:assert/strict";
import test from "node:test";
import sessionReminders from "../index.js";

test("registers tools and supports create, list, and cancel", async (t) => {
	const handlers = new Map<string, (...args: any[]) => unknown>();
	const tools = new Map<string, any>();
	const commands = new Map<string, any>();
	const entries: any[] = [];
	const renderers = new Map<string, any>();
	const sent: any[] = [];

	const pi = {
		on(name: string, handler: (...args: any[]) => unknown) {
			handlers.set(name, handler);
		},
		registerTool(tool: any) {
			tools.set(tool.name, tool);
		},
		registerCommand(name: string, command: any) {
			commands.set(name, command);
		},
		appendEntry(customType: string, data: unknown) {
			entries.push({ type: "custom", customType, data });
		},
		registerMessageRenderer(customType: string, renderer: any) {
			renderers.set(customType, renderer);
		},
		registerEntryRenderer(customType: string, renderer: any) {
			renderers.set(customType, renderer);
		},
		sendUserMessage() {},
		async sendMessage(message: any, options: any) {
			sent.push({ message, options });
		},
	};
	const ctx = {
		mode: "tui",
		hasUI: true,
		sessionManager: { getEntries: () => entries },
		ui: {
			theme: { fg: (_c: string, t: string) => t, bg: (_c: string, t: string) => t, bold: (t: string) => t },
			setStatus() {},
			setWidget() {},
			notify() {},
		},
	};

	sessionReminders(pi as never);
	t.after(() => handlers.get("session_shutdown")?.({}, ctx));   // stop the UI ticker even when an assertion fails
	assert.deepEqual([...tools.keys()].sort(), [
		"session_reminder_cancel",
		"session_reminder_create",
		"session_reminder_list",
	]);
	assert.deepEqual([...commands.keys()].sort(), [
		"remind",
		"remind-cancel",
		"reminders",
	]);

	await handlers.get("session_start")?.({}, ctx);
	const created = await tools
		.get("session_reminder_create")
		.execute(
			"create",
			{ schedule: "every 1h for 2h Check chats" },
			undefined,
			undefined,
			ctx,
		);
	assert.equal(created.details.ok, true);
	assert.equal(created.details.reminder.active, true);

	const listed = await tools
		.get("session_reminder_list")
		.execute("list", {}, undefined, undefined, ctx);
	assert.equal(listed.details.reminders.length, 1);
	assert.match(listed.content[0].text, /every 1h until/);
	assert.deepEqual([...renderers.keys()].sort(), ["session-reminder", "session-reminders-list"]);

	const cancelled = await tools
		.get("session_reminder_cancel")
		.execute("cancel", { id: "all" }, undefined, undefined, ctx);
	assert.equal(cancelled.details.cancelled, 1);

	const empty = await tools
		.get("session_reminder_list")
		.execute("list", {}, undefined, undefined, ctx);
	assert.equal(empty.content[0].text, "No active reminders");

	await handlers.get("session_shutdown")?.({}, ctx);
});

test("a due reminder is delivered as a follow-up custom message that starts a turn", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: Date.parse("2026-12-12T10:00:00Z") });
	const entries: any[] = [];
	const sent: any[] = [];
	const tools = new Map<string, any>();
	const handlers = new Map<string, (...args: any[]) => unknown>();
	const pi = {
		on: (name: string, handler: any) => handlers.set(name, handler),
		registerTool: (tool: any) => tools.set(tool.name, tool),
		registerCommand() {},
		registerMessageRenderer() {},
		registerEntryRenderer() {},
		appendEntry: (customType: string, data: unknown) => entries.push({ type: "custom", customType, data }),
		async sendMessage(message: any, options: any) {
			sent.push({ message, options });
		},
	};
	const ctx = { hasUI: false, sessionManager: { getEntries: () => entries }, ui: {} };
	sessionReminders(pi as never);
	await handlers.get("session_start")?.({}, ctx);
	await tools.get("session_reminder_create").execute("c", { schedule: "+10s Check CI" }, undefined, undefined, ctx);

	t.mock.timers.tick(10_000);
	await new Promise((resolve) => setImmediate(resolve));

	assert.equal(sent.length, 1);
	assert.equal(sent[0].message.customType, "session-reminder");
	assert.match(sent[0].message.content, /Check CI/);
	assert.deepEqual(sent[0].options, { deliverAs: "followUp", triggerTurn: true });
	assert.equal(sent[0].message.details.run, 1);
	const last = entries.filter((e) => e.customType === "session-reminders-state").at(-1);
	assert.equal(last.data.reminders[0].active, false);
	await handlers.get("session_shutdown")?.({}, ctx);
});
