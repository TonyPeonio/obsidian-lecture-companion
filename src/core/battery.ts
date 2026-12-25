// The battery saver's rules. Pure: the reading comes from the Obsidian side (navigator.getBattery),
// the thresholds from the settings, and every decision "may this run now?" is made here.
//
// A reading of null means "not known": the API is missing, it was refused, or it has not answered
// yet. Not known is never treated as low. Everything then runs as it did before 0.5.0.

import { english, type Translate } from "../i18n-en";
import { chatRunsHere, speechRunsHere, type ProviderSettings } from "./providers";

/** What the battery says right now. */
export interface BatteryReading {
	/** 0 (empty) to 1 (full). */
	level: number;
	/** On mains power. */
	charging: boolean;
}

/** Where readings come from; the plugin's monitor in Obsidian, a fake in the tests. */
export interface BatterySource {
	/** The reading now; null when it is not known. */
	reading(): BatteryReading | null;
	/** Calls `fn` when the level or the charging state changes. Returns the function that stops it. */
	subscribe(fn: () => void): () => void;
}

export interface BatteryPolicy {
	enabled: boolean;
	/** Live transcription (and filling in a transcript later) only while the level is ABOVE this, in percent. */
	transcribeAbove: number;
	/** Summaries written by the plugin on its own only AT or above this, in percent. */
	summaryAtLeast: number;
	/** A battery that is charging is not restricted, whatever its level. */
	ignoreWhenCharging: boolean;
}

/** The settings the policy is read from (a part of the plugin's settings). */
export interface BatterySettings extends ProviderSettings {
	batterySaver: boolean;
	batteryTranscribeAbove: number;
	batterySummaryAtLeast: number;
	batteryIgnoreWhenCharging: boolean;
}

/**
 * A hold on live transcription is released only when the level is this many points above the
 * threshold. A battery that hovers at the threshold would otherwise switch the transcript on and
 * off with every percent, and each switch leaves a seam in the transcript.
 */
export const HOLD_RELEASE_MARGIN = 2;

function percentSetting(value: unknown, fallback: number): number {
	return typeof value === "number" && Number.isFinite(value) ? Math.min(100, Math.max(0, Math.round(value))) : fallback;
}

/**
 * The policy the settings describe; a number that is missing or out of range is brought into 0 to 100.
 * Work that another computer or a service does costs this battery next to nothing, so a threshold
 * applies only to what runs here: 0 for the rest, which holds nothing back.
 */
export function batteryPolicy(s: Partial<BatterySettings>): BatteryPolicy {
	return {
		enabled: s.batterySaver !== false,
		transcribeAbove: speechRunsHere(s) ? percentSetting(s.batteryTranscribeAbove, 50) : 0,
		summaryAtLeast: chatRunsHere(s) ? percentSetting(s.batterySummaryAtLeast, 80) : 0,
		ignoreWhenCharging: s.batteryIgnoreWhenCharging === true,
	};
}

/** A BatteryManager (or anything shaped like one) as a reading; null when it is not one. */
export function parseBatteryReading(raw: unknown): BatteryReading | null {
	if (typeof raw !== "object" || raw === null) return null;
	const r = raw as { level?: unknown; charging?: unknown };
	if (typeof r.level !== "number" || !Number.isFinite(r.level) || r.level < 0 || r.level > 1) return null;
	if (typeof r.charging !== "boolean") return null;
	return { level: r.level, charging: r.charging };
}

/** The level in whole percent, as the operating system shows it (0.57 is 57, not 56.99). */
export function batteryPercent(reading: BatteryReading): number {
	return Math.round(reading.level * 100);
}

/**
 * A computer without a battery reports "charging, full" (Chromium's answer when there is none).
 * A laptop that is full and plugged in reports the same, and neither is to be restricted.
 */
function fullOnMains(reading: BatteryReading): boolean {
	return reading.charging && reading.level >= 1;
}

/** Whether the thresholds apply to this reading at all. */
export function batteryRulesApply(policy: BatteryPolicy, reading: BatteryReading | null): reading is BatteryReading {
	if (!policy.enabled || reading === null) return false;
	if (fullOnMains(reading)) return false;
	if (policy.ignoreWhenCharging && reading.charging) return false;
	return true;
}

/**
 * Whether transcription could be put on hold at some point of a recording that starts now: then
 * the audio must be kept from the first second, because there is no other way back to the words.
 * True for any real battery, also one that is charging or above the threshold right now (a
 * lecture is long, and the charger may be pulled).
 */
export function couldHoldTranscription(policy: BatteryPolicy, reading: BatteryReading | null): boolean {
	return policy.enabled && reading !== null && !fullOnMains(reading);
}

/** Whether Whisper may run: live while recording, and later to fill in what was not transcribed. */
export function mayTranscribe(policy: BatteryPolicy, reading: BatteryReading | null): boolean {
	return !batteryRulesApply(policy, reading) || batteryPercent(reading) > policy.transcribeAbove;
}

/** Whether the plugin may write a summary on its own. */
export function maySummarize(policy: BatteryPolicy, reading: BatteryReading | null): boolean {
	return !batteryRulesApply(policy, reading) || batteryPercent(reading) >= policy.summaryAtLeast;
}

/**
 * Whether live transcription is on hold after this reading, given whether it was before. It goes
 * on hold at or below the threshold, and comes off only `HOLD_RELEASE_MARGIN` points above it.
 */
export function nextHold(policy: BatteryPolicy, reading: BatteryReading | null, held: boolean): boolean {
	if (!batteryRulesApply(policy, reading)) return false;
	const percent = batteryPercent(reading);
	if (percent <= policy.transcribeAbove) return true;
	return held && percent < Math.min(100, policy.transcribeAbove + HOLD_RELEASE_MARGIN);
}

/** "42%, on battery", for the settings tab and the problem report. */
export function describeBattery(reading: BatteryReading | null, tr: Translate = english): string {
	if (reading === null) return tr("battery.unknown");
	return tr(reading.charging ? "battery.charging" : "battery.onBattery", { percent: batteryPercent(reading) });
}

/**
 * What stands in the Summary section while the summary waits. One line in underscores, so every
 * place that reads a section treats it as empty, exactly like "_No summary yet._".
 * `batteryWaits` false: the battery is not what the lecture waits for (a computer without one,
 * where Whisper did not start), so the line does not send the reader looking for a battery.
 */
export function summaryPlaceholder(policy: BatteryPolicy, afterTranscript: boolean, batteryWaits = true): string {
	if (!batteryWaits) return afterTranscript ? "_The summary will be written after the transcript._" : "_The summary will be written later._";
	return afterTranscript
		? `_The summary will be written after the transcript, when the battery is at ${policy.summaryAtLeast}% or more._`
		: `_The summary will be written when the battery is at ${policy.summaryAtLeast}% or more._`;
}

/** Whether a Summary section holds nothing but the line above (so it can be put back to "no summary yet"). */
export function isSummaryPlaceholder(section: string): boolean {
	return /^_The summary will be written [^_]*_$/.test(section.trim());
}

/** "the transcript when the battery is above 50%, the summary at 80% or more", for notices. */
export function describeWaitingFor(owed: { transcript: boolean; summary: boolean }, policy: BatteryPolicy, tr: Translate = english): string {
	const parts: string[] = [];
	if (owed.transcript) parts.push(tr("wait.transcriptAbove", { percent: policy.transcribeAbove }));
	if (owed.summary) parts.push(tr("wait.summaryAt", { percent: policy.summaryAtLeast }));
	return parts.join(", ");
}
