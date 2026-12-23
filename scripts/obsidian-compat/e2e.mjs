#!/usr/bin/env node
// Drives a real Obsidian (already running with --remote-debugging-port) against the test
// vault that run-obsidian.sh prepares, and checks the paths that internal API changes break.
// Usage: node scripts/obsidian-compat/e2e.mjs [cdp-url] [screenshot-dir]
import { mkdirSync } from "node:fs";
import { chromium } from "playwright-core";

const cdp = process.argv[2] ?? "http://127.0.0.1:9222";
const shots = process.argv[3] ?? "obsidian-e2e";
const PLUGIN = "custom-views";

async function connect() {
	for (let attempt = 0; attempt < 60; attempt++) {
		try {
			const browser = await chromium.connectOverCDP(cdp);
			for (let wait = 0; wait < 60; wait++) {
				for (const context of browser.contexts()) for (const page of context.pages()) {
					if (await page.evaluate(() => Boolean(globalThis.app?.workspace?.layoutReady)).catch(() => false)) return { browser, page };
				}
				await new Promise(r => setTimeout(r, 1000));
			}
			throw new Error("Obsidian started but no vault window finished loading.");
		} catch (error) {
			if (attempt === 59) throw error;
			await new Promise(r => setTimeout(r, 1000));
		}
	}
}

const { browser, page } = await connect();
console.log(`CDP pages: ${JSON.stringify(browser.contexts().flatMap(c => c.pages().map(p => p.url())))}`);
const consoleErrors = [];
page.on("console", msg => { if (msg.type() === "error") consoleErrors.push(msg.text()); });
page.on("pageerror", error => consoleErrors.push(String(error)));

// Obsidian 1.15 opens Settings, and the modals opened from it, in a window of its own.
await page.evaluate(() => {
	globalThis.cvAll = sel => [...new Set([document, activeDocument])].flatMap(d => [...d.querySelectorAll(sel)]);
	globalThis.cvOne = sel => globalThis.cvAll(sel)[0] ?? null;
});
const results = [];
async function step(name, fn) {
	try {
		await fn();
		results.push({ name, ok: true });
		console.log(`ok    ${name}`);
	} catch (error) {
		results.push({ name, ok: false, error: String(error?.message ?? error) });
		console.log(`FAIL  ${name}: ${error?.message ?? error}`);
		console.log(await page.evaluate(() => JSON.stringify({
			settingsTab: app.setting?.activeTab?.id ?? null,
			modals: cvAll(".modal-container").map(m => ({
				text: m.textContent.replace(/\s+/g, " ").slice(0, 600),
				classes: [...new Set([...m.querySelectorAll("[class]")].flatMap(el => [...el.classList]))].slice(0, 80),
			})),
			settingsContent: cvOne(".vertical-tab-content")?.textContent.replace(/\s+/g, " ").slice(0, 600) ?? null,
		}, null, 1)).catch(error => `(no DOM summary: ${error})`));
		mkdirSync(shots, { recursive: true });
		await page.screenshot({ path: `${shots}/${name.replace(/\W+/g, "-")}.png` }).catch(() => {});
	}
}
const until = async (what, fn, timeout = 10000) => {
	const start = Date.now();
	for (;;) {
		const value = await fn();
		if (value) return value;
		if (Date.now() - start > timeout) throw new Error(`Timed out waiting for ${what}`);
		await page.waitForTimeout(200);
	}
};
const readData = () => page.evaluate(async id => {
	const dir = app.plugins.manifests[id].dir;
	return JSON.parse(await app.vault.adapter.read(`${dir}/data.json`));
}, PLUGIN);
const closeModals = () => page.evaluate(() => {
	cvAll(".modal-container .modal-close-button").forEach(el => el.click());
	app.setting?.close?.();
});

console.log(`Obsidian ${await page.evaluate(() => globalThis.electron?.ipcRenderer?.sendSync?.("version") ?? navigator.userAgent)}`);

await step("Bases and Canvas core plugins enable", async () => {
	await page.evaluate(async () => {
		for (const id of ["bases", "canvas"]) {
			const plugin = app.internalPlugins.getPluginById(id);
			if (!plugin) throw new Error(`core plugin ${id} is missing`);
			if (!plugin.enabled) await plugin.enable(true);
		}
	});
});

await step("plugin loads", async () => {
	// A fresh vault with community plugins asks whether to trust its author.
	await until("the vault to settle", () => page.evaluate(() => {
		const trust = document.querySelector(".modal.mod-trust-folder");
		if (!trust) return true;
		[...trust.querySelectorAll("button")].find(b => !b.classList.contains("mod-cancel") && /trust/i.test(b.textContent))?.click();
		return false;
	}), 10000);
	await page.evaluate(async id => {
		await app.plugins.setEnable(true);
		await app.plugins.loadManifests();
		if (!app.plugins.manifests[id]) throw new Error(`${id} is not installed in the test vault`);
		await app.plugins.enablePluginAndSave(id);
	}, PLUGIN);
	await until("the plugin instance", () => page.evaluate(id => Boolean(app.plugins.plugins[id]?._loaded), PLUGIN));
});

await step("view renders for a matching note", async () => {
	await page.evaluate(async () => {
		await app.workspace.getLeaf(true).openFile(app.vault.getAbstractFileByPath("Movies/Arrival.md"), { state: { mode: "preview" } });
	});
	await until("the rendered template", () => page.evaluate(() =>
		document.querySelector(".workspace-leaf.mod-active .cv-e2e-title")?.textContent?.includes("Arrival")), 15000);
});

