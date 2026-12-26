// A small page for the tests: elements with the helpers Obsidian adds to them (createEl, setText,
// toggleClass…), events, focus and simple selectors. It is as strict as a browser where that has
// caught mistakes: a <select> only takes a value it has an option for, a disabled button is not
// clicked, and a listener that throws fails the test. No layout: nothing has a size or a place.
//
// Need something that is missing here? Add it the way a browser does it, not the way the code
// under test happens to use it.

type Listener = (event: FakeEvent) => unknown;

export class FakeEvent {
	defaultPrevented = false;
	propagationStopped = false;
	target: FakeElement | null = null;
	key = "";
	isComposing = false;
	button = 0;
	altKey = false;
	constructor(
		readonly type: string,
		init: Partial<Pick<FakeEvent, "key" | "isComposing" | "button" | "altKey">> = {},
	) {
		Object.assign(this, init);
	}
	preventDefault(): void {
		this.defaultPrevented = true;
	}
	stopPropagation(): void {
		this.propagationStopped = true;
	}
}

export class FakeNode {
	static readonly DOCUMENT_POSITION_FOLLOWING = 4;
	parentElement: FakeElement | null = null;

	get parentNode(): FakeElement | null {
		return this.parentElement;
	}

	get ownerDocument(): FakeDocument {
		return fakeDocument;
	}

	get isConnected(): boolean {
		for (let n: FakeNode | null = this; n; n = n.parentElement) if (n === fakeDocument.body) return true;
		return false;
	}

	get textContent(): string {
		return "";
	}

	remove(): void {
		if (!this.parentElement) return;
		const siblings = this.parentElement.childNodes;
		siblings.splice(siblings.indexOf(this), 1);
		this.parentElement = null;
	}

	detach(): void {
		this.remove();
	}

	replaceWith(...nodes: (FakeNode | string)[]): void {
		const parent = this.parentElement;
		if (!parent) return;
		const next = parent.childNodes[parent.childNodes.indexOf(this) + 1] ?? null;
		this.remove();
		for (const node of flat(nodes)) parent.insertBefore(node, next);
	}
}

export class FakeText extends FakeNode {
	constructor(public data: string) {
		super();
	}
	override get textContent(): string {
		return this.data;
	}
}

export interface ElOptions {
	cls?: string | string[];
	text?: string | FakeFragment;
	attr?: Record<string, string | number | boolean | null>;
	title?: string;
	type?: string;
	value?: string;
	placeholder?: string;
	href?: string;
	parent?: FakeElement;
	prepend?: boolean;
}

function flat(nodes: (FakeNode | string)[]): FakeNode[] {
	return nodes.flatMap((n) => (typeof n === "string" ? (n === "" ? [] : [new FakeText(n)]) : n instanceof FakeFragment ? [...n.childNodes] : [n]));
}

/** What a <select>, a checkbox and so on hold; plain properties in a browser, too. */
export class FakeElement extends FakeNode {
	childNodes: FakeNode[] = [];
	readonly attributes = new Map<string, string>();
	private classes = new Set<string>();
	private listeners = new Map<string, Set<{ fn: Listener; once: boolean }>>();
	readonly dataset: Record<string, string> = new Proxy({}, { get: (_t, key) => this.attributes.get(`data-${String(key).replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`) }) as Record<string, string>;
	readonly style: Record<string, string> = {};
	private ownValue = "";
	checked = false;
	disabled = false;
	open = false;
	tabIndex = -1;
	scrollTop = 0;
	scrollHeight = 0;
	files: unknown[] | null = null;
	/** How often it was scrolled into view. */
	scrolledTo = 0;

	constructor(readonly tagName: string) {
		super();
		if (/^(?:BUTTON|INPUT|SELECT|TEXTAREA|A|SUMMARY)$/.test(tagName)) this.tabIndex = 0;
	}

	// ------------------------------------------------------------------ tree

