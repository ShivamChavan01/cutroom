/** The render's audio clock: 48 kHz stereo, whatever the sources use. */
export const MIX_RATE = 48_000;

/** A growable mono sample queue. */
class SampleQueue {
  data = new Float32Array(4096);
  length = 0;

  append(samples: Float32Array): void {
    if (this.length + samples.length > this.data.length) {
      const grown = new Float32Array(Math.max(this.data.length * 2, this.length + samples.length));
      grown.set(this.data.subarray(0, this.length));
      this.data = grown;
    }
    this.data.set(samples, this.length);
    this.length += samples.length;
  }

  drop(count: number): void {
    this.data.copyWithin(0, count, this.length);
    this.length -= count;
  }
}

/**
 * Converts a planar source stream to 48 kHz stereo by linear interpolation.
 * The read position and the queued tail survive between pushes, so chunk
 * edges do not click. Mono is copied to both channels; channels past the
 * second are ignored.
 */
export class StreamResampler {
  private readonly step: number;
  private readonly left = new SampleQueue();
  private readonly right = new SampleQueue();
  private position = 0;
  private ended = false;

  constructor(sourceRate: number) {
    this.step = sourceRate / MIX_RATE;
  }

  push(channels: readonly Float32Array[]): void {
    const first = channels[0];
    if (first === undefined) return;
    this.left.append(first);
    this.right.append(channels[1] ?? first);
  }

  end(): void {
    this.ended = true;
  }

  /** Output frames that can be produced from queued input without guessing. */
  available(): number {
    if (this.ended) return Number.POSITIVE_INFINITY;
    const last = this.left.length - 2;
    return last < this.position ? 0 : Math.floor((last - this.position) / this.step) + 1;
  }

  /** Exactly `frames` output samples; silence where input has run out. */
  pull(frames: number): [Float32Array, Float32Array] {
    const outLeft = new Float32Array(frames);
    const outRight = new Float32Array(frames);
    const length = this.left.length;
    for (let k = 0; k < frames; k++) {
      const index = Math.floor(this.position);
      if (index < length && (index + 1 < length || this.ended)) {
        const fraction = this.position - index;
        const next = index + 1 < length ? index + 1 : index;
        outLeft[k] = this.left.data[index]! + (this.left.data[next]! - this.left.data[index]!) * fraction;
        outRight[k] = this.right.data[index]! + (this.right.data[next]! - this.right.data[index]!) * fraction;
      }
      this.position += this.step;
    }
    const consumed = Math.min(Math.floor(this.position), this.left.length);
    if (consumed > 0) {
      this.left.drop(consumed);
      this.right.drop(consumed);
      this.position -= consumed;
    }
    return [outLeft, outRight];
  }
}

/** One clip's sound, placed on the 48 kHz output clock. */
export interface MixInput {
  readonly startFrame: number;
  readonly frames: number;
  readonly gain: number;
  /** Synchronous: returns what has been decoded, silence past the end. */
  read(frames: number): [Float32Array, Float32Array];
  /** Decodes ahead so the next `read(frames)` has real samples. Absent for inputs that are always ready. */
  fill?(frames: number): Promise<void>;
  close?(): void;
}

/** Awaits each input's decoding for the part of the window it overlaps, so mixWindow can stay synchronous. */
export async function prepareWindow(windowStart: number, windowFrames: number, inputs: readonly MixInput[]): Promise<void> {
  const windowEnd = windowStart + windowFrames;
  for (const input of inputs) {
    const from = Math.max(windowStart, input.startFrame);
    const to = Math.min(windowEnd, input.startFrame + input.frames);
    if (to > from) await input.fill?.(to - from);
  }
}

/**
 * Mixes `[windowStart, windowStart + windowFrames)`. Each input is read only
 * for the part that overlaps the window, so over ascending windows every
 * input is read once, in order. The sum is clamped to [-1, 1].
 */
export function mixWindow(windowStart: number, windowFrames: number, inputs: readonly MixInput[]): [Float32Array, Float32Array] {
  const left = new Float32Array(windowFrames);
  const right = new Float32Array(windowFrames);
  const windowEnd = windowStart + windowFrames;
  for (const input of inputs) {
    const from = Math.max(windowStart, input.startFrame);
    const to = Math.min(windowEnd, input.startFrame + input.frames);
    if (to <= from) continue;
    const [inLeft, inRight] = input.read(to - from);
    const offset = from - windowStart;
    for (let i = 0; i < to - from; i++) {
      left[offset + i]! += inLeft[i]! * input.gain;
      right[offset + i]! += inRight[i]! * input.gain;
    }
  }
  for (let i = 0; i < windowFrames; i++) {
    left[i] = Math.min(1, Math.max(-1, left[i]!));
    right[i] = Math.min(1, Math.max(-1, right[i]!));
  }
  return [left, right];
}