await step("view does not render for a note outside its rules", async () => {
	await page.evaluate(async () => {
		await app.workspace.getLeaf(true).openFile(app.vault.getAbstractFileByPath("Other.md"), { state: { mode: "preview" } });
	});
	await page.waitForTimeout(1500);
	const rendered = await page.evaluate(() => Boolean(document.querySelector(".workspace-leaf.mod-active .cv-e2e-title")));
	if (rendered) throw new Error("the view rendered for Other.md");
});

// #37: the Rules editor in the view's settings modal must persist edits.
await step("Rules edits in settings save to data.json", async () => {
	const before = await readData();
	await page.evaluate(id => {
		app.setting.open();
		app.setting.openTabById(id);
		app.setting.activeTab.openEditModal(app.plugins.plugins[id].settings.views[0]);
	}, PLUGIN);
	const select = ".modal-container .cv-native-filter-host .filter-group-header select";
	await until("the native Rules editor", () => page.evaluate(sel => Boolean(cvOne(sel)), select), 15000);
	const next = await page.evaluate(sel => {
		const el = cvOne(sel);
		const option = [...el.options].find(o => o.value !== el.value);
		el.value = option.value;
		el.dispatchEvent(new Event("change", { bubbles: true }));
		return option.value;
	}, select);
	await until("basesFilters in data.json", async () => {
		const data = await readData().catch(() => null);
		const filters = data?.views?.[0]?.basesFilters;
		return filters && typeof filters === "object" && next in filters;
	}, 5000);
	await closeModals();
	if (JSON.stringify(before) === JSON.stringify(await readData())) throw new Error("data.json did not change");
});

await step("view editor opens with its Rules control", async () => {
	if (process.platform === "darwin") {
		// The macOS actions menu is native and isn't visible to DOM queries.
		await page.evaluate(id => {
			app.setting.open();
			app.setting.openTabById(id);
			app.setting.activeTab.openEditModal(app.plugins.plugins[id].settings.views[0]);
		}, PLUGIN);
		await until("Open view editor in the settings dialog", () => page.evaluate(() => {
			const button = cvAll(".modal-container .cv-labeled-extra-button, .modal-container button")
				.find(el => el.textContent.trim() === "Open view editor");
			button?.click();
			return Boolean(button);
		}));
	} else {
		await page.evaluate(id => {
			app.setting.open();
			app.setting.openTabById(id);
			const rows = cvAll(".vertical-tab-content .setting-item [aria-label='View actions']");
			if (!rows.length) throw new Error("no view rows in settings");
			rows[0].click();
		}, PLUGIN);
		await until("the view actions menu", () => page.evaluate(() =>
			cvAll(".menu .menu-item-title").some(el => el.textContent === "Open view editor")));
		await page.evaluate(() => cvAll(".menu .menu-item-title").find(el => el.textContent === "Open view editor").click());
	}
	await until("the view editor's Rules control", () => page.evaluate(() =>
		Boolean(document.querySelector(".workspace-leaf.mod-active .cv-editor-filter")?.textContent?.includes("Rules"))), 15000);
});

// #45: the editor can open even when its native toolbar controls are broken.
await step("code buttons toggle editor panels", async () => {
	await page.evaluate(() => {
		const buttons = cvAll(".workspace-leaf.mod-active .cv-editor-code .cv-editor-toolbar [aria-pressed]");
		for (const label of ["HTML", "CSS", "JavaScript"]) {
			const button = buttons.find(el => el.textContent.trim() === label);
			if (!button) throw new Error(`missing ${label} button`);
			const section = cvAll(".workspace-leaf.mod-active .cv-editor-section")
				.find(el => el.querySelector(".cv-editor-section-heading")?.textContent.trim() === label);
			if (!section) throw new Error(`missing ${label} panel`);
			const hidden = section.hidden;
			button.click();
			if (section.hidden === hidden || button.getAttribute("aria-pressed") !== String(hidden)) {
				throw new Error(`${label} did not toggle`);
			}
			button.click();
			if (section.hidden !== hidden) throw new Error(`${label} did not restore`);
		}
	});
});

await step("preview picker searches matching notes by path and selects one", async () => {
	await page.evaluate(() => cvOne(".workspace-leaf.mod-active .cv-editor-note [role=button]").click());
	const names = () => page.evaluate(() => cvAll(".bases-views-page .bases-toolbar-menu-item-name").map(el => el.textContent));
	await until("only the matching note", async () => (await names()).join() === "Arrival");
	const search = value => page.evaluate(text => {
		const input = cvOne(".bases-views-page input");
		input.value = text;
		input.dispatchEvent(new Event("input", { bubbles: true }));
	}, value);
	await search("Other");
	await until("no matching notes", async () => !(await names()).length);
	await search("Movies/");
	await until("a match by folder", async () => (await names()).join() === "Arrival");
	await page.evaluate(() => cvOne(".bases-views-page .bases-toolbar-menu-item-name").click());
	await until("the selected preview note", () => page.evaluate(() =>
		cvOne(".workspace-leaf.mod-active .cv-editor-note")?.textContent.includes("Arrival")));
});

await step("view editor closes cleanly", async () => {
	await page.evaluate(() => {
		const [leaf] = app.workspace.getLeavesOfType("custom-views-editor");
		if (!leaf) throw new Error("no editor to close");
		leaf.detach();
	});
	await until("editor removal", () => page.evaluate(() => !cvOne(".cv-editor-layout")));
});

await step("no Custom Views errors in the console", async () => {
	const ours = consoleErrors.filter(text => /custom views|custom-views/i.test(text));
	if (ours.length) throw new Error(ours.slice(0, 5).join("\n"));
});

await browser.close().catch(() => {});
const failed = results.filter(r => !r.ok);
console.log(`\n${results.length - failed.length} of ${results.length} Obsidian checks passed.`);
process.exit(failed.length ? 1 : 0);