	get children(): FakeElement[] {
		return this.childNodes.filter((n): n is FakeElement => n instanceof FakeElement);
	}
	get firstChild(): FakeNode | null {
		return this.childNodes[0] ?? null;
	}
	get nextElementSibling(): FakeElement | null {
		const siblings = this.parentElement?.children ?? [];
		return siblings[siblings.indexOf(this) + 1] ?? null;
	}
	override get textContent(): string {
		return this.childNodes.map((n) => n.textContent).join("");
	}
	override set textContent(text: string) {
		this.setText(text);
	}
	get innerText(): string {
		return this.textContent;
	}

	insertBefore<T extends FakeNode>(node: T, before: FakeNode | null): T {
		if (before && before.parentElement !== this) throw new Error("insertBefore: the node is not a child of this element");
		if (node instanceof FakeElement && node.contains(this)) throw new Error("insertBefore: an element cannot go into itself");
		node.remove();
		this.childNodes.splice(before ? this.childNodes.indexOf(before) : this.childNodes.length, 0, node);
		node.parentElement = this;
		return node;
	}
	appendChild<T extends FakeNode>(node: T): T {
		if (node instanceof FakeFragment) {
			this.append(node);
			return node;
		}
		return this.insertBefore(node, null);
	}
	append(...nodes: (FakeNode | string)[]): void {
		for (const node of flat(nodes)) this.insertBefore(node, null);
	}
	prepend(...nodes: (FakeNode | string)[]): void {
		const first = this.firstChild;
		for (const node of flat(nodes)) this.insertBefore(node, first);
	}
	contains(node: FakeNode | null | undefined): boolean {
		for (let n: FakeNode | null = node ?? null; n; n = n.parentElement) if (n === this) return true;
		return false;
	}
	compareDocumentPosition(other: FakeNode): number {
		if (other === this) return 0;
		const all = [...fakeDocument.documentElement.walk()];
		return (all.indexOf(other) > all.indexOf(this) ? 4 : 2) | (this.contains(other) ? 16 : 0);
	}
	*walk(): Generator<FakeNode> {
		yield this;
		for (const child of this.childNodes) {
			if (child instanceof FakeElement) yield* child.walk();
			else yield child;
		}
	}

	// ------------------------------------------------------ Obsidian's helpers

	createEl(tag: string, options?: ElOptions | string, callback?: (el: FakeElement) => void): FakeElement {
		const el = makeEl(tag, options);
		if (typeof options === "object" && options.prepend) this.prepend(el);
		else this.appendChild(el);
		callback?.(el);
		return el;
	}
	createDiv(options?: ElOptions | string, callback?: (el: FakeElement) => void): FakeElement {
		return this.createEl("div", options, callback);
	}
	createSpan(options?: ElOptions | string, callback?: (el: FakeElement) => void): FakeElement {
		return this.createEl("span", options, callback);
	}
	empty(): void {
		for (const child of [...this.childNodes]) child.remove();
	}
	setText(text: string | FakeFragment): void {
		this.empty();
		this.append(text);
	}
	appendText(text: string): void {
		this.append(text);
	}
	addClass(...names: string[]): void {
		for (const name of names) {
			if (!name || /\s/.test(name)) throw new Error(`addClass: "${name}" is not one class name`);
			this.classes.add(name);
		}
	}
	addClasses(names: string[]): void {
		this.addClass(...names);
	}
	removeClass(...names: string[]): void {
		for (const name of names) this.classes.delete(name);
	}
	toggleClass(names: string | string[], on: boolean): void {
		for (const name of [names].flat()) {
			if (on) this.addClass(name);
			else this.removeClass(name);
		}
	}
	hasClass(name: string): boolean {
		return this.classes.has(name);
	}
	get className(): string {
		return [...this.classes].join(" ");
	}
	set className(names: string) {
		this.classes = new Set(names.split(/\s+/).filter(Boolean));
	}
	get classList(): { add(...n: string[]): void; remove(...n: string[]): void; contains(n: string): boolean } {
		return { add: (...n) => this.addClass(...n), remove: (...n) => this.removeClass(...n), contains: (n) => this.hasClass(n) };
	}
	hide(): void {
		this.style.display = "none";
	}
	show(): void {
		this.style.display = "";
	}

