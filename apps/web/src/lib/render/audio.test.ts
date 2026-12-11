import { describe, expect, it } from "vitest";
import { MIX_RATE, StreamResampler, mixWindow, type MixInput } from "./audio";

function sine(frequency: number, rate: number, seconds: number): Float32Array {
  const out = new Float32Array(Math.round(rate * seconds));
  for (let i = 0; i < out.length; i++) out[i] = Math.sin((2 * Math.PI * frequency * i) / rate);
  return out;
}

function zeroCrossings(samples: Float32Array): number {
  let count = 0;
  for (let i = 1; i < samples.length; i++) if ((samples[i - 1]! < 0) !== (samples[i]! < 0)) count++;
  return count;
}

function constantInput(startFrame: number, frames: number, value: number, gain: number): MixInput {
  return { startFrame, frames, gain, read: (n) => [new Float32Array(n).fill(value), new Float32Array(n).fill(value)] };
}

describe("StreamResampler", () => {
  it("resampler keeps pitch", () => {
    const resampler = new StreamResampler(16_000);
    resampler.push([sine(220, 16_000, 1)]);
    resampler.end();
    const [left, right] = resampler.pull(MIX_RATE);
    expect(left).toHaveLength(48_000);
    expect(Math.abs(zeroCrossings(left) - 440)).toBeLessThanOrEqual(2);
    expect(Array.from(right)).toEqual(Array.from(left));
  });

  it("resampler is continuous across pushes", () => {
    const signal = sine(220, 16_000, 1);
    const whole = new StreamResampler(16_000);
    whole.push([signal]); whole.end();
    const chunked = new StreamResampler(16_000);
    const cuts = [0, 1000, 1001, 3333, 7000, 9001, 12_345, 16_000];
    for (let i = 0; i < cuts.length - 1; i++) chunked.push([signal.subarray(cuts[i], cuts[i + 1])]);
    chunked.end();
    const [a] = whole.pull(48_000);
    const [b] = chunked.pull(48_000);
    let worst = 0;
    for (let i = 0; i < a.length; i++) worst = Math.max(worst, Math.abs(a[i]! - b[i]!));
    expect(worst).toBeLessThan(1e-6);
  });

  it("keeps only the first two of many channels", () => {
    const resampler = new StreamResampler(48_000);
    resampler.push([new Float32Array(10).fill(0.1), new Float32Array(10).fill(0.2), new Float32Array(10).fill(0.9)]);
    resampler.end();
    const [left, right] = resampler.pull(5);
    expect(left[0]).toBeCloseTo(0.1); expect(right[0]).toBeCloseTo(0.2);
  });

  it("reader pads silence past the decoded end", () => {
    const resampler = new StreamResampler(48_000);
    resampler.push([new Float32Array(24_000).fill(0.5)]);
    resampler.end();
    const [left] = resampler.pull(48_000);
    expect(left[23_000]).toBeCloseTo(0.5);
    expect(left.subarray(24_000).every((sample) => sample === 0)).toBe(true);
  });
});

describe("mixWindow", () => {
  it("mixer places a 16 kHz mono tone at the right 48 kHz sample and pitch", () => {
    const resampler = new StreamResampler(16_000);
    resampler.push([sine(440, 16_000, 0.5)]); resampler.end();
    const input: MixInput = { startFrame: 24_000, frames: 24_000, gain: 1, read: (n) => resampler.pull(n) };
    const [left] = mixWindow(0, 48_000, [input]);
    expect(left.subarray(0, 24_000).every((sample) => sample === 0)).toBe(true);
    expect(left[24_001]).not.toBe(0);
    expect(Math.abs(zeroCrossings(left.subarray(24_000)) - 440)).toBeLessThanOrEqual(2);
  });

  it("mixer applies gain and clamps", () => {
    const [summed] = mixWindow(0, 10, [constantInput(0, 10, 0.8, 1), constantInput(0, 10, 0.8, 1)]);
    expect(summed[5]).toBe(1);
    const [half] = mixWindow(0, 10, [constantInput(0, 10, 0.8, 0.5)]);
    expect(half[5]).toBeCloseTo(0.4);
  });

  it("mixer reads each input sequentially exactly once", () => {
    const calls: number[] = [];
    const input: MixInput = { startFrame: 10_000, frames: 30_000, gain: 1, read: (n) => { calls.push(n); return [new Float32Array(n), new Float32Array(n)]; } };
    for (let window = 0; window < 3; window++) mixWindow(window * 16_000, 16_000, [input]);
    expect(calls).toEqual([6_000, 16_000, 8_000]);
    expect(calls.reduce((sum, n) => sum + n, 0)).toBe(30_000);
  });
});
