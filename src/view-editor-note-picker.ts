import { TFile, prepareSimpleSearch, type App } from "obsidian";
import { createDetachedEl } from "./dom";

interface Choice { name: string; type: string; file: TFile }
interface Page {
	searchComponent: { inputEl: HTMLInputElement };
	chooser: { setSuggestions(items: { config: Choice; group: string }[]): void };
	renderViews?(): void;
	display?(): void;
	setTitle?(title: string): void;
	renderSuggestion(item: { config: Choice }, el: HTMLElement): void;
	onSelect(callback: (choice: Choice) => void): Page;
	onNext(callback: () => void): Page;
}
interface NativeMenu {
	show?(page: Page): void;
	setView(name: string, icon: string): void;
	toolbarItem: {
		setOpen(open: boolean): void;
		containerEl?: HTMLElement;
		button: { containerEl?: HTMLElement; buttonEl: HTMLElement };
		menu: { mobileTitleEl: HTMLElement; createRootPage?(): Page };
	};
}
interface Seed { controller: { viewMenu: NativeMenu; getViewConfig(): null }; unload(): void }
type Factory = (ctx: { app: App; containerEl: HTMLElement; sourcePath: string; linktext: string }, file: TFile, subpath: string) => Seed;

function noteChoices(files: TFile[]): Choice[] {
	const counts = new Map<string, number>();
	for (const file of files) counts.set(file.basename, (counts.get(file.basename) ?? 0) + 1);
	return files.map(file => ({
		file,
		type: "table",
		name: (counts.get(file.basename) ?? 0) > 1 ? `${file.basename} · ${file.parent?.path ?? "/"}` : file.basename,
	}));
}

/** Bases' view dropdown and chooser, with files as its data source. */
export function mountNotePicker(app: App, host: HTMLElement, matches: (file: TFile) => boolean, choose: (file: TFile) => void) {
	const factory = (app as App & { embedRegistry?: { embedByExtension?: { base?: Factory } } }).embedRegistry?.embedByExtension?.base;
	if (!factory) throw new Error("Enable Bases to choose a preview note.");
	const file: unknown = Object.create(TFile.prototype);
	if (!(file instanceof TFile)) throw new Error("Could not initialize the note picker.");
	file.path = file.name = "__custom_views_picker__.base";
	file.extension = "base";
	const detached = createDetachedEl(host.ownerDocument, "div");
	const seed = factory({ app, containerEl: detached, sourcePath: "", linktext: "" }, file, "");
	const menu = seed.controller.viewMenu;
	const toolbar = menu.toolbarItem;
	let refreshPage: (() => void) | undefined;
	// Disable the native view-configuration context menu for this file-only control.
	seed.controller.getViewConfig = () => null;

	const configure = (page: Page) => {
		page.setTitle?.("Preview note");
		let choices = noteChoices(app.vault.getMarkdownFiles().filter(matches));
		const display = () => {
			const search = prepareSimpleSearch(page.searchComponent.inputEl.value);
			page.chooser.setSuggestions(choices.filter(choice => search(choice.file.path)).map(config => ({ config, group: "views" })));
		};
		refreshPage = () => {
			choices = noteChoices(app.vault.getMarkdownFiles().filter(matches));
			display();
		};
		// Search and initial display use renderViews on older builds and display in 1.16.2.
		if (page.renderViews) page.renderViews = display;
		else page.display = display;
		page.onSelect(choice => {
			if (matches(choice.file)) choose(choice.file);
			toolbar.setOpen(false);
		}).onNext(() => {});
		const render = page.renderSuggestion.bind(page);
		page.renderSuggestion = (item, el) => {
			render(item, el);
			el.querySelector(".bases-toolbar-menu-item-icon")?.remove();
			el.querySelector(".bases-toolbar-menu-item-info-icon")?.remove();
		};
		return page;
	};

	// Newer Bases creates a fresh page on the toolbar menu for every opening.
	const root = toolbar.menu;
	if (root.createRootPage) {
		const create = root.createRootPage.bind(root);
		root.createRootPage = () => configure(create());
	} else if (menu.show) {
		const show = menu.show.bind(menu);
		menu.show = page => show(configure(page));
	} else {
		seed.unload();
		throw new Error("Preview note picker unavailable.");
	}
	menu.setView("Choose note", "file-text");
	root.mobileTitleEl.setText("Preview note");
	const control = toolbar.button.containerEl ?? toolbar.containerEl ?? toolbar.button.buttonEl;
	host.appendChild(control);
	return {
		setName: (name: string) => menu.setView(name, "file-text"),
		refresh: () => refreshPage?.(),
		dispose: () => {
			refreshPage = undefined;
			toolbar.setOpen(false);
			control.remove();
			seed.unload();
			detached.remove();
		},
	};
}