	// ------------------------------------------------------------- attributes

	setAttribute(name: string, value: string | number | boolean): void {
		this.attributes.set(name, String(value));
		if (name === "class") this.className = String(value);
		if (name === "value") this.value = String(value);
		if (name === "tabindex") this.tabIndex = Number(value);
	}
	setAttr(name: string, value: string | number | boolean | null): void {
		if (value === null) this.removeAttribute(name);
		else this.setAttribute(name, value);
	}
	getAttribute(name: string): string | null {
		return name === "class" ? this.className : (this.attributes.get(name) ?? null);
	}
	getAttr(name: string): string | null {
		return this.getAttribute(name);
	}
	hasAttribute(name: string): boolean {
		return name === "disabled" ? this.disabled : this.attributes.has(name);
	}
	removeAttribute(name: string): void {
		this.attributes.delete(name);
	}
	toggleAttribute(name: string, on: boolean): void {
		if (on) this.setAttribute(name, "");
		else this.removeAttribute(name);
	}

	/** The options of a <select>, in order. */
	get options(): FakeElement[] {
		return [...this.walk()].filter((n): n is FakeElement => n instanceof FakeElement && n.tagName === "OPTION");
	}
	get value(): string {
		if (this.tagName === "SELECT") {
			const options = this.options.map((o) => o.value);
			// As in a browser: the first option until one is chosen, and "" after a value it does not have.
			return this.chosen === undefined ? (options[0] ?? "") : options.includes(this.chosen) ? this.chosen : "";
		}
		if (this.tagName === "OPTION" && !this.attributes.has("value")) return this.textContent;
		return this.ownValue;
	}
	set value(value: string | number) {
		if (this.tagName === "SELECT") this.chosen = this.options.some((o) => o.value === String(value)) ? String(value) : "";
		// A number stays one for <progress>, and becomes text everywhere else.
		else this.ownValue = (this.tagName === "PROGRESS" ? value : String(value)) as string;
		if (this.tagName === "OPTION") this.attributes.set("value", String(value));
	}
	private chosen: string | undefined;

	// ----------------------------------------------------------------- events

	addEventListener(type: string, fn: Listener, options?: { once?: boolean } | boolean): void {
		const set = this.listeners.get(type) ?? new Set();
		set.add({ fn, once: typeof options === "object" && !!options.once });
		this.listeners.set(type, set);
	}
	removeEventListener(type: string, fn: Listener): void {
		for (const l of this.listeners.get(type) ?? []) if (l.fn === fn) this.listeners.get(type)?.delete(l);
	}
	/** How many listeners wait for an event: to see that nothing is left behind. */
	listenerCount(type: string): number {
		return this.listeners.get(type)?.size ?? 0;
	}
	dispatchEvent(event: FakeEvent): boolean {
		event.target ??= this;
		for (const l of [...(this.listeners.get(event.type) ?? [])]) {
			if (l.once) this.listeners.get(event.type)?.delete(l);
			l.fn(event);
		}
		if (!event.propagationStopped) this.parentElement?.dispatchEvent(event);
		return !event.defaultPrevented;
	}
	click(): void {
		if (this.disabled) return;
		const type = this.attributes.get("type");
		if (this.tagName === "INPUT" && (type === "checkbox" || type === "radio")) {
			this.checked = type === "radio" || !this.checked;
			this.dispatchEvent(new FakeEvent("click"));
			this.dispatchEvent(new FakeEvent("change"));
			return;
		}
		this.dispatchEvent(new FakeEvent("click"));
	}
	focus(): void {
		if (this.disabled || !this.isConnected) return;
		fakeDocument.activeElement = this;
		this.dispatchEvent(new FakeEvent("focusin"));
	}
	blur(): void {
		if (fakeDocument.activeElement === this) fakeDocument.activeElement = fakeDocument.body;
	}
	select(): void {
		this.focus();
	}
	scrollIntoView(): void {
		this.scrolledTo++;
	}
	getBoundingClientRect(): { left: number; top: number; right: number; bottom: number; width: number; height: number } {
		return { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 };
	}

