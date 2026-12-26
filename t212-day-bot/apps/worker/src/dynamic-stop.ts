const PRICE_SCALE = 100_000_000n;
const PERCENT_SCALE = 1_000_000n;
const STEP_SCALE = 10_000;

export interface SteppedStopInput {
  fillPrice: number;
  currentTradePrice: number;
  currentStopPrice: number;
  targetPrice: number;
  stepPercent: number;
}

export interface SteppedStopProposal {
  stopPrice: number;
  triggerLevel: number;
}

export function calculateSteppedStop(
  input: SteppedStopInput,
): SteppedStopProposal | null {
  const fill = priceUnits(input.fillPrice);
  const trade = priceUnits(input.currentTradePrice);
  const currentStop = priceUnits(input.currentStopPrice);
  const target = priceUnits(input.targetPrice);
  const scaledStep = input.stepPercent * STEP_SCALE;
  if (
    !Number.isFinite(scaledStep) ||
    input.stepPercent <= 0 ||
    input.stepPercent > 100 ||
    Math.abs(scaledStep - Math.round(scaledStep)) > 1e-8
  ) {
    throw new Error(
      "Dynamic stop step must be positive with at most four decimal places.",
    );
  }
  if (trade >= target || trade <= fill) {
    return null;
  }
  const step = BigInt(Math.round(scaledStep));
  const triggerLevel = ((trade - fill) * PERCENT_SCALE) / (fill * step);
  if (triggerLevel < 2n) {
    return null;
  }
  if (triggerLevel > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error("Dynamic stop trigger level exceeds the supported range.");
  }
  const stop =
    (fill * (PERCENT_SCALE + (triggerLevel - 1n) * step)) / PERCENT_SCALE;
  if (stop <= currentStop || stop >= target) {
    return null;
  }
  return {
    stopPrice: Number(stop) / Number(PRICE_SCALE),
    triggerLevel: Number(triggerLevel),
  };
}

export function hasStopBidBuffer(bidPrice: number, stopPrice: number): boolean {
  const bid = priceUnits(bidPrice);
  const stop = priceUnits(stopPrice);
  return bid * 1_000n >= stop * 1_005n;
}

function priceUnits(value: number): bigint {
  if (!Number.isFinite(value) || value <= 0 || value >= 1e12) {
    throw new Error(
      "Dynamic stop prices must be positive finite values below 1 trillion.",
    );
  }
  const [mantissa, exponent = "0"] = value.toString().toLowerCase().split("e");
  const [whole, fraction = ""] = mantissa!.split(".");
  const digits = BigInt(`${whole}${fraction}`);
  const power = Number(exponent) + 8 - fraction.length;
  const units =
    power >= 0 ? digits * 10n ** BigInt(power) : digits / 10n ** BigInt(-power);
  if (units <= 0n) {
    throw new Error("Dynamic stop prices must be at least 0.00000001.");
  }
  return units;
}
