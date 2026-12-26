// While a lecture is being finished nobody touches the computer and the microphone is closed: left
// alone, a laptop goes to sleep in the middle of the transcript. The screen is kept on until the
// note is written. (During the recording the open microphone keeps the computer awake.)

export class KeepAwake {
	private lock: WakeLockSentinel | null = null;
	private wanted = false;

	/** Asked for as often as the state changes; only a change does something. */
	set(on: boolean): void {
		if (on === this.wanted) return;
		this.wanted = on;
		void this.apply();
	}

	/** The system takes the lock away when the window is hidden: asked for again when it is back. */
	async apply(): Promise<void> {
		try {
			if (!this.wanted) {
				const { lock } = this;
				this.lock = null;
				await lock?.release();
				return;
			}
			if ((this.lock && !this.lock.released) || activeDocument.visibilityState !== "visible") return;
			const lock = await navigator.wakeLock.request("screen");
			if (this.wanted) this.lock = lock;
			else await lock.release();
		} catch {
			// Not allowed, or a low battery: the computer sleeps as it is set to, and the list goes on afterwards.
		}
	}
}
