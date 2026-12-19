/** Tests of the host sensors: presence without audio, load snapshot shape, sampler lifecycle. */
import { afterEach, describe, expect, test } from "bun:test";
import { cores, readLoad, readPresence, startSampler, stopSampler } from "../src/host";

afterEach(() => {
	stopSampler();
});

describe("presence", () => {
	test("presence carries no audio field: sound is not a presence signal", () => {
		const presence = readPresence();
		expect(Object.keys(presence).sort()).toEqual(
			["activeWindow", "fullscreen", "game", "monitorsOn", "signals", "userState"].sort(),
		);
		expect("audio" in presence).toBe(false);
	});

	test("without Hyprland the user is still and the unavailability is reported", () => {
		const presence = readPresence();
		expect(presence.userState).toBe("still");
		expect(presence.signals.some((signal) => signal.includes("Hyprland unavailable"))).toBe(true);
	});

	test("the sampler starts and stops without throwing", () => {
		startSampler(1000);
		stopSampler();
		startSampler();
		stopSampler();
		expect(true).toBe(true);
	});
});

describe("load", () => {
	test("the load snapshot reports the machine core count and memory in megabytes", () => {
		const load = readLoad();
		expect(load.cores).toBe(cores());
		expect(load.cores).toBeGreaterThan(0);
		expect(load.load1).toBeGreaterThanOrEqual(0);
		expect(load.memTotalMb).toBeGreaterThanOrEqual(0);
		expect(load.memAvailMb).toBeGreaterThanOrEqual(0);
	});
});