	// -------------------------------------------------------------- selectors

	matches(selector: string): boolean {
		return selector.split(",").some((s) => matchesOne(this, s.trim()));
	}
	closest(selector: string): FakeElement | null {
		for (let el: FakeElement | null = this; el; el = el.parentElement) if (el.matches(selector)) return el;
		return null;
	}
	querySelectorAll(selector: string): FakeElement[] {
		return [...this.walk()].filter((n): n is FakeElement => n instanceof FakeElement && n !== this && n.matches(selector));
	}
	querySelector(selector: string): FakeElement | null {
		return this.querySelectorAll(selector)[0] ?? null;
	}
}

// A few properties that are attributes in the page as well.
for (const name of ["id", "type", "placeholder", "title", "href", "src", "min", "max", "preload"]) {
	Object.defineProperty(FakeElement.prototype, name, {
		get(this: FakeElement) {
			return this.attributes.get(name) ?? "";
		},
		set(this: FakeElement, value: string) {
			this.setAttribute(name, String(value));
		},
	});
}

export interface FakeElement {
	id: string;
	type: string;
	placeholder: string;
	title: string;
	href: string;
	src: string;
	min: string;
	max: string;
	preload: string;
}

/** An <audio> that plays at once; a test sets `duration`, or `refuses` to have it fail. */
export class FakeAudio extends FakeElement {
	duration = 3600;
	readyState = 4;
	currentTime = 0;
	paused = true;
	refuses = "";
	get currentSrc(): string {
		return this.src;
	}
	/** A browser reads the header of a file as soon as it is given one. */
	setAttribute(name: string, value: string | number | boolean): void {
		super.setAttribute(name, value);
		if (name === "src") this.load();
	}
	play(): Promise<void> {
		if (this.refuses) return Promise.reject(new Error(this.refuses));
		this.paused = false;
		return Promise.resolve();
	}
	pause(): void {
		this.paused = true;
	}
	/** As when a browser has read the file's header. */
	load(): void {
		if (this.src) queueMicrotask(() => this.dispatchEvent(new FakeEvent("loadedmetadata")));
	}
}

export class FakeFragment extends FakeElement {
	constructor() {
		super("#fragment");
	}
}

/** One selector without a comma: `tag.class#id[attr="value"]`, joined by spaces or `>`. */
function matchesOne(el: FakeElement, selector: string): boolean {
	const parts = selector.replace(/\s*>\s*/g, " > ").split(/\s+(?![^[]*\])/);
	const last = parts.pop() ?? "";
	if (!matchesSimple(el, last)) return false;
	if (parts.length === 0) return true;
	if (parts[parts.length - 1] === ">") {
		parts.pop();
		return el.parentElement !== null && matchesOne(el.parentElement, parts.join(" "));
	}
	for (let up = el.parentElement; up; up = up.parentElement) if (matchesOne(up, parts.join(" "))) return true;
	return false;
}

