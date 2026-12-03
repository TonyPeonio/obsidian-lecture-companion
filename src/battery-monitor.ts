// Reads the battery through navigator.getBattery() (Chromium's Battery Status API, which Obsidian's
// Electron window has). Nothing here throws: when the API is missing, refuses, or has not answered
// yet, the reading is "not known", and the plugin then behaves as it did before the battery saver.
// What a reading means is decided in core/battery.

import { parseBatteryReading, type BatteryReading, type BatterySource } from "./core/battery";

/** Chromium's BatteryManager, as far as it is used here (TypeScript's DOM library does not describe it). */
interface BatteryManagerLike {
	readonly level: number;
	readonly charging: boolean;
	addEventListener(type: "levelchange" | "chargingchange", listener: () => void): void;
	removeEventListener(type: "levelchange" | "chargingchange", listener: () => void): void;
}

interface NavigatorWithBattery {
	getBattery?: () => Promise<BatteryManagerLike>;
}

export class BatteryMonitor implements BatterySource {
	private manager: BatteryManagerLike | null = null;
	private listeners = new Set<() => void>();
	private stopped = false;
	private readonly onChange = (): void => {
		for (const l of [...this.listeners]) {
			try {
				l();
			} catch {
				// One listener's mistake must not keep the others from hearing of the battery.
			}
		}
	};

	/** Asks for the battery. Returns at once; the reading is not known until the answer is there. */
	start(): void {
		try {
			const nav = window.navigator as unknown as NavigatorWithBattery;
			if (typeof nav.getBattery !== "function") return;
			nav.getBattery().then(
				(manager) => {
					// Unloaded before the answer came: no listener is left behind.
					if (this.stopped || parseBatteryReading(manager) === null) return;
					this.manager = manager;
					manager.addEventListener("levelchange", this.onChange);
					manager.addEventListener("chargingchange", this.onChange);
					this.onChange();
				},
				() => undefined,
			);
		} catch {
			// No battery API in this window: the reading stays "not known".
		}
	}

	stop(): void {
		this.stopped = true;
		this.listeners.clear();
		try {
			this.manager?.removeEventListener("levelchange", this.onChange);
			this.manager?.removeEventListener("chargingchange", this.onChange);
		} catch {
			// Nothing to take back.
		}
		this.manager = null;
	}

	reading(): BatteryReading | null {
		try {
			return parseBatteryReading(this.manager);
		} catch {
			return null;
		}
	}

	subscribe(fn: () => void): () => void {
		this.listeners.add(fn);
		return () => this.listeners.delete(fn);
	}
}
