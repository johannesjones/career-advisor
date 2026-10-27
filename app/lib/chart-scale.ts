// Scaling for the horizontal bar charts in the tool cards. Positions are percent of the chart width (0-100).
// The domain always includes zero, so negative values are drawn to the left of the zero line.

export type BarScale = {
  min: number; // domain start (0 or the smallest negative value)
  max: number; // domain end (0 or the largest positive value)
  zero: number; // position of the zero line
  at: (value: number) => number; // position of a value, e.g. for a marker
  bar: (value: number) => { left: number; width: number }; // bar from the zero line to the value
};

export function barScale(values: readonly number[]): BarScale {
  const finite = values.filter(Number.isFinite);
  const min = Math.min(0, ...finite);
  const max = Math.max(0, ...finite);
  const span = max - min || 1; // all zero or no values: avoid dividing by zero
  const at = (value: number) => ((value - min) / span) * 100;
  const zero = at(0);
  return {
    min,
    max,
    zero,
    at,
    bar: (value) => ({ left: Math.min(at(value), zero), width: Math.abs(at(value) - zero) }),
  };
}