function matchesSimple(el: FakeElement, simple: string): boolean {
	const tokens = simple.match(/^[a-z][a-z0-9-]*|\*|\.[\w-]+|#[\w-]+|\[[^\]]+\]/gi) ?? [];
	if (tokens.join("") !== simple) throw new Error(`fake-dom does not know the selector "${simple}"`);
	return tokens.every((token) => {
		if (token === "*") return true;
		if (token.startsWith(".")) return el.hasClass(token.slice(1));
		if (token.startsWith("#")) return el.id === token.slice(1);
		if (token.startsWith("[")) {
			const [, name = "", value] = /^\[([\w-]+)(?:=["']?(.*?)["']?)?\]$/.exec(token) ?? [];
			return value === undefined ? el.hasAttribute(name) : el.getAttribute(name) === value;
		}
		return el.tagName === token.toUpperCase();
	});
}

export function makeEl(tag: string, options?: ElOptions | string): FakeElement {
	const el = tag === "audio" ? new FakeAudio("AUDIO") : new FakeElement(tag.toUpperCase());
	const o = typeof options === "string" ? { cls: options } : (options ?? {});
	for (const name of [o.cls ?? []].flat().flatMap((c) => c.split(/\s+/)).filter(Boolean)) el.addClass(name);
	if (o.text !== undefined) el.setText(o.text);
	if (o.type) el.type = o.type;
	if (o.placeholder) el.placeholder = o.placeholder;
	if (o.href) el.href = o.href;
	if (o.title) el.title = o.title;
	if (o.value !== undefined) el.value = o.value;
	for (const [name, value] of Object.entries(o.attr ?? {})) if (value !== null && value !== undefined && value !== false) el.setAttribute(name, value);
	o.parent?.appendChild(el);
	return el;
}

export class FakeDocument {
	documentElement = new FakeElement("HTML");
	body = new FakeElement("BODY");
	activeElement: FakeElement;
	/** "hidden" when the window is minimized; then `dispatchEvent(new FakeEvent("visibilitychange"))`. */
	visibilityState = "visible";
	addEventListener = this.documentElement.addEventListener.bind(this.documentElement);
	removeEventListener = this.documentElement.removeEventListener.bind(this.documentElement);
	dispatchEvent = this.documentElement.dispatchEvent.bind(this.documentElement);

	constructor() {
		this.activeElement = this.body;
		this.documentElement.childNodes.push(this.body);
		this.body.parentElement = this.documentElement;
	}
	createTreeWalker(root: FakeElement, _what: number, filter: { acceptNode(node: FakeNode): number }): { nextNode(): FakeNode | null } {
		const nodes = [...root.walk()].filter((n) => n instanceof FakeText && filter.acceptNode(n) === 1);
		let at = 0;
		return { nextNode: () => nodes[at++] ?? null };
	}
	querySelector(selector: string): FakeElement | null {
		return this.body.querySelector(selector);
	}
	querySelectorAll(selector: string): FakeElement[] {
		return this.body.querySelectorAll(selector);
	}
}

/** The page of the test that runs; `freshPage` begins a new one. */
export let fakeDocument = new FakeDocument();

export function freshPage(): FakeDocument {
	fakeDocument = new FakeDocument();
	return fakeDocument;
}

/** What code that runs in Obsidian finds without a `document.` in front. */
export function pageGlobals(): Record<string, unknown> {
	return {
		document: fakeDocument,
		activeDocument: fakeDocument,
		createEl: makeEl,
		createDiv: (o?: ElOptions | string) => makeEl("div", o),
		createSpan: (o?: ElOptions | string) => makeEl("span", o),
		createFragment: () => new FakeFragment(),
		Node: FakeNode,
		NodeFilter: { SHOW_TEXT: 4, FILTER_ACCEPT: 1, FILTER_REJECT: 2 },
		HTMLElement: FakeElement,
	};
}

/** Types into a text box or picks an option, as a person does: the value, then the event the page sends. */
export function type(el: FakeElement, value: string): void {
	if (el.disabled) throw new Error("a person cannot type into a disabled control");
	if (el.tagName === "SELECT" && !el.options.some((o) => o.value === value)) throw new Error(`there is no option "${value}" (there are: ${el.options.map((o) => o.value).join(", ")})`);
	el.value = value;
	if (el.tagName !== "SELECT") el.dispatchEvent(new FakeEvent("input"));
	if (el.tagName === "SELECT" || el.type === "date") el.dispatchEvent(new FakeEvent("change"));
}

export function press(el: FakeElement, key: string): FakeEvent {
	const event = new FakeEvent("keydown", { key });
	el.dispatchEvent(event);
	return event;
}
